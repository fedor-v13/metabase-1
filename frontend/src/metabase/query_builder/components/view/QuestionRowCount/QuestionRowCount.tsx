import { useDisclosure } from "@mantine/hooks";
import cx from "classnames";
import { useMemo } from "react";
import { t } from "ttag";

import { skipToken, useGetDatabaseQuery } from "metabase/api";
import {
  type NumberFormatter,
  useNumberFormatter,
} from "metabase/common/hooks/use-number-formatter";
import { useHardRowLimit } from "metabase/common/hooks/use-row-limit";
import { formatRowCount } from "metabase/common/utils/format-row-count";
import { getRowCountMessage } from "metabase/common/utils/get-row-count-message";
import CS from "metabase/css/core/index.css";
import { setLimit } from "metabase/query_builder/actions";
import { LimitPopover } from "metabase/query_builder/components/LimitPopover";
import {
  getFirstQueryResult,
  getIsResultDirty,
  getQuestion,
  getVisualizationSettings,
} from "metabase/query_builder/selectors";
import { connect } from "metabase/redux";
import type { State } from "metabase/redux/store";
import { Box, Popover, UnstyledButton } from "metabase/ui";
import visualizations from "metabase/visualizations";
import {
  isAibiServerPaged,
  useIsAibiUnpaged,
} from "metabase/visualizations/custom-visualizations/aibi-server-paging";
import type { Limit } from "metabase-lib";
import * as Lib from "metabase-lib";
import type Question from "metabase-lib/v1/Question";
import type { Dataset } from "metabase-types/api";
import { isCustomVizDisplay } from "metabase-types/guards/visualization";

import QuestionRowCountS from "./QuestionRowCount.module.css";

const POPOVER_ID = "limit-popover";

interface OwnProps {
  className?: string;
}

interface StateProps {
  question: Question;
  result: Dataset | null;
  isResultDirty: boolean;
  /** AIBI fork: the visualization reaches past the rows that were fetched. */
  isPagedFromDatabase: boolean;
}

interface DispatchProps {
  onChangeLimit: (limit: Limit) => void;
}

type QuestionRowCountProps = OwnProps & StateProps & DispatchProps;

function mapStateToProps(state: State) {
  // Not expected to render before question is loaded
  const question = getQuestion(state) as Question;
  const result = getFirstQueryResult(state);

  return {
    question,
    result,
    isResultDirty: getIsResultDirty(state),
    isPagedFromDatabase:
      isTruncated(result) &&
      // AIBI fork: Metabase's own table pages from the database too
      (question?.display() === "table"
        ? // computing the settings needs the table to be registered
          visualizations.has("table") &&
          isAibiServerPaged(
            getVisualizationSettings(state),
            result?.data?.rows_truncated,
            "table",
          )
        : isCustomVizDisplay(question?.display()) &&
          // computing the settings needs the plugin to have loaded
          visualizations.has(question.display()) &&
          isAibiServerPaged(
            getVisualizationSettings(state),
            result?.data?.rows_truncated,
          )),
  };
}

function isTruncated(result: Dataset | null) {
  return Boolean(result?.data?.rows_truncated);
}

const mapDispatchToProps = {
  onChangeLimit: setLimit,
};

