/**
 * AIBI fork: server-side paging for custom visualizations.
 *
 * A custom visualization can't make requests of its own (the sandbox blocks
 * `fetch`), so it can only ever see the rows Metabase already fetched, which
 * stop at the row limit. A plugin with a `<prefix>.pagination_mode` setting can
 * have the host fetch its rows one page at a time instead, each page its own
 * `LIMIT/OFFSET` query (the backend's `aibi-paging` middleware):
 *
 *   "auto"    only a result the row limit cut off (`data.rows_truncated`), and
 *             only for a plugin that says it can work without seeing all rows
 *             (`<prefix>.server_paging_ready` is `true`)
 *   "server"  always
 *   "off"     never
 *
 * `<prefix>.server_pagination: true`, from before the modes, means "server".
 *
 * A result whose first page can't be fetched, as with SQL that doesn't run in a
 * subquery (`aibi-paging-unsupported`), isn't paged: the plugin gets the usual
 * result, cut off and with its notice, and no totals.
 *
 * The plugin otherwise gets these extra props (see `custom-viz`'s `viz.ts`):
 *
 *   pagination:      { page, pageSize, hasMore, total, sort, loading, error }
 *   onRequestPage:   (page, pageSize) => void
 *   onRequestSort:   (sort) => void, e.g. [{ name: "TOTAL", dir: "desc" }]
 *   totals:          figures over the whole result, once asked for
 *   onRequestTotals: (columnNames) => void
 *
 * A request goes to the same endpoint the card's own result came from, with
 * the same filter values, so permissions, sandboxing and dashboard filters
 * apply exactly as they do to the first result:
 *
 * - a dashboard card: the dashcard query endpoint
 * - a saved question: the card query endpoint
 * - an unsaved question: `POST /api/dataset`
 * - in a static or guest embed: the embed dashcard or card endpoint
 * - in a public link: the public dashcard or card endpoint
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { api } from "metabase/api/client";
import { useSelector } from "metabase/redux";
import { getParameterValuesBySlug } from "metabase-lib/v1/parameters/utils/parameter-values";
import type {
  Card,
  Dashboard,
  DashboardCard,
  DatasetColumn,
  RowValue,
  Series,
} from "metabase-types/api";

export const AIBI_DEFAULT_PAGE_SIZE = 100;
const MIN_PAGE_SIZE = 10;
/** The backend refuses more per page: Metabase's own table row limit. */
export const AIBI_MAX_PAGE_SIZE = 2000;
/** As many as the backend takes. */
const MAX_SORT_COLUMNS = 20;
const MAX_TOTALS_COLUMNS = 100;

export type AibiSort = { name: string; dir: "asc" | "desc" };

export type AibiPagination = {
  page: number;
  pageSize: number;
  hasMore: boolean;
  total: number | null;
  /** The order the rows on this page are in, as asked for. */
  sort: AibiSort[];
  loading: boolean;
  error: string | null;
};

export type AibiColumnTotals = {
  nonNull: number | null;
  /** `null` for columns that aren't numbers. */
  sum: number | null;
  /** `null` for columns that are neither numbers nor dates. */
  min: RowValue;
  max: RowValue;
};

export type AibiTotals = {
  /** Rows in the whole result. */
  rows: number | null;
  /** By column name. */
  columns: Record<string, AibiColumnTotals>;
  loading: boolean;
  error: string | null;
};

export type AibiPageRequest =
  | { page: number; items: number; sort?: AibiSort[] }
  | { count: true }
  | { totals: { name: string }[] };

export type AibiPagingMode = "auto" | "server" | "off";

const MODE_KEY = ".pagination_mode";
const LEGACY_KEY = ".server_pagination";
const READY_KEY = ".server_paging_ready";

const isPagingMode = (value: unknown): value is AibiPagingMode =>
  value === "auto" || value === "server" || value === "off";

const findPrefix = (
  settings: Record<string, unknown>,
  suffix: string,
  accepts: (value: unknown) => boolean = () => true,
) =>
  Object.keys(settings)
    .find((name) => name.endsWith(suffix) && accepts(settings[name]))
    ?.slice(0, -suffix.length);

