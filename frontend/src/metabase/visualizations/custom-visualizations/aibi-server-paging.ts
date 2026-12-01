/**
 * AIBI fork: server-side paging for custom visualizations.
 *
 * A custom visualization can't make requests of its own (the sandbox blocks
 * `fetch`), so it can only ever see the rows Metabase already fetched: the
 * first 2,000. When a plugin turns on a `<prefix>.server_pagination` setting,
 * the host fetches its rows one page at a time instead, each page its own
 * `LIMIT/OFFSET` query (the backend's `aibi-paging` middleware), and hands the
 * plugin two extra props:
 *
 *   pagination:    { page, pageSize, hasMore, total, loading, error }
 *   onRequestPage: (page, pageSize) => void
 *
 * A request goes to the same endpoint the card's own result came from, with
 * the same filter values, so permissions, sandboxing and dashboard filters
 * apply exactly as they do to the first result:
 *
 * - a dashboard card: the dashcard query endpoint
 * - a dashboard card in a static or guest embed: the embed dashcard endpoint
 * - a saved question: the card query endpoint
 * - an unsaved question: `POST /api/dataset`
 *
 * Public links and embedded single questions aren't paged yet; the plugin then
 * gets no paging props and shows the usual result.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "metabase/api/client";
import { useSelector } from "metabase/redux";
import { getParameterValuesBySlug } from "metabase-lib/v1/parameters/utils/parameter-values";
import type {
  Card,
  Dashboard,
  DashboardCard,
  RowValue,
  Series,
} from "metabase-types/api";

export const AIBI_DEFAULT_PAGE_SIZE = 100;
const MIN_PAGE_SIZE = 10;
/** The backend refuses more per page: Metabase's own table row limit. */
export const AIBI_MAX_PAGE_SIZE = 2000;

export type AibiPagination = {
  page: number;
  pageSize: number;
  hasMore: boolean;
  total: number | null;
  loading: boolean;
  error: string | null;
};

export type AibiPageRequest = { page: number; items: number } | { count: true };

/**
 * Whether the plugin asked for server-side paging, and at what page size. A
 * plugin opts in with a setting whose key ends in `.server_pagination`; the
 * page size comes from the `.page_size` key with the same prefix.
 */
export function readAibiPagingSettings(
  settings: Record<string, unknown> | null | undefined,
): { pageSize: number } | null {
  if (!settings) {
    return null;
  }
  const key = Object.keys(settings).find(
    (name) =>
      name.endsWith(".server_pagination") && settings[name] === true,
  );
  if (!key) {
    return null;
  }
  const prefix = key.slice(0, -".server_pagination".length);
  const raw = Number(settings[`${prefix}.page_size`]);
  const pageSize =
    Number.isFinite(raw) && raw > 0
      ? Math.min(AIBI_MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.round(raw)))
      : AIBI_DEFAULT_PAGE_SIZE;
  return { pageSize };
}

export type AibiPagingContext =
  | {
      kind: "dashcard";
      dashboardId: number;
      dashcardId: number;
      cardId: number;
      parameters: unknown;
    }
  | {
      kind: "embed-dashcard";
      token: string;
      dashcardId: number;
      cardId: number;
      /** Filter values by slug, JSON-encoded as the embed endpoints take them. */
      parameters: string;
    }
  | { kind: "card"; cardId: number; parameters: unknown }
  | { kind: "adhoc"; datasetQuery: unknown; parameters: unknown };

/** Where to fetch pages from, or `null` where paging isn't supported. */
export function resolveAibiPagingContext({
  embedToken,
  publicUuid,
  dashboard,
  dashcard,
  card,
  requestParameters,
  slugParameters,
}: {
  embedToken: string | null;
  publicUuid: string | null;
  dashboard: Dashboard | undefined;
  dashcard: DashboardCard | undefined;
  card: Card | undefined;
  /** The filter values the shown result was run with (its `json_query`). */
  requestParameters: unknown;
  /** Embedded dashboards: the current filter values by slug. */
  slugParameters: Record<string, unknown>;
}): AibiPagingContext | null {
  if (!card || typeof card.id !== "number") {
    if (card && !embedToken && !publicUuid && !dashcard) {
      return {
        kind: "adhoc",
        datasetQuery: card.dataset_query,
        parameters: requestParameters,
      };
    }
    return null;
  }
  if (publicUuid) {
    return null;
  }
  if (dashcard) {
    if (embedToken) {
      return {
        kind: "embed-dashcard",
        token: embedToken,
        dashcardId: dashcard.id,
        cardId: card.id,
        parameters: JSON.stringify(slugParameters),
      };
    }
    const dashboardId = dashboard?.id ?? dashcard.dashboard_id;
    if (typeof dashboardId !== "number") {
      // A transient dashboard (an x-ray): nothing saved to page through.
      return null;
    }
    return {
      kind: "dashcard",
      dashboardId,
      dashcardId: dashcard.id,
      cardId: card.id,
      parameters: requestParameters,
    };
  }
  if (embedToken) {
    // An embedded single question: not paged yet.
    return null;
  }
  return { kind: "card", cardId: card.id, parameters: requestParameters };
}

