import { Suspense, lazy, useMemo } from "react";
import { t } from "ttag";

import { ServerPaginationFooter } from "metabase/data-grid/components/Footer/Footer";
import { useEmbeddingEntityContext } from "metabase/embedding/context";
import { connect } from "metabase/redux";
import type { State } from "metabase/redux/store";
import { getSetting } from "metabase/selectors/settings";
import TableSkeleton from "metabase/visualizations/components/skeletons/TableSkeleton";
import { useAibiServerPaging } from "metabase/visualizations/custom-visualizations/aibi-server-paging";
import { COLUMN_SPLIT_SETTING } from "metabase/visualizations/lib/data_grid";
import {
  getDefaultSize,
  getMinSize,
} from "metabase/visualizations/shared/utils/sizes";
import type {
  VisualizationDefinition,
  VisualizationProps,
} from "metabase/visualizations/types";
import Question from "metabase-lib/v1/Question";
import { getPivotOptions } from "metabase-lib/v1/queries/utils/pivot-options";

import { _columnSettings as columnSettings, settings } from "./settings";
import { checkRenderable, isSensible } from "./utils";

const mapStateToProps = (state: State) => ({
  fontFamily: getSetting(state, "application-font"),
});

// react-virtualized (and the grid renderer that uses it) is loaded lazily so it
// stays out of the initial bundle for the majority of users who never open a
// pivot table.
const PivotTableView = lazy(() =>
  import(/* webpackChunkName: "pivot-table-view" */ "./PivotTableInner").then(
    (module) => ({ default: module.PivotTableView }),
  ),
);

function PivotTableComponent(
  props: VisualizationProps & { className?: string },
) {
  const { series, settings, metadata, dashboard, dashcard } = props;
  const card = series?.[0]?.card;
  const isTruncated = series?.[0]?.data?.pivot_rows_truncated != null;

  // AIBI fork: a pivot table over more rows than it can show is paged from the
  // database by its outermost row group. An unsaved question needs the pivot
  // options the pivot endpoint takes.
  const pivotOptions = useMemo(() => {
    if (!isTruncated || !card || !metadata) {
      return undefined;
    }
    try {
      return getPivotOptions(new Question(card, metadata)) as Record<
        string,
        unknown
      >;
    } catch {
      return undefined;
    }
  }, [isTruncated, card, metadata]);
  const { token, uuid, queryParameters } = useEmbeddingEntityContext();
  const paging = useAibiServerPaging({
    settings: settings as Record<string, unknown>,
    series,
    card,
    dashboard,
    dashcard,
    embedToken: token ?? null,
    publicUuid: uuid ?? null,
    questionParameters: queryParameters,
    settingsPrefix: "pivot_table",
    isPivot: true,
    pivotOptions,
  });

  if (!paging) {
    return (
      <Suspense fallback={<TableSkeleton />}>
        <PivotTableView {...props} />
      </Suspense>
    );
  }

  const groupColumnName = settings[COLUMN_SPLIT_SETTING]?.rows?.[0];
  const groupColumn = series[0].data.cols.find(
    (col) => col.name === groupColumnName,
  );
  const { pagination } = paging;
  return (
    <div
      className={props.className}
      style={{ display: "flex", flexDirection: "column", height: "100%" }}
    >
      <div style={{ flex: "1 1 0", minHeight: 0, position: "relative" }}>
        {paging.page.hasArrived ? (
          <Suspense fallback={<TableSkeleton />}>
            <PivotTableView
              {...props}
              series={paging.series}
              data={paging.series[0].data}
            />
          </Suspense>
        ) : (
          <TableSkeleton />
        )}
      </div>
      <div
        data-testid="aibi-pivot-pagination"
        style={{ display: "flex", padding: "0.25rem 0.5rem", flexShrink: 0 }}
      >
        <ServerPaginationFooter
          page={pagination.page}
          pageSize={pagination.pageSize}
          rowsOnPage={paging.page.groups ?? 0}
          total={pagination.total}
          hasMore={pagination.hasMore}
          loading={pagination.loading}
          error={pagination.error}
          onRequestPage={paging.onRequestPage}
          itemLabel={groupColumn?.display_name ?? t`Groups`}
        />
      </div>
    </div>
  );
}

const PivotViz: VisualizationDefinition = {
  getUiName: () => t`Pivot Table`,
  identifier: "pivot",
  iconName: "pivot_table",
  minSize: getMinSize("pivot"),
  defaultSize: getDefaultSize("pivot"),
  canSavePng: false,
  isSensible,
  checkRenderable,
  settings,
  columnSettings,
  isLiveResizable: () => false,
};

export const PivotTable = Object.assign(
  connect(mapStateToProps)(PivotTableComponent),
  PivotViz,
);