function QuestionRowCountInner({
  question,
  result,
  isResultDirty,
  isPagedFromDatabase,
  className,
  onChangeLimit,
}: QuestionRowCountProps) {
  const isUnpaged = useIsAibiUnpaged(result?.started_at);
  const [opened, { close, toggle }] = useDisclosure(false);
  const databaseId = question.databaseId();
  const { isLoading: loading } = useGetDatabaseQuery(
    databaseId != null ? { id: databaseId } : skipToken,
  );
  const { isEditable, isNative } = Lib.queryDisplayInfo(question.query());
  const formatNumber = useNumberFormatter();
  const hardRowLimit = useHardRowLimit();
  const message = useMemo(() => {
    if (result == null) {
      return "";
    }
    if (isPagedFromDatabase && !isUnpaged && !isResultDirty) {
      // The fetched rows are only the start of what the visualization shows;
      // its own pager says how many there are.
      return t`Paged from the database`;
    }
    if (isNative) {
      return isResultDirty
        ? ""
        : getRowCountMessage(result, formatNumber, hardRowLimit);
    }
    return isResultDirty
      ? getLimitMessage(question, result, formatNumber, hardRowLimit)
      : getRowCountMessage(result, formatNumber, hardRowLimit);
  }, [
    question,
    result,
    isResultDirty,
    isPagedFromDatabase,
    isUnpaged,
    isNative,
    formatNumber,
    hardRowLimit,
  ]);

  const handleLimitChange = (limit: number | null) => {
    onChangeLimit(limit !== null && limit > 0 ? limit : null);
  };

  const canChangeLimit = !isNative && isEditable;

  const limit = canChangeLimit ? Lib.currentLimit(question.query(), -1) : null;

  if (loading) {
    return null;
  }

  if (!canChangeLimit) {
    return (
      <RowCountLabel
        className={className}
        data-testid="question-row-count"
        highlighted={limit != null}
        disabled={!canChangeLimit}
      >
        {message}
      </RowCountLabel>
    );
  }

  return (
    <Popover opened={opened} onDismiss={close} position="bottom-end">
      <Popover.Target>
        <UnstyledButton onClick={toggle} id={POPOVER_ID} aria-haspopup="dialog">
          <RowCountLabel
            className={className}
            data-testid="question-row-count"
            highlighted={limit != null}
            disabled={false}
          >
            {message}
          </RowCountLabel>
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown>
        <LimitPopover
          className={CS.p2}
          limit={limit}
          onChangeLimit={handleLimitChange}
          onClose={close}
        />
      </Popover.Dropdown>
    </Popover>
  );
}

function RowCountLabel({
  disabled,
  className,
  ...props
}: {
  children: string;
  highlighted: boolean;
  disabled: boolean;
  className?: string;
}) {
  const label = t`Row count`;
  const { highlighted, ...propsForChild } = props;
  return (
    <Box
      component="span"
      className={cx(
        disabled
          ? QuestionRowCountS.RowCountStaticLabel
          : QuestionRowCountS.RowCountButton,
        {
          [QuestionRowCountS.isHighlighted]: !disabled && highlighted,
        },
        className,
      )}
      {...propsForChild}
      aria-label={label}
      aria-controls={disabled ? undefined : POPOVER_ID}
    />
  );
}

function getLimitMessage(
  question: Question,
  result: Dataset,
  formatNumber: NumberFormatter,
  hardRowLimit: number,
): string {
  const limit = Lib.currentLimit(question.query(), -1);
  const isValidLimit =
    typeof limit === "number" && limit > 0 && limit < hardRowLimit;

  if (isValidLimit) {
    return t`Show ${formatRowCount(limit, formatNumber)}`;
  }

  const hasValidRowCount =
    typeof result.row_count === "number" && result.row_count > 0;

  if (hasValidRowCount) {
    // The query has been altered but we might still have the old result set,
    // so show that instead of a generic row limit
    return t`Showing ${formatRowCount(result.row_count, formatNumber)}`;
  }

  return t`Showing first ${formatRowCount(hardRowLimit, formatNumber)} rows`;
}

const ConnectedQuestionRowCount = connect(
  mapStateToProps,
  mapDispatchToProps,
)(QuestionRowCountInner);

export type QuestionRowCountOpts = {
  result?: Dataset | null;
  isObjectDetail: boolean;
};

function shouldRender({ result, isObjectDetail }: QuestionRowCountOpts) {
  return result?.data && !isObjectDetail;
}

export const QuestionRowCount = Object.assign(ConnectedQuestionRowCount, {
  shouldRender,
});