/**
 * How the plugin wants its rows paged, and at what page size, or `null` when
 * it has no say in it. The mode comes from the setting whose key ends in
 * `.pagination_mode`, the rest from keys with the same prefix. `onlyPrefix`
 * (AIBI fork, for Metabase's own visualizations such as `table`) reads only
 * keys with that prefix.
 */
export function readAibiPagingSettings(
  settings: Record<string, unknown> | null | undefined,
  onlyPrefix?: string,
): { mode: AibiPagingMode; ready: boolean; pageSize: number } | null {
  if (!settings) {
    return null;
  }
  const prefix =
    onlyPrefix !== undefined
      ? `${onlyPrefix}${MODE_KEY}` in settings
        ? onlyPrefix
        : undefined
      : (findPrefix(settings, MODE_KEY) ??
        findPrefix(settings, LEGACY_KEY, (value) => value === true));
  if (prefix === undefined) {
    return null;
  }
  const storedMode = settings[`${prefix}${MODE_KEY}`];
  const mode = isPagingMode(storedMode)
    ? storedMode
    : settings[`${prefix}${LEGACY_KEY}`] === true
      ? "server"
      : "auto";
  const raw = Number(settings[`${prefix}.page_size`]);
  const pageSize =
    Number.isFinite(raw) && raw > 0
      ? Math.min(AIBI_MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.round(raw)))
      : AIBI_DEFAULT_PAGE_SIZE;
  return { mode, ready: settings[`${prefix}${READY_KEY}`] === true, pageSize };
}

/**
 * Whether a result is paged from the database. `rowsTruncated` is the result's
 * `data.rows_truncated`.
 */
