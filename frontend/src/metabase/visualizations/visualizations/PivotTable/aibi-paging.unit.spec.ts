import { createMockColumn } from "metabase-types/api/mocks";
import type { Series } from "metabase-types/api";

import { checkRenderable } from "./utils";

describe("checkRenderable above the pivot row limit (AIBI fork)", () => {
  const series = [
    {
      card: {},
      data: {
        cols: [
          createMockColumn({ name: "A", source: "breakout" }),
          createMockColumn({ name: "count", source: "aggregation" }),
        ],
        rows: [],
        pivot_rows_truncated: 200000,
      },
    },
  ] as unknown as Series;

  it("renders when it is paged from the database", () => {
    expect(() =>
      checkRenderable(series, {
        "pivot_table.pagination_mode": "auto",
        "pivot_table.server_paging_ready": true,
      }),
    ).not.toThrow();
  });

  it("says there are too many rows when paging is off", () => {
    expect(() =>
      checkRenderable(series, {
        "pivot_table.pagination_mode": "off",
        "pivot_table.server_paging_ready": true,
      }),
    ).toThrow(/Too many rows/);
  });
});
