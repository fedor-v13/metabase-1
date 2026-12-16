import type { DatasetColumn } from "metabase-types/api";
import {
  createMockCard,
  createMockColumn,
  createMockDashboard,
  createMockDashboardCard,
} from "metabase-types/api/mocks";

import {
  AIBI_DEFAULT_PAGE_SIZE,
  AIBI_MAX_PAGE_SIZE,
  aibiHasMore,
  alignAibiRows,
  buildAibiPageRequest,
  copyAibiColumnNames,
  copyAibiSort,
  isAibiServerPaged,
  mergeAibiRemappings,
  readAibiError,
  readAibiPagingSettings,
  readAibiResponse,
  readAibiTotals,
  resolveAibiPagingContext,
} from "./aibi-server-paging";

const base = {
  embedToken: null,
  publicUuid: null,
  dashboard: undefined,
  dashcard: undefined,
  requestParameters: [{ id: "p1", value: "CA" }],
  slugParameters: {},
};

const columns = (...names: string[]): DatasetColumn[] =>
  names.map((name) => createMockColumn({ name }));

describe("readAibiPagingSettings", () => {
  it("is null for a plugin without paging settings", () => {
    expect(readAibiPagingSettings(null)).toBeNull();
    expect(readAibiPagingSettings({})).toBeNull();
    expect(
      readAibiPagingSettings({ "aibi_table.server_pagination": false }),
    ).toBeNull();
  });

  it("reads the mode, which is automatic when the key has no valid value", () => {
    const read = (mode: unknown) =>
      readAibiPagingSettings({ "aibi_card.pagination_mode": mode })?.mode;
    expect(read("server")).toBe("server");
    expect(read("off")).toBe("off");
    expect(read("auto")).toBe("auto");
    expect(read(undefined)).toBe("auto");
    expect(read("sometimes")).toBe("auto");
  });

  it("takes the older toggle for 'server', unless there is a mode", () => {
    expect(
      readAibiPagingSettings({ "aibi_table.server_pagination": true })?.mode,
    ).toBe("server");
    expect(
      readAibiPagingSettings({
        "aibi_table.server_pagination": true,
        "aibi_table.pagination_mode": "off",
      })?.mode,
    ).toBe("off");
    expect(
      readAibiPagingSettings({
        "aibi_table.server_pagination": true,
        "aibi_table.pagination_mode": undefined,
      })?.mode,
    ).toBe("server");
  });

  it("is ready only when the plugin says so, with the same prefix", () => {
    const mode = { "aibi_table.pagination_mode": "auto" };
    expect(readAibiPagingSettings(mode)?.ready).toBe(false);
    expect(
      readAibiPagingSettings({
        ...mode,
        "aibi_table.server_paging_ready": "yes",
      })?.ready,
    ).toBe(false);
    expect(
      readAibiPagingSettings({ ...mode, "other.server_paging_ready": true })
        ?.ready,
    ).toBe(false);
    expect(
      readAibiPagingSettings({ ...mode, "aibi_table.server_paging_ready": true })
        ?.ready,
    ).toBe(true);
  });

  it("reads the page size with the same prefix, clamped", () => {
    const read = (pageSize?: number) =>
      readAibiPagingSettings({
        "aibi_table.server_pagination": true,
        "aibi_table.page_size": pageSize,
      })?.pageSize;
    expect(read()).toBe(AIBI_DEFAULT_PAGE_SIZE);
    expect(read(250)).toBe(250);
    expect(read(1e6)).toBe(AIBI_MAX_PAGE_SIZE);
  });
});

describe("isAibiServerPaged", () => {
  const auto = { "aibi_pivot.pagination_mode": "auto" };
  const readyAuto = { ...auto, "aibi_pivot.server_paging_ready": true };

  it("pages an automatic one only when ready and cut off", () => {
    expect(isAibiServerPaged(readyAuto, 10000)).toBe(true);
    expect(isAibiServerPaged(readyAuto, 0)).toBe(false);
    expect(isAibiServerPaged(readyAuto, undefined)).toBe(false);
    expect(isAibiServerPaged(auto, 10000)).toBe(false);
  });

  it("always pages 'server', and never 'off'", () => {
    expect(
      isAibiServerPaged({ "aibi_pivot.pagination_mode": "server" }, undefined),
    ).toBe(true);
    expect(
      isAibiServerPaged({ "aibi_table.server_pagination": true }, undefined),
    ).toBe(true);
    expect(
      isAibiServerPaged(
        { ...readyAuto, "aibi_pivot.pagination_mode": "off" },
        10000,
      ),
    ).toBe(false);
    expect(isAibiServerPaged({}, 10000)).toBe(false);
  });
});