export function isAibiServerPaged(
  settings: Record<string, unknown> | null | undefined,
  rowsTruncated: unknown,
  onlyPrefix?: string,
): boolean {
  const paging = readAibiPagingSettings(settings, onlyPrefix);
  if (!paging) {
    return false;
  }
  return (
    paging.mode === "server" ||
    (paging.mode === "auto" && paging.ready && Boolean(rowsTruncated))
  );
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
  | {
      kind: "embed-card";
      token: string;
      /** Filter values by slug, JSON-encoded as the embed endpoints take them. */
      parameters: string;
    }
  | {
      kind: "public-dashcard";
      uuid: string;
      dashcardId: number;
      cardId: number;
      /** JSON-encoded, as the public endpoints take them. */
      parameters: string;
    }
  | { kind: "public-card"; uuid: string; parameters: string }
  | { kind: "card"; cardId: number; parameters: unknown }
  | {
      kind: "adhoc";
      datasetQuery: unknown;
      parameters: unknown;
      /** A pivot table's `pivot_rows` and the like: run on the pivot endpoint. */
      pivotOptions?: Record<string, unknown>;
    };

/** Where to fetch pages from, or `null` where paging isn't supported. */
export function resolveAibiPagingContext({
  embedToken,
  publicUuid,
  dashboard,
  dashcard,
  card,
  isAdHocResult,
  requestParameters,
  slugParameters,
  questionParameters,
  pivotOptions,
}: {
  embedToken: string | null;
  publicUuid: string | null;
  dashboard: Dashboard | undefined;
  dashcard: DashboardCard | undefined;
  card: Card | undefined;
  /** The shown result is of a query that isn't saved (an edited question). */
  isAdHocResult?: boolean;
  /** The filter values the shown result was run with (its `json_query`). */
  requestParameters: unknown;
  /** Embedded dashboards: the current filter values by slug. */
  slugParameters: Record<string, unknown>;
  /** Public and embedded questions: the `parameters` the result was run with. */
  questionParameters?: string;
  /** AIBI fork: a pivot table's options, for an unsaved one. */
  pivotOptions?: Record<string, unknown>;
}): AibiPagingContext | null {
  if (!card) {
    return null;
  }
  if (!dashcard && (embedToken || publicUuid)) {
    // Without the filter values, a page could be of a different result than
    // the one shown (a public document's card, for one).
    if (questionParameters === undefined) {
      return null;
    }
    return embedToken
      ? {
          kind: "embed-card",
          token: embedToken,
          parameters: questionParameters,
        }
      : publicUuid
        ? {
            kind: "public-card",
            uuid: publicUuid,
            parameters: questionParameters,
          }
        : null;
  }
  if (!dashcard && (typeof card.id !== "number" || isAdHocResult)) {
    return {
      kind: "adhoc",
      datasetQuery: card.dataset_query,
      parameters: requestParameters,
      ...(pivotOptions ? { pivotOptions } : {}),
    };
  }
  if (typeof card.id !== "number") {
    return null;
  }
  if (dashcard) {
    if (dashcard.id <= 0) {
      // Just added to the dashboard: there is no dashcard to query yet.
      return null;
    }
    if (embedToken) {
      return {
        kind: "embed-dashcard",
        token: embedToken,
        dashcardId: dashcard.id,
        cardId: card.id,
        parameters: JSON.stringify(slugParameters),
      };
    }
    if (publicUuid) {
      return {
        kind: "public-dashcard",
        uuid: publicUuid,
        dashcardId: dashcard.id,
        cardId: card.id,
        parameters: JSON.stringify(requestParameters ?? []),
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
  return { kind: "card", cardId: card.id, parameters: requestParameters };
}

export type AibiHttpRequest = {
  method: "GET" | "POST";
  url: string;
  body?: Record<string, unknown>;
  params?: Record<string, unknown>;
};

/** The `aibi_paging` object of the API. */
function toAibiPaging(request: AibiPageRequest): Record<string, unknown> {
  if ("count" in request) {
    return { count: true };
  }
  if ("totals" in request) {
    return { totals: request.totals };
  }
  const { page, items, sort } = request;
  return { page, items, ...(sort && sort.length > 0 ? { sort } : {}) };
}

/** The HTTP request for one page, the row count or totals in `context`. */
export function buildAibiPageRequest(
  context: AibiPagingContext,
  request: AibiPageRequest,
): AibiHttpRequest {
  const paging = toAibiPaging(request);
  switch (context.kind) {
    case "dashcard":
      return {
        method: "POST",
        url: `/api/dashboard/${context.dashboardId}/dashcard/${context.dashcardId}/card/${context.cardId}/query`,
        body: { parameters: context.parameters ?? [], aibi_paging: paging },
      };
    case "card":
      return {
        method: "POST",
        url: `/api/card/${context.cardId}/query`,
        body: { parameters: context.parameters ?? [], aibi_paging: paging },
      };
    case "embed-dashcard":
    case "embed-card":
    case "public-dashcard":
    case "public-card":
      return {
        method: "GET",
        url: getAibiGetUrl(context),
        params: {
          parameters: context.parameters,
          aibi_paging: JSON.stringify(paging),
        },
      };
    case "adhoc":
      return {
        method: "POST",
        url: context.pivotOptions ? "/api/dataset/pivot" : "/api/dataset",
        body: {
          ...(context.datasetQuery as Record<string, unknown>),
          ...context.pivotOptions,
          ...(context.parameters ? { parameters: context.parameters } : {}),
          middleware: {
            "aibi-paging": "count" in request ? { "count?": true } : paging,
          },
        },
      };
  }
}

function getAibiGetUrl(
  context: Extract<
    AibiPagingContext,
    {
      kind: "embed-dashcard" | "embed-card" | "public-dashcard" | "public-card";
    }
  >,
): string {
  switch (context.kind) {
    case "embed-dashcard":
      return `/api/embed/dashboard/${context.token}/dashcard/${context.dashcardId}/card/${context.cardId}`;
    case "embed-card":
      return `/api/embed/card/${context.token}/query`;
    case "public-dashcard":
      return `/api/public/dashboard/${context.uuid}/dashcard/${context.dashcardId}/card/${context.cardId}`;
    case "public-card":
      return `/api/public/card/${context.uuid}/query`;
  }
}

/** What a pivot table's page holds (`data.aibi_pivot_page`). */
type AibiPivotPage = { groups?: number; hasMore?: boolean };

type AibiResult = {
  rows: RowValue[][];
  cols: DatasetColumn[];
  pivotPage?: AibiPivotPage;
};

type DatasetResponse = {
  status?: string;
  error?: unknown;
  error_type?: string;
  data?: {
    rows?: RowValue[][];
    cols?: DatasetColumn[];
    aibi_pivot_page?: AibiPivotPage;
  };
};

export type AibiFailure = {
  error: string;
  /** This result can't be paged at all, as its SQL doesn't run in a subquery. */
  unsupported: boolean;
};

const isUnsupported = (body: unknown) =>
  (body as DatasetResponse | null | undefined)?.error_type ===
  "aibi-paging-unsupported";

/** The rows of a query response, or an error message for a failed one. */
export function readAibiResponse(response: unknown): AibiResult | AibiFailure {
  const dataset = (response ?? {}) as DatasetResponse;
  if (dataset.status === "failed" || dataset.error) {
    const error = dataset.error;
    return {
      error:
        typeof error === "string"
          ? error
          : ((error as { message?: string } | undefined)?.message ??
            "The query failed"),
      unsupported: isUnsupported(dataset),
    };
  }
  const rows = dataset.data?.rows;
  return Array.isArray(rows)
    ? {
        rows,
        cols: dataset.data?.cols ?? [],
        ...(dataset.data?.aibi_pivot_page
          ? { pivotPage: dataset.data.aibi_pivot_page }
          : {}),
      }
    : { error: "No rows in the response", unsupported: false };
}

/**
 * The rows of a page, with their values where the shown result's columns say
 * they are. A page can have columns in other places: the host takes columns
 * that only hold display values for another one (`remapped_from`) out of a
 * result before a visualization sees it, and adding a stage can move them.
 */
export function alignAibiRows(
  { rows, cols }: AibiResult,
  shownCols: { name: string }[],
): RowValue[][] | null {
  const names = cols.map((col) => col.name);
  if (
    names.length === 0 ||
    (names.length === shownCols.length &&
      shownCols.every((col, index) => col.name === names[index]))
  ) {
    return rows;
  }
  const indexes = shownCols.map((col) => names.indexOf(col.name));
  return indexes.includes(-1)
    ? null
    : rows.map((row) => indexes.map((index) => row[index]));
}

/**
 * The display values (`remapping`) a page adds to the shown result's columns:
 * those of the shown result only cover its own rows.
 */
export function mergeAibiRemappings<T extends RemappableColumn>(
  shownCols: T[],
  { rows, cols }: AibiResult,
): T[] {
  let changed = false;
  const merged = shownCols.map((col) => {
    const from = cols.findIndex(({ name }) => name === col.name);
    const to = cols.findIndex(
      ({ remapped_from }) => remapped_from != null && remapped_from === col.name,
    );
    if (from < 0 || to < 0 || !(col.remapping instanceof Map)) {
      return col;
    }
    changed = true;
    const remapping = new Map(col.remapping);
    rows.forEach((row) => remapping.set(row[from], row[to]));
    return { ...col, remapping };
  });
  return changed ? merged : shownCols;
}

type RemappableColumn = { name: string; remapping?: unknown };

const toNumber = (value: RowValue): number | null => {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** The totals in a response to a request for those of columns `names`. */
export function readAibiTotals(
  names: string[],
  { rows, cols }: AibiResult,
): Pick<AibiTotals, "rows" | "columns"> {
  const row = rows[0] ?? [];
  // Some databases change the case of a column's name.
  const values = new Map(
    cols.map((col, index) => [col.name.toLowerCase(), row[index]]),
  );
  const figure = (name: string) => values.get(name.toLowerCase()) ?? null;
  return {
    rows: toNumber(figure("aibi_rows")),
    columns: Object.fromEntries(
      names.map((name, index) => {
        const isNumber = values.has(`aibi_${index}_sum`);
        // Integers JavaScript can't hold exactly arrive as strings.
        const bound = (value: RowValue) => (isNumber ? toNumber(value) : value);
        return [
          name,
          {
            nonNull: toNumber(figure(`aibi_${index}_nonNull`)),
            sum: toNumber(figure(`aibi_${index}_sum`)),
            min: bound(figure(`aibi_${index}_min`)),
            max: bound(figure(`aibi_${index}_max`)),
          },
        ];
      }),
    ),
  };
}

/**
 * A plain copy of the order a plugin asked for, of columns there are. What a
 * plugin hands over are its membrane's proxies.
 */
export function copyAibiSort(
  sort: unknown,
  cols: { name: string }[],
): AibiSort[] {
  if (!Array.isArray(sort)) {
    return [];
  }
  return Array.from(sort as Partial<AibiSort>[])
    .map(
      (item): AibiSort => ({
        name: String(item?.name),
        dir: item?.dir === "desc" ? "desc" : "asc",
      }),
    )
    .filter(({ name }) => cols.some((col) => col.name === name))
    .slice(0, MAX_SORT_COLUMNS);
}

/** A plain copy of the column names a plugin asked for, of columns there are. */
export function copyAibiColumnNames(
  names: unknown,
  cols: { name: string }[],
): string[] {
  if (!Array.isArray(names)) {
    return [];
  }
  return Array.from(new Set(Array.from(names as unknown[]).map(String)))
    .filter((name) => cols.some((col) => col.name === name))
    .slice(0, MAX_TOTALS_COLUMNS);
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

/** What went wrong with a request that was refused (an HTTP error). */
export function readAibiError(error: unknown): AibiFailure {
  const data = (error as { data?: unknown } | null)?.data;
  if (typeof data === "string") {
    return { error: data, unsupported: false };
  }
  const { message, error: dataError } = (data ?? {}) as {
    message?: string;
    error?: unknown;
  };
  return {
    error:
      message ??
      (typeof dataError === "string" ? dataError : undefined) ??
      (error as { message?: string } | null)?.message ??
      "Couldn't load that page",
    unsupported: isUnsupported(data),
  };
}

async function runAibiRequest(
  context: AibiPagingContext,
  request: AibiPageRequest,
  signal: AbortSignal,
): Promise<AibiResult | AibiFailure> {
  const { method, url, body, params } = buildAibiPageRequest(context, request);
  try {
    return readAibiResponse(
      await api.request({ method, url, body, params, signal }),
    );
  } catch (error) {
    return readAibiError(error);
  }
}

// Results that turned out not to be pageable, by when they were run, so that
// the row count under the question knows too.
const unpagedRuns = new Set<string>();
const unpagedListeners = new Set<() => void>();

function markAibiUnpaged(startedAt: string) {
  unpagedRuns.add(startedAt);
  unpagedListeners.forEach((listener) => listener());
}

const subscribeToUnpaged = (listener: () => void) => {
  unpagedListeners.add(listener);
  return () => {
    unpagedListeners.delete(listener);
  };
};

/** Whether paging the result that was run at `startedAt` has failed. */
export function useIsAibiUnpaged(startedAt: string | null | undefined) {
  return useSyncExternalStore(
    subscribeToUnpaged,
    () => startedAt != null && unpagedRuns.has(startedAt),
  );
}

type PagingState = {
  page: number;
  /** The result of `page`; `null` until the first page has arrived. */
  result: AibiResult | null;
  total: number | null;
  sort: AibiSort[];
  loading: boolean;
  error: string | null;
};

const INITIAL_STATE: PagingState = {
  page: 1,
  result: null,
  total: null,
  sort: [],
  loading: false,
  error: null,
};

const CHANGED_COLUMNS_ERROR = "The columns of this result have changed";

/**
 * The series and paging props to hand a custom visualization, or `null` when
 * it gets the usual result (paging off, not needed, or not supported here).
 */
export function useAibiServerPaging({
  settings,
  series,
  card,
  dashboard,
  dashcard,
  embedToken,
  publicUuid,
  questionParameters,
  settingsPrefix,
  isPivot = false,
  pivotOptions,
}: {
  settings: Record<string, unknown>;
  series: Series;
  card: Card | undefined;
  dashboard: Dashboard | undefined;
  dashcard: DashboardCard | undefined;
  embedToken: string | null;
  publicUuid: string | null;
  questionParameters?: string;
  /** Read only the paging settings with this prefix, see [[readAibiPagingSettings]]. */
  settingsPrefix?: string;
  /**
   * AIBI fork: Metabase's pivot table, paged by its outermost row group when
   * it has more rows than it can show (`pivot_rows_truncated`).
   */
  isPivot?: boolean;
  /** The pivot table's options, for an unsaved one. */
  pivotOptions?: Record<string, unknown>;
}): {
  series: Series;
  pagination: AibiPagination;
  onRequestPage: (page: number, pageSize: number) => void;
  onRequestSort: (sort: AibiSort[] | null) => void;
  totals: AibiTotals | undefined;
  onRequestTotals: (columnNames: string[]) => void;
  /** Whether a page has arrived, and how many groups a pivot table's has. */
  page: { hasArrived: boolean; groups: number | null };
} | null {
  const first = series?.[0];
  const isPaged =
    // a visualizer card's rows come from several results
    !first?.columnValuesMapping &&
    isAibiServerPaged(
      settings,
      isPivot ? first?.data?.pivot_rows_truncated : first?.data?.rows_truncated,
      settingsPrefix,
    );
  const pivotOptionsKey = JSON.stringify(pivotOptions ?? null);
  const pageSize =
    readAibiPagingSettings(settings, settingsPrefix)?.pageSize ??
    AIBI_DEFAULT_PAGE_SIZE;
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
  // An edited question keeps its card's id, but its result isn't the card's.
  const isAdHocResult =
    (first as (Series[number] & { context?: string }) | undefined)?.context ===
    "ad-hoc";

  const context = useMemo(
    () =>
      isPaged
        ? resolveAibiPagingContext({
            embedToken,
            publicUuid,
            dashboard,
            dashcard,
            card: card ?? first?.card,
            isAdHocResult,
            requestParameters: JSON.parse(requestParametersKey),
            slugParameters: JSON.parse(slugParametersKey),
            questionParameters,
            pivotOptions: JSON.parse(pivotOptionsKey) ?? undefined,
          })
        : null,
    // Keyed on contents: the host hands over fresh objects on most renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      isPaged,
      embedToken,
      publicUuid,
      dashboard?.id,
      dashcard?.id,
      card?.id ?? first?.card?.id,
      JSON.stringify((card ?? first?.card)?.dataset_query ?? null),
      isAdHocResult,
      requestParametersKey,
      slugParametersKey,
      questionParameters,
      pivotOptionsKey,
    ],
  );

  // A new result (a filter changed, the card re-ran) starts again at page 1.
  const resetKey = context
    ? JSON.stringify([context, first?.started_at ?? null, pageSize])
    : null;

  // The result that can't be paged, if this one turns out to be one.
  const [unpagedKey, setUnpagedKey] = useState<string | null>(null);
  const startedAt = first?.started_at;
  const giveUp = useCallback(() => {
    setUnpagedKey(resetKey);
    if (startedAt) {
      markAibiUnpaged(startedAt);
    }
  }, [resetKey, startedAt]);
  const giveUpRef = useRef(giveUp);
  giveUpRef.current = giveUp;

  const [state, setState] = useState<PagingState>(INITIAL_STATE);
  const hasPageRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const contextRef = useRef(context);
  contextRef.current = context;
  const shownCols = first?.data?.cols ?? [];
  const colsRef = useRef(shownCols);
  colsRef.current = shownCols;
  // The order last asked for, which every page is fetched in; `state.sort` is
  // the one the rows are in.
  const sortRef = useRef<AibiSort[]>([]);

  const loadPage = useCallback((page: number, items: number) => {
    const current = contextRef.current;
    if (!current) {
      return;
    }
    // Only the latest request counts.
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const sort = sortRef.current;
    setState((previous) => ({ ...previous, loading: true, error: null }));
    runAibiRequest(current, { page, items, sort }, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) {
          return;
        }
        const failure =
          "error" in result
            ? result
            : alignAibiRows(result, colsRef.current)
              ? null
              : { error: CHANGED_COLUMNS_ERROR, unsupported: false };
        if (failure) {
          if (failure.unsupported || !hasPageRef.current) {
            giveUpRef.current();
          }
          setState((previous) => ({
            ...previous,
            loading: false,
            error: failure.error,
          }));
        } else if (!("error" in result)) {
          hasPageRef.current = true;
          setState((previous) => ({
            ...previous,
            page,
            result,
            sort,
            loading: false,
          }));
        }
      },
    );
  }, []);

  useEffect(() => {
    if (!resetKey || !contextRef.current) {
      return;
    }
    sortRef.current = copyAibiSort(sortRef.current, colsRef.current);
    hasPageRef.current = false;
    setState(INITIAL_STATE);
    loadPage(1, pageSize);

    const countController = new AbortController();
    runAibiRequest(
      contextRef.current,
      { count: true },
      countController.signal,
    ).then(
      (result) => {
        // The pager works without a total; it just can't show "of N".
        if (countController.signal.aborted || "error" in result) {
          return;
        }
        const total = Number(result.rows[0]?.[0]);
        if (Number.isFinite(total)) {
          setState((previous) => ({ ...previous, total }));
        }
      },
    );
    return () => {
      countController.abort();
      controllerRef.current?.abort();
    };
  }, [resetKey, pageSize, loadPage]);

  const { totals, onRequestTotals } = useAibiTotals(
    resetKey,
    contextRef,
    colsRef,
    giveUpRef,
  );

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

  const onRequestSort = useCallback(
    (sort: unknown) => {
      const nextSort = copyAibiSort(sort, colsRef.current);
      // A plugin may ask on every render.
      if (JSON.stringify(nextSort) !== JSON.stringify(sortRef.current)) {
        sortRef.current = nextSort;
        loadPage(1, pageSize);
      }
    },
    [loadPage, pageSize],
  );

  const pagedSeries = useMemo(() => {
    if (!first?.data) {
      return series;
    }
    const aligned = state.result
      ? alignAibiRows(state.result, first.data.cols)
      : null;
    // Until page 1 arrives, the start of the usual result stands in for it; a
    // pivot table's would be a misleading part of one.
    const rows = aligned ?? (isPivot ? [] : first.data.rows.slice(0, pageSize));
    const cols = state.result
      ? mergeAibiRemappings(first.data.cols, state.result)
      : first.data.cols;
    return [
      {
        ...first,
        data: {
          ...first.data,
          rows,
          cols,
          rows_truncated: 0,
          ...(isPivot ? { pivot_rows_truncated: undefined } : {}),
        },
      },
      ...series.slice(1),
    ] as Series;
  }, [series, first, state.result, pageSize, isPivot]);

  if (!context || !first?.data || unpagedKey === resetKey) {
    return null;
  }
  const groups = state.result?.pivotPage?.groups ?? null;
  // a pivot table's pages are of groups, not rows
  const rowsOnPage = groups ?? pagedSeries[0].data.rows.length;
  return {
    series: pagedSeries,
    pagination: {
      page: state.page,
      pageSize,
      hasMore: aibiHasMore(state.page, pageSize, rowsOnPage, state.total),
      total: state.total,
      sort: state.sort,
      loading: state.loading || (state.result === null && !state.error),
      error: state.error,
    },
    onRequestPage,
    onRequestSort,
    totals,
    onRequestTotals,
    page: { hasArrived: state.result !== null, groups },
  };
}

const EMPTY_TOTALS: AibiTotals = {
  rows: null,
  columns: {},
  loading: true,
  error: null,
};

/**
 * Figures over the whole result, of the columns the plugin asks for. Nothing is
 * queried until it asks; after that they follow the result: a new one
 * (`resetKey`) fetches them again.
 */
function useAibiTotals(
  resetKey: string | null,
  contextRef: { current: AibiPagingContext | null },
  colsRef: { current: { name: string }[] },
  giveUpRef: { current: () => void },
): {
  totals: AibiTotals | undefined;
  onRequestTotals: (columnNames: string[]) => void;
} {
  const [totals, setTotals] = useState<AibiTotals | undefined>(undefined);
  const [namesKey, setNamesKey] = useState("[]");

  const onRequestTotals = useCallback(
    (columnNames: unknown) =>
      setNamesKey(
        JSON.stringify(copyAibiColumnNames(columnNames, colsRef.current)),
      ),
    [colsRef],
  );

  useEffect(() => {
    const names = copyAibiColumnNames(JSON.parse(namesKey), colsRef.current);
    if (!resetKey || !contextRef.current || names.length === 0) {
      setTotals(undefined);
      return;
    }
    // The figures of another result must not be shown next to this one's rows.
    setTotals(EMPTY_TOTALS);
    const controller = new AbortController();
    runAibiRequest(
      contextRef.current,
      { totals: names.map((name) => ({ name })) },
      controller.signal,
    ).then(
      (result) => {
        if (controller.signal.aborted) {
          return;
        }
        if ("error" in result && result.unsupported) {
          giveUpRef.current();
        }
        setTotals(
          "error" in result
            ? { ...EMPTY_TOTALS, loading: false, error: result.error }
            : {
                ...readAibiTotals(names, result),
                loading: false,
                error: null,
              },
        );
      },
    );
    return () => controller.abort();
  }, [resetKey, namesKey, contextRef, colsRef, giveUpRef]);

  return { totals, onRequestTotals };
}
