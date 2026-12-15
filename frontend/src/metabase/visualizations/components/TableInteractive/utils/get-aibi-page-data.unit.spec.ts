import { createMockColumn } from "metabase-types/api/mocks";
import type { Series } from "metabase-types/api";

import { getAibiPageData } from "./get-aibi-page-data";

const a = createMockColumn({ name: "A" });
const b = createMockColumn({ name: "B" });
const c = createMockColumn({ name: "C" });

const makeSeries = (rows: unknown[][]) =>
  [{ card: {}, data: { cols: [a, b, c], rows } }] as unknown as Series;

describe("getAibiPageData", () => {
  const series = makeSeries([[1, 2, 3]]);
  const tableData = {
    cols: [c, a],
    rows: [[3, 1]],
    results_timezone: "UTC",
    rows_truncated: 2000,
  };

  it("picks the shown columns out of a page, in the table's order", () => {
    const page = makeSeries([
      [10, 20, 30],
      [11, 21, 31],
    ]);
    expect(getAibiPageData(tableData, series, page)).toEqual({
      cols: [c, a],
      rows: [
        [30, 10],
        [31, 11],
      ],
      results_timezone: "UTC",
      rows_truncated: 0,
    });
  });

  it("is null without a page", () => {
    expect(getAibiPageData(tableData, series, series)).toBeNull();
  });

  it("is null when a shown column is missing from the page", () => {
    const page = [
      { card: {}, data: { cols: [a, b], rows: [[1, 2]] } },
    ] as unknown as Series;
    expect(getAibiPageData(tableData, series, page)).toBeNull();
  });
});