describe("resolveAibiPagingContext", () => {
  const card = createMockCard({ id: 7 });

  it("pages a saved question through its card endpoint", () => {
    expect(resolveAibiPagingContext({ ...base, card })).toEqual({
      kind: "card",
      cardId: 7,
      parameters: base.requestParameters,
    });
  });

  it("pages an unsaved question through /api/dataset", () => {
    const adhoc = createMockCard({ id: undefined as unknown as number });
    expect(resolveAibiPagingContext({ ...base, card: adhoc })).toMatchObject({
      kind: "adhoc",
    });
  });

  it("pages a dashboard card through the dashcard endpoint", () => {
    const dashboard = createMockDashboard({ id: 3 });
    const dashcard = createMockDashboardCard({ id: 11, dashboard_id: 3 });
    expect(
      resolveAibiPagingContext({ ...base, card, dashboard, dashcard }),
    ).toEqual({
      kind: "dashcard",
      dashboardId: 3,
      dashcardId: 11,
      cardId: 7,
      parameters: base.requestParameters,
    });
  });

  it("pages an embedded dashboard card through the embed endpoint", () => {
    const dashcard = createMockDashboardCard({ id: 11 });
    expect(
      resolveAibiPagingContext({
        ...base,
        embedToken: "a.b.c",
        card,
        dashcard,
        slugParameters: { state: "CA" },
      }),
    ).toEqual({
      kind: "embed-dashcard",
      token: "a.b.c",
      dashcardId: 11,
      cardId: 7,
      parameters: JSON.stringify({ state: "CA" }),
    });
  });

  it("pages an edited question by its own query", () => {
    expect(
      resolveAibiPagingContext({ ...base, card, isAdHocResult: true }),
    ).toMatchObject({ kind: "adhoc", datasetQuery: card.dataset_query });
  });

  it("pages an embedded question with the filter values it was run with", () => {
    expect(
      resolveAibiPagingContext({
        ...base,
        embedToken: "a.b.c",
        card,
        questionParameters: '{"state":"CA"}',
      }),
    ).toEqual({
      kind: "embed-card",
      token: "a.b.c",
      parameters: '{"state":"CA"}',
    });
  });

  it("pages public links", () => {
    const dashcard = createMockDashboardCard({ id: 11 });
    expect(
      resolveAibiPagingContext({
        ...base,
        publicUuid: "uuid",
        card,
        questionParameters: "[]",
      }),
    ).toEqual({ kind: "public-card", uuid: "uuid", parameters: "[]" });
    expect(
      resolveAibiPagingContext({ ...base, publicUuid: "uuid", card, dashcard }),
    ).toEqual({
      kind: "public-dashcard",
      uuid: "uuid",
      dashcardId: 11,
      cardId: 7,
      parameters: JSON.stringify(base.requestParameters),
    });
  });

  it("doesn't page a shared card whose filter values it doesn't know", () => {
    expect(
      resolveAibiPagingContext({ ...base, publicUuid: "uuid", card }),
    ).toBeNull();
    expect(
      resolveAibiPagingContext({ ...base, embedToken: "a.b.c", card }),
    ).toBeNull();
  });

  it("doesn't page x-rays or cards just added to a dashboard", () => {
    const transient = createMockDashboardCard({
      id: 11,
      dashboard_id: "transient" as unknown as number,
    });
    expect(
      resolveAibiPagingContext({ ...base, card, dashcard: transient }),
    ).toBeNull();
    const added = createMockDashboardCard({ id: -1, dashboard_id: 3 });
    expect(
      resolveAibiPagingContext({ ...base, card, dashcard: added }),
    ).toBeNull();
  });
});

