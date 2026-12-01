import {
  createMockCard,
  createMockDashboard,
  createMockDashboardCard,
} from "metabase-types/api/mocks";

import {
  AIBI_DEFAULT_PAGE_SIZE,
  AIBI_MAX_PAGE_SIZE,
  aibiHasMore,
  buildAibiPageRequest,
  readAibiPagingSettings,
  readAibiResponse,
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

describe("readAibiPagingSettings", () => {
  it("is off unless a *.server_pagination setting is on", () => {
    expect(readAibiPagingSettings({})).toBeNull();
    expect(
      readAibiPagingSettings({ "aibi_table.server_pagination": false }),
    ).toBeNull();
  });

  it("reads the page size with the same prefix, clamped", () => {
    expect(
      readAibiPagingSettings({ "aibi_table.server_pagination": true }),
    ).toEqual({ pageSize: AIBI_DEFAULT_PAGE_SIZE });
    expect(
      readAibiPagingSettings({
        "aibi_table.server_pagination": true,
        "aibi_table.page_size": 250,
      }),
    ).toEqual({ pageSize: 250 });
    expect(
      readAibiPagingSettings({
        "aibi_table.server_pagination": true,
        "aibi_table.page_size": 1e6,
      }),
    ).toEqual({ pageSize: AIBI_MAX_PAGE_SIZE });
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

  it("doesn't page public links, embedded questions or x-rays", () => {
    expect(
      resolveAibiPagingContext({ ...base, publicUuid: "uuid", card }),
    ).toBeNull();
    expect(
      resolveAibiPagingContext({ ...base, embedToken: "a.b.c", card }),
    ).toBeNull();
    const transient = createMockDashboardCard({
      id: 11,
      dashboard_id: "transient" as unknown as number,
    });
    expect(
      resolveAibiPagingContext({ ...base, card, dashcard: transient }),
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

  it("sends reserved query params to the embed endpoint", () => {
    expect(
      buildAibiPageRequest(
        {
          kind: "embed-dashcard",
          token: "a.b.c",
          dashcardId: 11,
          cardId: 7,
          parameters: "{}",
        },
        { page: 2, items: 50 },
      ),
    ).toEqual({
      method: "GET",
      url: "/api/embed/dashboard/a.b.c/dashcard/11/card/7",
      params: { parameters: "{}", aibi_page: 2, aibi_items: 50 },
    });
  });

  it("puts the middleware option on an ad-hoc query", () => {
    const request = buildAibiPageRequest(
      { kind: "adhoc", datasetQuery: { database: 1 }, parameters: undefined },
      { page: 1, items: 100 },
    );
    expect(request.body).toEqual({
      database: 1,
      middleware: { "aibi-paging": { page: 1, items: 100 } },
    });
  });
});

describe("readAibiResponse", () => {
  it("reads rows, or the error of a failed query", () => {
    expect(readAibiResponse({ data: { rows: [[1], [2]] } })).toEqual({
      rows: [[1], [2]],
    });
    expect(readAibiResponse({ status: "failed", error: "boom" })).toEqual({
      error: "boom",
    });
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
