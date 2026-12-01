(ns metabase.query-processor.middleware.aibi-paging
  "AIBI fork: server-side paging for custom visualizations.

  A table visualization normally gets Metabase's first 2,000 rows (10,000 aggregated) and pages through them in the
  browser. With `:aibi-paging` in a query's `:middleware`, this pre-processing step turns the run into one page of the
  full result instead, so every row in the database can be reached one `LIMIT/OFFSET` query at a time:

    {:middleware {:aibi-paging {:page 3, :items 100}}}   ; rows 201-300
    {:middleware {:aibi-paging {:count? true}}}          ; one row: how many rows the whole result has

  It runs right after parameters are substituted, so dashboard filters and native template tags apply exactly as they
  do for a normal run, and before the default-limit middleware, which leaves a paged stage alone.

  - A native last stage, or an MBQL one with its own `:limit` (a \"top 5,000\" question), gets an MBQL stage appended,
    and the page goes on that stage. The SQL QP then wraps the native SQL (or the limited query) in a subselect, so the
    page never reaches past what the question itself returns.
  - A plain-rows MBQL stage on a table with no `:order-by` is ordered by the table's primary key, so pages don't overlap
    or skip rows between requests. Native SQL keeps whatever order it has: put an `ORDER BY` in the SQL.
  - Counting always appends a stage holding `count`, so it counts what the question returns, limit included.

  Callers must also skip the results cache: `:middleware` is not part of the cache key, so a page would otherwise be
  served from, or saved over, the card's full cached result. [[metabase.query-processor.card/process-query-for-card]]
  does that."
  (:require
   [metabase.lib.core :as lib]
   [metabase.lib.schema :as lib.schema]
   [metabase.util.malli :as mu]
   [metabase.util.malli.registry :as mr]))

(def max-items
  "The most rows one page may ask for: Metabase's own row limit for a table."
  2000)

(mr/def ::paging
  "What the `:aibi-paging` middleware option holds."
  [:map
   [:page   {:optional true} pos-int?]
   [:items  {:optional true} [:and pos-int? [:<= max-items]]]
   [:count? {:optional true} :boolean]])

(defn paging
  "The paging request in `query`'s middleware options, or `nil` when the query isn't paged."
  [query]
  (not-empty (get-in query [:middleware :aibi-paging])))

(defn- needs-own-stage?
  "Whether the page has to go on a stage of its own rather than on the last one."
  [query]
  (or (lib/native-stage? query -1)
      (some? (lib/current-limit query -1))
      (some? (lib/current-page query -1))))

(defn- primary-key-column [query]
  (when (and (lib/primary-source-table-id query)
             (empty? (lib/aggregations query -1))
             (empty? (lib/breakouts query -1)))
    (some (fn [column]
            (when (and (isa? (:semantic-type column) :type/PK)
                       (= (:table-id column) (lib/primary-source-table-id query)))
              column))
          (lib/orderable-columns query -1))))

(defn- with-stable-order
  "Order a plain-rows stage on a table by its primary key, unless it already has an order."
  [query]
  (if (or (lib/native-stage? query -1)
          (seq (lib/order-bys query -1))
          (> (count (:stages query)) 1))
    query
    (if-let [pk (primary-key-column query)]
      (lib/order-by query -1 pk :asc)
      query)))

(defn- page-query [query {:keys [page items]}]
  (let [query (if (needs-own-stage? query)
                (lib/append-stage query)
                (with-stable-order query))]
    (lib/with-page query -1 {:page (or page 1), :items (min (or items 100) max-items)})))

(defn- count-query [query]
  (-> query
      lib/append-stage
      (lib/aggregate -1 (lib/count))))

(mu/defn apply-aibi-paging :- ::lib.schema/query
  "Pre-processing middleware. Turn a query with `:aibi-paging` middleware options into one page of its result, or into
  a count of its rows. Queries without the option are returned unchanged."
  [query :- ::lib.schema/query]
  (if-let [paging (paging query)]
    (if (:count? paging)
      (count-query query)
      (page-query query paging))
    query))