export type AibiHttpRequest = {
  method: "GET" | "POST";
  url: string;
  body?: Record<string, unknown>;
  params?: Record<string, unknown>;
};

/** The HTTP request for one page (or the row count) in `context`. */
export function buildAibiPageRequest(
  context: AibiPagingContext,
  request: AibiPageRequest,
): AibiHttpRequest {
  const paging =
    "count" in request
      ? { count: true }
      : { page: request.page, items: request.items };
  switch (context.kind) {
    case "dashcard":
      return {
        method: "POST",
        url: `/api/dashboard/${context.dashboardId}/dashcard/${context.dashcardId}/card/${context.cardId}/query`,
        body: { parameters: context.parameters ?? [], aibi_paging: paging },
      };
    case "embed-dashcard":
      return {
        method: "GET",
        url: `/api/embed/dashboard/${context.token}/dashcard/${context.dashcardId}/card/${context.cardId}`,
        params: {
          parameters: context.parameters,
          ...("count" in request
            ? { aibi_count: "true" }
            : { aibi_page: request.page, aibi_items: request.items }),
        },
      };
    case "card":
      return {
        method: "POST",
        url: `/api/card/${context.cardId}/query`,
        body: { parameters: context.parameters ?? [], aibi_paging: paging },
      };
    case "adhoc":
      return {
        method: "POST",
        url: "/api/dataset",
        body: {
          ...(context.datasetQuery as Record<string, unknown>),
          ...(context.parameters ? { parameters: context.parameters } : {}),
          middleware: {
            "aibi-paging":
              "count" in request
                ? { "count?": true }
                : { page: request.page, items: request.items },
          },
        },
      };
  }
}

type DatasetResponse = {
  status?: string;
  error?: unknown;
  data?: { rows?: RowValue[][] };
};

/** The rows of a query response, or an error message for a failed one. */
export function readAibiResponse(
  response: unknown,
): { rows: RowValue[][] } | { error: string } {
  const dataset = (response ?? {}) as DatasetResponse;
  if (dataset.status === "failed" || dataset.error) {
    const error = dataset.error;
    return {
      error:
        typeof error === "string"
          ? error
          : ((error as { message?: string } | undefined)?.message ??
            "The query failed"),
    };
  }
  const rows = dataset.data?.rows;
  return Array.isArray(rows) ? { rows } : { error: "No rows in the response" };
}

/** Whether a page comes after this one. */
export function aibiHasMore(
  page: number,
  pageSize: number,
  rowsOnPage: number,
  total: number | null,
) {
  return total !== null ? page * pageSize < total : rowsOnPage >= pageSize;
}

function errorMessage(error: unknown): string {
  const data = (error as { data?: unknown } | null)?.data;
  if (typeof data === "string") {
    return data;
  }
  const message =
    (data as { message?: string } | undefined)?.message ??
    (error as { message?: string } | undefined)?.message;
  return message ?? "Couldn't load that page";
}

async function runAibiRequest(
  context: AibiPagingContext,
  request: AibiPageRequest,
  signal: AbortSignal,
) {
  const { method, url, body, params } = buildAibiPageRequest(context, request);
  const response = await api.request({ method, url, body, params, signal });
  return readAibiResponse(response);
}

type PagingState = {
  page: number;
  /** The rows of `page`; `null` until the first page has arrived. */
  rows: RowValue[][] | null;
  total: number | null;
  loading: boolean;
  error: string | null;
};

const INITIAL_STATE: PagingState = {
  page: 1,
  rows: null,
  total: null,
  loading: false,
  error: null,
};

/**
 * The series and paging props to hand a custom visualization, or `null` when
 * it gets the usual result (paging off, or not supported here).
 */
