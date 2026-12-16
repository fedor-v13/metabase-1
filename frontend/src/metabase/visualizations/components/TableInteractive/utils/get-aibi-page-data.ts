import type { DatasetData, Series } from "metabase-types/api";

type TableData = Pick<
  DatasetData,
  "cols" | "rows" | "results_timezone" | "rows_truncated"
>;

/**
 * AIBI fork: the table's data for one page from the database. `tableData` is
 * the result as the Table shows it (only the columns it shows, in its order),
 * `pagedSeries` the page in the result's own columns. `null` when a shown
 * column isn't in the page.
 */
export function getAibiPageData(
  tableData: TableData,
  series: Series,
  pagedSeries: Series,
): TableData | null {
  const page = pagedSeries[0]?.data;
  if (!page || pagedSeries === series) {
    return null;
  }
  const names = page.cols.map((col) => col.name);
  const indexes = tableData.cols.map((col) => names.indexOf(col.name));
  if (indexes.includes(-1)) {
    return null;
  }
  return {
    // the page's columns carry the display values of its rows (`remapping`)
    cols: indexes.map((index) => page.cols[index]),
    rows: page.rows.map((row) => indexes.map((index) => row[index])),
    results_timezone: tableData.results_timezone,
    rows_truncated: 0,
  };
}