describe("buildAibiPageRequest", () => {
  it("sends aibi_paging to the card and dashcard endpoints", () => {
    expect(
      buildAibiPageRequest(
        { kind: "card", cardId: 7, parameters: [] },
        { page: 3, items: 100 },
      ),
    ).toEqual({
      method: "POST",
      url: "/api/card/7/query",
      body: { parameters: [], aibi_paging: { page: 3, items: 100 } },
    });
    expect(
      buildAibiPageRequest(
        {
          kind: "dashcard",
          dashboardId: 3,
          dashcardId: 11,
          cardId: 7,
          parameters: [],
        },
        { count: true },
      ),
    ).toMatchObject({
      url: "/api/dashboard/3/dashcard/11/card/7/query",
      body: { aibi_paging: { count: true } },
    });
  });

  it("sends a sort with the page, and totals by column name", () => {
    const context = { kind: "card" as const, cardId: 7, parameters: [] };
    const sort = [{ name: "TOTAL", dir: "desc" as const }];
    expect(
      buildAibiPageRequest(context, { page: 1, items: 100, sort }).body,
    ).toMatchObject({ aibi_paging: { page: 1, items: 100, sort } });
    expect(
      buildAibiPageRequest(context, { page: 1, items: 100, sort: [] }).body,
    ).toEqual({ parameters: [], aibi_paging: { page: 1, items: 100 } });
    expect(
      buildAibiPageRequest(context, { totals: [{ name: "TOTAL" }] }).body,
    ).toMatchObject({ aibi_paging: { totals: [{ name: "TOTAL" }] } });
  });

  it("sends one JSON query param to the GET endpoints", () => {
    const params = {
      parameters: "{}",
      aibi_paging: JSON.stringify({ page: 2, items: 50 }),
    };
    const request = { page: 2, items: 50 };
    const ids = { dashcardId: 11, cardId: 7 };
    expect(
      buildAibiPageRequest(
        { kind: "embed-dashcard", token: "a.b.c", parameters: "{}", ...ids },
        request,
      ),
    ).toEqual({
      method: "GET",
      url: "/api/embed/dashboard/a.b.c/dashcard/11/card/7",
      params,
    });
    expect(
      buildAibiPageRequest(
        { kind: "embed-card", token: "a.b.c", parameters: "{}" },
        request,
      ),
    ).toEqual({ method: "GET", url: "/api/embed/card/a.b.c/query", params });
    expect(
      buildAibiPageRequest(
        { kind: "public-dashcard", uuid: "uuid", parameters: "{}", ...ids },
        request,
      ),
    ).toEqual({
      method: "GET",
      url: "/api/public/dashboard/uuid/dashcard/11/card/7",
      params,
    });
    expect(
      buildAibiPageRequest(
        { kind: "public-card", uuid: "uuid", parameters: "{}" },
        request,
      ),
    ).toEqual({ method: "GET", url: "/api/public/card/uuid/query", params });
  });

  it("puts the middleware option on an ad-hoc query", () => {
    const build = (request: Parameters<typeof buildAibiPageRequest>[1]) =>
      buildAibiPageRequest(
        { kind: "adhoc", datasetQuery: { database: 1 }, parameters: undefined },
        request,
      ).body;
    expect(build({ page: 1, items: 100 })).toEqual({
      database: 1,
      middleware: { "aibi-paging": { page: 1, items: 100 } },
    });
    expect(build({ count: true })).toMatchObject({
      middleware: { "aibi-paging": { "count?": true } },
    });
  });
});

describe("readAibiResponse", () => {
  it("reads rows, or the error of a failed query", () => {
    const cols = columns("A");
    expect(readAibiResponse({ data: { rows: [[1], [2]], cols } })).toEqual({
      rows: [[1], [2]],
      cols,
    });
    expect(readAibiResponse({ status: "failed", error: "boom" })).toEqual({
      error: "boom",
      unsupported: false,
    });
  });

  it("knows SQL that can't be paged, in a response or an HTTP error", () => {
    const body = {
      status: "failed",
      error: "no subquery",
      error_type: "aibi-paging-unsupported",
    };
    const failure = { error: "no subquery", unsupported: true };
    expect(readAibiResponse(body)).toEqual(failure);
    expect(readAibiError({ status: 400, data: body })).toEqual(failure);
    expect(readAibiError({ status: 500, data: "down" })).toEqual({
      error: "down",
      unsupported: false,
    });
    expect(readAibiError(new Error("offline"))).toEqual({
      error: "offline",
      unsupported: false,
    });
  });
});

describe("alignAibiRows", () => {
  const rows = [[1, "x", true]];

  it("leaves rows alone when the columns are the same", () => {
    const cols = columns("A", "B", "C");
    expect(alignAibiRows({ rows, cols }, cols)).toBe(rows);
  });

  it("moves values to where the shown columns are", () => {
    expect(
      alignAibiRows({ rows, cols: columns("A", "B", "C") }, columns("C", "A")),
    ).toEqual([[true, 1]]);
  });

  it("refuses a result without one of the shown columns", () => {
    expect(
      alignAibiRows({ rows, cols: columns("A", "B", "C") }, columns("A", "D")),
    ).toBeNull();
  });
});

describe("mergeAibiRemappings", () => {
  it("adds a page's display values to those of the shown result", () => {
    const shown = [
      { name: "ID" },
      { name: "USER_ID", remapping: new Map([[1, "Ann"]]) },
    ];
    const cols = [
      ...columns("ID", "USER_ID"),
      createMockColumn({ name: "NAME", remapped_from: "USER_ID" }),
    ];
    const merged = mergeAibiRemappings(shown, { rows: [[5, 2, "Bob"]], cols });
    expect(merged[0]).toBe(shown[0]);
    expect(merged[1].remapping).toEqual(
      new Map([
        [1, "Ann"],
        [2, "Bob"],
      ]),
    );
    expect(shown[1].remapping?.size).toBe(1);
  });

  it("keeps the same columns when there is nothing to add", () => {
    const shown = columns("ID");
    expect(mergeAibiRemappings(shown, { rows: [[5]], cols: shown })).toBe(
      shown,
    );
  });
});