export function useAibiServerPaging({
  settings,
  series,
  card,
  dashboard,
  dashcard,
  embedToken,
  publicUuid,
}: {
  settings: Record<string, unknown>;
  series: Series;
  card: Card | undefined;
  dashboard: Dashboard | undefined;
  dashcard: DashboardCard | undefined;
  embedToken: string | null;
  publicUuid: string | null;
}): {
  series: Series;
  pagination: AibiPagination;
  onRequestPage: (page: number, pageSize: number) => void;
} | null {
  const pagingSettings = readAibiPagingSettings(settings);
  const pageSize = pagingSettings?.pageSize ?? AIBI_DEFAULT_PAGE_SIZE;
  const first = series?.[0];
  const parameterValues = useSelector(
    (state) => state.dashboard?.parameterValues,
  );

  const slugParametersKey = JSON.stringify(
    embedToken && dashboard?.parameters
      ? getParameterValuesBySlug(dashboard.parameters, parameterValues ?? {})
      : {},
  );
  const requestParametersKey = JSON.stringify(
    first?.json_query?.parameters ?? null,
  );

  const context = useMemo(
    () =>
      pagingSettings
        ? resolveAibiPagingContext({
            embedToken,
            publicUuid,
            dashboard,
            dashcard,
            card: card ?? first?.card,
            requestParameters: JSON.parse(requestParametersKey),
            slugParameters: JSON.parse(slugParametersKey),
          })
        : null,
    // Keyed on contents: the host hands over fresh objects on most renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      Boolean(pagingSettings),
      embedToken,
      publicUuid,
      dashboard?.id,
      dashcard?.id,
      card?.id ?? first?.card?.id,
      JSON.stringify((card ?? first?.card)?.dataset_query ?? null),
      requestParametersKey,
      slugParametersKey,
    ],
  );

  // A new result (a filter changed, the card re-ran) starts again at page 1.
  const resetKey = context
    ? JSON.stringify([context, first?.started_at ?? null, pageSize])
    : null;

  const [state, setState] = useState<PagingState>(INITIAL_STATE);
  const controllerRef = useRef<AbortController | null>(null);
  const contextRef = useRef(context);
  contextRef.current = context;

  const loadPage = useCallback((page: number, items: number) => {
    const current = contextRef.current;
    if (!current) {
      return;
    }
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setState((previous) => ({ ...previous, loading: true, error: null }));
    runAibiRequest(current, { page, items }, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) {
          return;
        }
        setState((previous) =>
          "error" in result
            ? { ...previous, loading: false, error: result.error }
            : { ...previous, page, rows: result.rows, loading: false },
        );
      },
      (error) => {
        if (controller.signal.aborted) {
          return;
        }
        setState((previous) => ({
          ...previous,
          loading: false,
          error: errorMessage(error),
        }));
      },
    );
  }, []);

  useEffect(() => {
    if (!resetKey || !contextRef.current) {
      return;
    }
    setState(INITIAL_STATE);
    loadPage(1, pageSize);

    const countController = new AbortController();
    runAibiRequest(
      contextRef.current,
      { count: true },
      countController.signal,
    ).then(
      (result) => {
        if (countController.signal.aborted || "error" in result) {
          return;
        }
        const total = Number(result.rows[0]?.[0]);
        if (Number.isFinite(total)) {
          setState((previous) => ({ ...previous, total }));
        }
      },
      // The pager works without a total; it just can't show "of N".
      () => {},
    );
    return () => {
      countController.abort();
      controllerRef.current?.abort();
    };
  }, [resetKey, pageSize, loadPage]);

  const onRequestPage = useCallback(
    (page: unknown, items: unknown) => {
      // Copied out of the plugin's membrane proxies before use.
      const nextPage = Math.max(1, Math.floor(Number(page)) || 1);
      const nextItems = Number(items);
      loadPage(
        nextPage,
        Number.isFinite(nextItems) && nextItems > 0
          ? Math.min(AIBI_MAX_PAGE_SIZE, Math.floor(nextItems))
          : pageSize,
      );
    },
    [loadPage, pageSize],
  );

  const pagedSeries = useMemo(() => {
    if (!first) {
      return series;
    }
    // Until page 1 arrives, the start of the usual result stands in for it.
    const rows = state.rows ?? first.data.rows.slice(0, pageSize);
    return [
      {
        ...first,
        data: { ...first.data, rows, rows_truncated: 0 },
      },
      ...series.slice(1),
    ] as Series;
  }, [series, first, state.rows, pageSize]);

  if (!context || !first) {
    return null;
  }
  const rowsOnPage = pagedSeries[0].data.rows.length;
  return {
    series: pagedSeries,
    pagination: {
      page: state.page,
      pageSize,
      hasMore: aibiHasMore(state.page, pageSize, rowsOnPage, state.total),
      total: state.total,
      loading: state.loading || state.rows === null,
      error: state.error,
    },
    onRequestPage,
  };
}
