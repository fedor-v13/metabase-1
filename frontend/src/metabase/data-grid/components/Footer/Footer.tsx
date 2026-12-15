import type { Table } from "@tanstack/react-table";
import cx from "classnames";
import { msgid, ngettext, t } from "ttag";

import { useNumberFormatter } from "metabase/common/hooks/use-number-formatter";
import { useHardRowLimit } from "metabase/common/hooks/use-row-limit";
import { getRowCountMessage } from "metabase/common/utils/get-row-count-message";
import CS from "metabase/css/core/index.css";
import DashboardS from "metabase/css/dashboard.module.css";
import { FOOTER_HEIGHT } from "metabase/data-grid/constants";
import { Icon } from "metabase/ui";
import { PaginationFooter } from "metabase/visualizations/components/PaginationFooter/PaginationFooter";
import {
  PaginationButton,
  PaginationFooterRoot,
  PaginationMessage,
} from "metabase/visualizations/components/PaginationFooter/PaginationFooter.styled";

import S from "./Footer.module.css";

export interface FooterProps<TData> {
  table: Table<TData>;
  enablePagination?: boolean;
  showRowsCount?: boolean;
  rowsTruncated?: number;
  style?: React.CSSProperties;
  className?: string;
  tableFooterExtraButtons?: React.ReactNode;
  serverPagination?: ServerPagination;
}

/** AIBI fork: the rows shown are page `page` of a result in the database. */
export interface ServerPagination {
  page: number;
  pageSize: number;
  rowsOnPage: number;
  /** All rows of the result, `null` until counted. */
  total: number | null;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onRequestPage: (page: number, pageSize: number) => void;
  /** What a page holds, when not rows: a pivot table's row groups. */
  itemLabel?: string;
}

export const Footer = <TData,>({
  table,
  showRowsCount,
  enablePagination,
  className,
  style,
  tableFooterExtraButtons,
  rowsTruncated,
  serverPagination,
}: FooterProps<TData>) => {
  const formatNumber = useNumberFormatter();
  const hardRowLimit = useHardRowLimit();
  const wrapperAttributes = {
    "data-testid": "table-footer",
    className: cx(S.root, className),
    style: { height: `${FOOTER_HEIGHT}px`, ...style },
  };
  const total = table.getPrePaginationRowModel().rows.length;

  if (serverPagination) {
    return (
      <div {...wrapperAttributes}>
        {tableFooterExtraButtons}
        <ServerPaginationFooter {...serverPagination} />
      </div>
    );
  }

  if (enablePagination) {
    const pagination = table.getState().pagination;

    const start = pagination.pageIndex * pagination.pageSize;
    const end =
      Math.min((pagination.pageIndex + 1) * pagination.pageSize, total) - 1;
    return (
      <div {...wrapperAttributes}>
        {tableFooterExtraButtons}
        <PaginationFooter
          start={start}
          end={end}
          total={total}
          onPreviousPage={table.previousPage}
          onNextPage={table.nextPage}
        />
      </div>
    );
  }

  if (showRowsCount) {
    return (
      <div {...wrapperAttributes}>
        {tableFooterExtraButtons}
        <span className={S.rowsCount}>
          {rowsTruncated !== undefined
            ? getRowCountMessage(
                {
                  data: { rows_truncated: rowsTruncated ?? 0 },
                  row_count: total,
                },
                formatNumber,
                hardRowLimit,
              )
            : ngettext(
                msgid`${formatNumber(total)} row`,
                `${formatNumber(total)} rows`,
                total,
              )}
        </span>
      </div>
    );
  }
  return null;
};

export function ServerPaginationFooter({
  page,
  pageSize,
  rowsOnPage,
  total,
  hasMore,
  loading,
  error,
  onRequestPage,
  itemLabel,
}: ServerPagination) {
  const formatNumber = useNumberFormatter();
  const start = (page - 1) * pageSize + 1;
  const end = (page - 1) * pageSize + rowsOnPage;
  const range =
    rowsOnPage === 0
      ? t`No rows`
      : itemLabel !== undefined
        ? total !== null
          ? t`${itemLabel} ${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}`
          : t`${itemLabel} ${formatNumber(start)}-${formatNumber(end)}`
        : total !== null
          ? t`Rows ${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}`
          : t`Rows ${formatNumber(start)}-${formatNumber(end)}`;
  const message = error ?? (loading ? t`Loading…` : range);

  return (
    <PaginationFooterRoot
      className={DashboardS.fullscreenNormalText}
      data-testid="aibi-server-pagination"
      title={t`Paged from the database`}
    >
      <PaginationMessage>{message}</PaginationMessage>
      <PaginationButton
        className={CS.textPrimary}
        aria-label={t`Previous page`}
        direction="previous"
        onClick={(event) => {
          event.preventDefault();
          onRequestPage(page - 1, pageSize);
        }}
        disabled={page <= 1 || loading}
      >
        <Icon name="chevronleft" />
      </PaginationButton>
      <PaginationButton
        className={CS.textPrimary}
        aria-label={t`Next page`}
        direction="next"
        onClick={(event) => {
          event.preventDefault();
          onRequestPage(page + 1, pageSize);
        }}
        disabled={!hasMore || loading}
      >
        <Icon name="chevronright" />
      </PaginationButton>
    </PaginationFooterRoot>
  );
}