describe("readAibiTotals", () => {
  it("reads the figures each column has", () => {
    const cols = columns(
      "aibi_rows",
      "aibi_0_nonNull",
      "aibi_0_sum",
      "aibi_0_min",
      "aibi_0_max",
      "aibi_1_nonNull",
      "aibi_2_nonNull",
      "aibi_2_min",
      "aibi_2_max",
    );
    const row = [
      3,
      2,
      "90071992547409930",
      1,
      4,
      3,
      1,
      "2024-01-01T00:00:00Z",
      "2024-02-01T00:00:00Z",
    ];
    expect(
      readAibiTotals(["TOTAL", "NAME", "CREATED_AT"], { rows: [row], cols }),
    ).toEqual({
      rows: 3,
      columns: {
        TOTAL: { nonNull: 2, sum: 90071992547409930, min: 1, max: 4 },
        NAME: { nonNull: 3, sum: null, min: null, max: null },
        CREATED_AT: {
          nonNull: 1,
          sum: null,
          min: "2024-01-01T00:00:00Z",
          max: "2024-02-01T00:00:00Z",
        },
      },
    });
  });

  it("has no sum of no values", () => {
    expect(
      readAibiTotals(["TOTAL"], {
        rows: [[0, 0, null, null, null]],
        cols: columns(
          "AIBI_ROWS",
          "AIBI_0_NONNULL",
          "AIBI_0_SUM",
          "AIBI_0_MIN",
          "AIBI_0_MAX",
        ),
      }),
    ).toEqual({
      rows: 0,
      columns: { TOTAL: { nonNull: 0, sum: null, min: null, max: null } },
    });
  });
});

describe("copyAibiSort and copyAibiColumnNames", () => {
  const cols = columns("A", "B");

  it("keep columns the result has", () => {
    expect(
      copyAibiSort(
        [{ name: "B", dir: "desc" }, { name: "A" }, { name: "Z", dir: "asc" }],
        cols,
      ),
    ).toEqual([
      { name: "B", dir: "desc" },
      { name: "A", dir: "asc" },
    ]);
    expect(copyAibiColumnNames(["B", "Z", "B"], cols)).toEqual(["B"]);
  });

  it("take anything else for nothing", () => {
    expect(copyAibiSort(null, cols)).toEqual([]);
    expect(copyAibiSort([null], cols)).toEqual([]);
    expect(copyAibiColumnNames(undefined, cols)).toEqual([]);
  });
});

describe("aibiHasMore", () => {
  it("follows the total when known, else a full page", () => {
    expect(aibiHasMore(2, 100, 100, 250)).toBe(true);
    expect(aibiHasMore(3, 100, 50, 250)).toBe(false);
    expect(aibiHasMore(1, 100, 100, null)).toBe(true);
    expect(aibiHasMore(1, 100, 40, null)).toBe(false);
  });
});

describe("Metabase's own table and pivot table (AIBI fork)", () => {
  it("reads only the settings of the prefix it is given", () => {
    const settings = {
      "aibi_table.pagination_mode": "server",
      "table.pagination_mode": "off",
      "table.server_paging_ready": true,
    };
    expect(readAibiPagingSettings(settings, "table")?.mode).toBe("off");
    expect(readAibiPagingSettings(settings, "pivot_table")).toBeNull();
    expect(isAibiServerPaged(settings, 10000, "table")).toBe(false);
    expect(
      isAibiServerPaged(
        { "table.pagination_mode": "auto", "table.server_paging_ready": true },
        2000,
        "table",
      ),
    ).toBe(true);
  });

  it("runs an unsaved pivot table's pages on the pivot endpoint", () => {
    const request = buildAibiPageRequest(
      {
        kind: "adhoc",
        datasetQuery: { database: 1 },
        parameters: undefined,
        pivotOptions: { pivot_rows: [0], pivot_cols: [1] },
      },
      { page: 2, items: 100 },
    );
    expect(request).toEqual({
      method: "POST",
      url: "/api/dataset/pivot",
      body: {
        database: 1,
        pivot_rows: [0],
        pivot_cols: [1],
        middleware: { "aibi-paging": { page: 2, items: 100 } },
      },
    });
  });

  it("reads how many groups a pivot table's page holds", () => {
    expect(
      readAibiResponse({
        data: {
          rows: [],
          cols: [],
          aibi_pivot_page: { page: 1, items: 100, groups: 37, hasMore: false },
        },
      }),
    ).toMatchObject({ pivotPage: { groups: 37, hasMore: false } });
  });
});
