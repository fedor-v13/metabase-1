(ns metabase.query-processor.middleware.aibi-paging
  "AIBI fork: server-side paging for custom visualizations.

  A table visualization normally gets Metabase's first 2,000 rows (10,000 aggregated) and pages through them in the
  browser. With `:aibi-paging` in a query's `:middleware`, this pre-processing step turns the run into one page of the
  full result instead, so every row in the database can be reached one `LIMIT/OFFSET` query at a time:

    {:middleware {:aibi-paging {:page 3, :items 100}}}   ; rows 201-300
    {:middleware {:aibi-paging {:page 1, :items 100
                                :sort [{:name \"TOTAL\", :dir :desc}]}}} ; the 100 rows with the highest TOTAL
    {:middleware {:aibi-paging {:count? true}}}          ; one row: how many rows the whole result has
    {:middleware {:aibi-paging {:totals [{:name \"TOTAL\"}]}}} ; one row: figures over the whole result

  It runs right after parameters are substituted, so dashboard filters and native template tags apply exactly as they
  do for a normal run, and before the default-limit middleware, which leaves a paged stage alone. Sandboxing runs after
  it and replaces the source tables underneath, so every form only ever sees the rows the user may see.

  - A native last stage, or an MBQL one with its own `:limit` (a \"top 5,000\" question), gets an MBQL stage appended,
    and the page goes on that stage. The SQL QP then wraps the native SQL (or the limited query) in a subselect, so the
    page never reaches past what the question itself returns.
  - A plain-rows MBQL stage on a table with no `:order-by` is ordered by the table's primary key, so pages don't overlap
    or skip rows between requests. Native SQL keeps whatever order it has: put an `ORDER BY` in the SQL.
  - `:sort` orders the whole result before the page is cut. Ties are broken by the table's primary key where there is
    one, else by the other returned columns, so pages don't overlap. A question's own order comes after the `:sort`.
  - Counting always appends a stage holding `count`, so it counts what the question returns, limit included.
  - `:totals` appends a stage holding, for the whole result, `aibi_rows` and for the i-th requested column
    `aibi_<i>_nonNull`, and `aibi_<i>_sum` / `aibi_<i>_min` / `aibi_<i>_max` where its type has them (numbers have all
    three, dates have min and max).

  `:sort` and `:totals` name columns the way results do (`:name`); a name the query doesn't return is an error.

  Callers must also skip the results cache: `:middleware` is not part of the cache key, so a page would otherwise be
  served from, or saved over, the card's full cached result. They must skip saving result metadata too, or the card's
  columns become those of a count. [[metabase.query-processor.card/process-query-for-card]]
  and [[metabase.query-processor.card/aibi-paging-middleware]] do that."
  (:require
   [metabase.lib.core :as lib]
   [metabase.lib.metadata :as lib.metadata]
   [metabase.lib.schema :as lib.schema]
   [metabase.lib.schema.expression :as lib.schema.expression]
   [metabase.lib.schema.middleware-options :as lib.schema.middleware-options]
   [metabase.query-processor.error-type :as qp.error-type]
   [metabase.query-processor.pipeline :as qp.pipeline]
   [metabase.util.i18n :refer [tru]]
   [metabase.util.malli :as mu]
   [metabase.util.malli.registry :as mr]))

(set! *warn-on-reflection* true)

(def max-items
  "The most rows one page may ask for: Metabase's own row limit for a table."
  2000)

(mr/def ::paging
  "What the `:aibi-paging` middleware option holds."
  [:ref ::lib.schema.middleware-options/aibi-paging])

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

(defn- plain-table-rows?
  "Whether `query` returns plain rows of one table, so that the table's primary key identifies a row of the result."
  [query]
  (let [stage (lib/query-stage query -1)]
    (and (= (count (:stages query)) 1)
         (lib/primary-source-table-id query)
         (empty? (:joins stage))
         (empty? (:aggregation stage))
         (empty? (:breakout stage)))))

(defn- primary-key-columns
  "Those of `columns` that make up the primary key of the table `query` reads."
  [query columns]
  (let [table-id (lib/primary-source-table-id query)]
    (filter (fn [column]
              (and table-id
                   (isa? (:semantic-type column) :type/PK)
                   (= (:table-id column) table-id)
                   ;; a self-referencing foreign key makes the same table implicitly joinable
                   (not (:fk-field-id column))))
            columns)))

;;; ----------------------------------------------- Returned columns -----------------------------------------------

(defn- unknown-column-error [column-name]
  (ex-info (tru "Paging: the query does not return a column named {0}." (pr-str column-name))
           {:type qp.error-type/invalid-query, :status-code 400, :column column-name}))

(defn- effective-type [column]
  ((some-fn :effective-type :base-type) column))

(defn- orderable-type? [column-type]
  (boolean
   (some (partial isa? column-type) lib.schema.expression/orderable-types)))

(defn- find-by-name [columns column-name]
  (some #(when (= (:name %) column-name) %) columns))

(defn- native-columns-of-card
  "The columns a native card returned the last time it ran, if known."
  [query]
  (when-let [card-id (get-in query [:info :card-id])]
    (when-let [card (lib.metadata/card query card-id)]
      (when (seq (:result-metadata card))
        (remove :remapped-from (lib/returned-columns query card))))))

(defn- native-columns-from-run
  "The columns of a native query with no usable card metadata, found by fetching one row of it. This is a normal run as
  the current user, so the same permission checks apply as to the page itself."
  [query]
  (let [probe  (-> query
                   (update :middleware dissoc :aibi-paging :userland-query? :add-default-userland-constraints?)
                   (update :middleware assoc :skip-results-metadata? true)
                   (dissoc :cache-strategy :constraints :parameters :user-parameters)
                   ;; already substituted into the SQL
                   (lib/update-query-stage -1 dissoc :template-tags :parameters)
                   lib/append-stage
                   (lib/limit -1 1))
        ;; The outer run may be streaming to the client; don't let this one end that stream.
        result (binding [qp.pipeline/*result* qp.pipeline/default-result-handler]
                 ((requiring-resolve 'metabase.query-processor/process-query) probe))]
    (for [{:keys [base_type effective_type], column-name :name} (get-in result [:data :cols])]
      {:name           column-name
       :base-type      (some-> base_type keyword)
       :effective-type (some-> effective_type keyword)})))

(defn- native-column
  "Columns of a native last stage have no metadata to refer to, only names."
  [{column-name :name, :as column}]
  (let [column-type (or (effective-type column) :type/*)]
    {:name   column-name
     :type   column-type
     :->ref  (fn [] [:field {:lib/uuid (str (random-uuid)), :base-type column-type} column-name])
     :column column}))

(defn- mbql-column [column]
  (let [inherited (lib/update-keys-for-col-from-previous-stage column)]
    {:name   (:name column)
     :type   (effective-type column)
     :->ref  (fn [] (lib/ref inherited))
     :column column}))

(defn- output-columns
  "The columns `query` returns, each with `:->ref`, which makes a new reference to it for a stage appended to `query`.
  `column-names` are the ones that will be asked for."
  [query column-names]
  (let [columns (lib/returned-columns query)]
    (if (or (seq columns) (not (lib/native-stage? query -1)))
      (mapv mbql-column columns)
      (let [known (native-columns-of-card query)]
        (mapv native-column
              (if (and (seq known) (every? (partial find-by-name known) column-names))
                known
                ;; unsaved, never ran, or its SQL changed since
                (native-columns-from-run query)))))))

(defn- output-column [columns column-name]
  (or (find-by-name columns column-name)
      (throw (unknown-column-error column-name))))

;;; ----------------------------------------------------- Sort -----------------------------------------------------

(defn- sort-direction [{:keys [dir]}]
  (if (= (some-> dir keyword) :desc) :desc :asc))

(defn- sortable-output-column [columns column-name]
  (let [column (output-column columns column-name)]
    (when-not (orderable-type? (:type column))
      (throw (ex-info (tru "Paging: can''t sort by {0}." (pr-str column-name))
                      {:type qp.error-type/invalid-query, :status-code 400, :column column-name})))
    column))

(defn- sort-on-own-stage
  "Put `sort` on a stage appended to `query`."
  [query sort]
  (let [columns  (output-columns query (map :name sort))
        wanted   (mapv (fn [{column-name :name, :as sort-item}]
                         [(sortable-output-column columns column-name) (sort-direction sort-item)])
                       sort)
        pks      (when (plain-table-rows? query)
                   (let [pks (primary-key-columns query (map :column columns))]
                     ;; part of a composite key doesn't identify a row
                     (when (= (count pks) (count (primary-key-columns query (lib/orderable-columns query -1))))
                       (set (map :name pks)))))
        ties     (or (not-empty (filterv (comp #(contains? pks %) :name) columns))
                     (filterv (comp orderable-type? :type) columns))
        ordering (concat wanted (map (fn [column] [column :asc]) ties))]
    (:query
     (reduce (fn [{:keys [query seen]} [{column-name :name, :keys [->ref]} direction]]
               (if (contains? seen column-name)
                 {:query query, :seen seen}
                 {:query (lib/order-by query -1 (->ref) direction)
                  :seen  (conj seen column-name)}))
             {:query (lib/append-stage query), :seen #{}}
             ordering))))

(def ^:private window-function-tags #{:cum-sum :cum-count :offset})

(defn- has-window-function? [query]
  (let [{:keys [aggregation expressions]} (lib/query-stage query -1)]
    (boolean
     (some #(and (vector? %) (contains? window-function-tags (first %)))
           (tree-seq coll? seq [aggregation expressions])))))

(defn- sort-in-place
  "Put `sort` on the last stage of an MBQL `query`, ahead of any order it already has, or return `nil` if one of its
  columns can't be ordered by there."
  [query sort]
  (let [returned  (vec (lib/returned-columns query))
        orderable (vec (lib/orderable-columns query -1))
        position  (fn [column-or-ref]
                    (when (seq orderable)
                      (when-let [match (lib/find-matching-column query -1 column-or-ref orderable)]
                        (some (fn [[i column]] (when (= column match) i))
                              (map-indexed vector orderable)))))
        wanted    (mapv (fn [{column-name :name, :as sort-item}]
                          [(position (or (find-by-name returned column-name)
                                         (throw (unknown-column-error column-name))))
                           (sort-direction sort-item)])
                        sort)]
    (when (every? (comp some? first) wanted)
      (let [existing   (lib/order-bys query -1)
            breakouts  (count (lib/breakouts query -1))
            key-cols   (when (plain-table-rows? query)
                         (seq (primary-key-columns query orderable)))
            tie-cols   (cond
                         key-cols
                         key-cols

                         ;; the breakouts together identify a row of an aggregated result
                         (or (pos? breakouts)
                             (seq (lib/aggregations query -1)))
                         (take breakouts returned)

                         :else
                         returned)
            clause-pos (fn [[_direction _opts [tag :as expr]]]
                         (when (contains? #{:field :expression :aggregation} tag)
                           (position expr)))
            ordering   (concat wanted
                               (map (fn [[direction _opts _expr :as clause]]
                                      [(clause-pos clause) direction clause])
                                    existing)
                               (for [column tie-cols
                                     :let   [pos (position column)]
                                     :when  pos]
                                 [pos :asc]))]
        (:query
         (reduce (fn [{:keys [query seen]} [pos direction clause]]
                   (cond
                     (and pos (contains? seen pos)) {:query query, :seen seen}
                     pos   {:query (lib/order-by query -1 (nth orderable pos) direction)
                            :seen  (conj seen pos)}
                     ;; an order by something that isn't a column
                     :else {:query (lib/order-by query -1 clause nil), :seen seen}))
                 {:query (lib/remove-all-order-bys query -1), :seen #{}}
                 ordering))))))

(defn- with-sort
  "`query` ordered by `sort`, with a last stage the page can go on."
  [query sort]
  (or (when-not (or (needs-own-stage? query) (has-window-function? query))
        (sort-in-place query sort))
      (sort-on-own-stage query sort)))

;;; ----------------------------------------------------- Pages ----------------------------------------------------

(defn- with-stable-order
  "Order a plain-rows stage on a table by its primary key, unless it already has an order."
  [query]
  (if (or (seq (lib/order-bys query -1))
          (seq (lib/aggregations query -1))
          (seq (lib/breakouts query -1))
          (> (count (:stages query)) 1))
    query
    (reduce (fn [query pk] (lib/order-by query -1 pk :asc))
            query
            (primary-key-columns query (lib/orderable-columns query -1)))))

(defn- page-query [query {:keys [page items sort]}]
  (let [query (cond
                (seq sort)               (with-sort query sort)
                (needs-own-stage? query) (lib/append-stage query)
                :else                    (with-stable-order query))]
    (lib/with-page query -1 {:page (or page 1), :items (min (or items 100) max-items)})))

(defn- count-query [query]
  (-> query
      lib/append-stage
      (lib/aggregate -1 (lib/count))))

;;; ---------------------------------------------------- Totals ----------------------------------------------------

(defn- aggregation-options [alias-name]
  {:lib/uuid (str (random-uuid)), :name alias-name, :display-name alias-name})

(defn- total-aggregations
  "The figures for the `i`th requested column: how many values it has, plus whatever its type can be added up to."
  [i {column-type :type, :keys [->ref]}]
  (let [number?   (isa? column-type :type/Number)
        temporal? (isa? column-type :type/Temporal)
        figure    (fn [tag figure-name]
                    [tag (aggregation-options (format "aibi_%d_%s" i figure-name)) (->ref)])]
    (cond-> [(figure :count "nonNull")]
      number?                (conj (figure :sum "sum"))
      (or number? temporal?) (conj (figure :min "min")
                                   (figure :max "max")))))

(defn- totals-query [query totals]
  (let [columns  (when (seq totals)
                   (output-columns query (map :name totals)))
        selected (mapv #(output-column columns (:name %)) totals)]
    (reduce (fn [query aggregation] (lib/aggregate query -1 aggregation))
            (lib/append-stage query)
            (cons [:count (aggregation-options "aibi_rows")]
                  (apply concat (map-indexed total-aggregations selected))))))

(mu/defn apply-aibi-paging :- ::lib.schema/query
  "Pre-processing middleware. Turn a query with `:aibi-paging` middleware options into one page of its result, a count
  of its rows, or totals over all of them. Queries without the option are returned unchanged."
  [query :- ::lib.schema/query]
  (if-let [{:keys [count? totals], :as paging} (paging query)]
    (cond
      count?         (count-query query)
      (some? totals) (totals-query query totals)
      :else          (page-query query paging))
    query))
