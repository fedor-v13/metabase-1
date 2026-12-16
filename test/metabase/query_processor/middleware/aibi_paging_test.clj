(ns metabase.query-processor.middleware.aibi-paging-test
  "AIBI fork: server-side paging for custom visualizations."
  (:require
   [clojure.test :refer :all]
   [metabase.embedding-rest.api.embed-test :as embed-test]
   [metabase.lib.core :as lib]
   [metabase.lib.test-metadata :as meta]
   [metabase.query-processor.card :as qp.card]
   [metabase.query-processor.middleware.aibi-paging :as aibi-paging]
   [metabase.query-processor.test :as qp]
   [metabase.test :as mt]
   [metabase.util.json :as json]
   [toucan2.core :as t2]))

(defn- venues-query []
  (lib/query meta/metadata-provider (meta/table-metadata :venues)))

(defn- paged [query paging]
  (aibi-paging/apply-aibi-paging (assoc-in query [:middleware :aibi-paging] paging)))

;;; ------------------------------------------------- Pre-processing -------------------------------------------------

(deftest ^:parallel no-paging-test
  (testing "a query without the option is left alone"
    (let [query (venues-query)]
      (is (= query (aibi-paging/apply-aibi-paging query))))))

(deftest ^:parallel page-on-last-stage-test
  (testing "a plain-rows stage on a table gets the page and a primary-key order"
    (let [query (paged (venues-query) {:page 3, :items 25})]
      (is (= 1 (count (:stages query))))
      (is (= {:page 3, :items 25} (lib/current-page query -1)))
      (is (=? [[:asc {} [:field {} (meta/id :venues :id)]]]
              (lib/order-bys query -1))))))

(deftest ^:parallel keep-existing-order-test
  (testing "an order the question already has is kept"
    (let [query (-> (venues-query)
                    (lib/order-by (meta/field-metadata :venues :name) :desc)
                    (paged {:page 1, :items 10}))]
      (is (=? [[:desc {} [:field {} (meta/id :venues :name)]]]
              (lib/order-bys query -1))))))

(deftest ^:parallel own-limit-gets-own-stage-test
  (testing "a question with its own :limit is paged on a stage above it, so the limit still holds"
    (let [query (-> (venues-query)
                    (lib/limit 30)
                    (paged {:page 2, :items 25}))]
      (is (= 2 (count (:stages query))))
      (is (= 30 (lib/current-limit query 0)))
      (is (= {:page 2, :items 25} (lib/current-page query -1))))))

(deftest ^:parallel native-gets-own-stage-test
  (testing "a native stage is paged by an MBQL stage on top of it"
    (let [query (-> (lib/native-query meta/metadata-provider "SELECT * FROM venues ORDER BY id")
                    (paged {:page 2, :items 10}))]
      (is (= 2 (count (:stages query))))
      (is (lib/native-stage? query 0))
      (is (= {:page 2, :items 10} (lib/current-page query -1))))))

(deftest ^:parallel items-are-capped-test
  (testing "no page holds more than the row limit"
    (is (= aibi-paging/max-items
           (:items (lib/current-page (paged (venues-query) {:page 1, :items 50000}) -1))))))

(deftest ^:parallel count-test
  (testing "counting appends a stage holding `count`"
    (let [query (paged (venues-query) {:count? true})]
      (is (= 2 (count (:stages query))))
      (is (=? [[:count {}]] (lib/aggregations query -1))))))

(deftest ^:parallel sort-in-place-test
  (testing "a sort goes on the question's own stage, with the primary key as tie-breaker"
    (let [query (paged (venues-query) {:page 1, :items 10, :sort [{:name "PRICE", :dir :desc}]})]
      (is (= 1 (count (:stages query))))
      (is (=? [[:asc {} [:case {} [[[:is-null {} [:field {} (meta/id :venues :price)]] 1]] 0]]
               [:desc {} [:field {} (meta/id :venues :price)]]
               [:asc {} [:field {} (meta/id :venues :id)]]]
              (lib/order-bys query -1)))))
  (testing "the question's own order comes after it, without repeating a column"
    (let [query (-> (venues-query)
                    (lib/order-by (meta/field-metadata :venues :name) :desc)
                    (lib/order-by (meta/field-metadata :venues :price) :asc)
                    (paged {:page 1, :items 10, :sort [{:name "PRICE", :dir :desc}]}))]
      (is (=? [[:asc {} [:case {} some? some?]]
               [:desc {} [:field {} (meta/id :venues :price)]]
               [:desc {} [:field {} (meta/id :venues :name)]]
               [:asc {} [:field {} (meta/id :venues :id)]]]
              (lib/order-bys query -1)))))
  (testing "the direction defaults to ascending"
    (is (=? [[:asc {} [:case {} some? some?]] [:asc {} [:field {} (meta/id :venues :price)]] [:asc {} some?]]
            (lib/order-bys (paged (venues-query) {:page 1, :items 10, :sort [{:name "PRICE"}]}) -1)))))

(deftest ^:parallel sort-aggregated-test
  (testing "an aggregated result is ordered by its columns, with the breakouts as tie-breaker"
    (let [query (-> (venues-query)
                    (lib/aggregate (lib/count))
                    (lib/breakout (meta/field-metadata :venues :price))
                    (paged {:page 1, :items 10, :sort [{:name "count", :dir :desc}]}))]
      (is (= 2 (count (:stages query))))
      (is (=? [[:asc {} [:case {} some? some?]]
               [:desc {} [:field {} "count"]]
               [:asc {} [:field {} "PRICE"]]]
              (lib/order-bys query -1))))))

(deftest ^:parallel sort-on-own-stage-test
  (testing "a question with its own :limit is sorted on a stage above it, so the limit still picks the same rows"
    (let [query (-> (venues-query)
                    (lib/limit 30)
                    (paged {:page 1, :items 10, :sort [{:name "PRICE", :dir :desc}]}))]
      (is (= 2 (count (:stages query))))
      (is (= 30 (lib/current-limit query 0)))
      (is (nil? (lib/order-bys query 0)))
      (is (=? [[:asc {} [:case {} [[[:is-null {} [:field {} "PRICE"]] 1]] 0]]
               [:desc {} [:field {} "PRICE"]]
               [:asc {} [:field {} "ID"]]]
              (lib/order-bys query -1)))))
  (testing "without a primary key, the other returned columns break ties"
    (let [query (-> (venues-query)
                    (lib/with-fields [(meta/field-metadata :venues :name)
                                      (meta/field-metadata :venues :price)])
                    (lib/limit 30)
                    (paged {:page 1, :items 10, :sort [{:name "PRICE", :dir :desc}]}))]
      (is (=? [[:asc {} [:case {} some? some?]]
               [:desc {} [:field {} "PRICE"]]
               [:asc {} [:field {} "NAME"]]]
              (lib/order-bys query -1))))))

(deftest ^:parallel totals-test
  (testing "totals append a stage with the figures a column's type has"
    (let [query (paged (venues-query) {:totals [{:name "PRICE"} {:name "NAME"}]})]
      (is (= 2 (count (:stages query))))
      (is (=? [[:count {:name "aibi_rows"}]
               [:count {:name "aibi_0_nonNull"} [:field {} "PRICE"]]
               [:sum {:name "aibi_0_sum"} [:* {} [:field {} "PRICE"] 1.0]]
               [:min {:name "aibi_0_min"} [:field {} "PRICE"]]
               [:max {:name "aibi_0_max"} [:field {} "PRICE"]]
               [:count {:name "aibi_1_nonNull"} [:field {} "NAME"]]]
              (lib/aggregations query -1)))))
  (testing "no columns is just the rows"
    (is (=? [[:count {:name "aibi_rows"}]]
            (lib/aggregations (paged (venues-query) {:totals []}) -1)))))

(deftest ^:parallel inner-order-test
  (let [ordered (lib/order-by (venues-query) (meta/field-metadata :venues :name) :desc)
        forms   [{:count? true} {:totals [{:name "PRICE"}]}]]
    (testing "a count or totals doesn't order what it counts: SQL Server would cap it"
      (doseq [form forms]
        (is (nil? (lib/order-bys (paged ordered form) 0)))
        (is (:qp/aibi-unordered? (lib/query-stage (paged ordered form) 0)))))
    (testing "with a limit the order decides which rows there are, so it stays"
      (doseq [form forms]
        (is (=? [[:desc {} [:field {} (meta/id :venues :name)]]]
                (lib/order-bys (paged (lib/limit ordered 30) form) 0)))))
    (testing "the stage a page goes on keeps its order"
      (is (=? [[:desc {} [:field {} (meta/id :venues :name)]]]
              (lib/order-bys (paged ordered {:page 1, :items 10}) -1))))))

(deftest ^:parallel unknown-columns-test
  (testing "only columns the query returns can be sorted by or added up"
    (doseq [query  [(venues-query) (lib/limit (venues-query) 30)]
            paging [{:page 1, :items 10, :sort [{:name "NOPE", :dir :asc}]}
                    {:totals [{:name "NOPE"}]}]]
      (is (thrown-with-msg? clojure.lang.ExceptionInfo #"does not return a column named"
                            (paged query paging))))
    (is (thrown-with-msg? clojure.lang.ExceptionInfo #"does not return a column named"
                          (-> (venues-query)
                              (lib/with-fields [(meta/field-metadata :venues :name)])
                              (paged {:page 1, :items 10, :sort [{:name "PRICE", :dir :asc}]}))))))

;;; --------------------------------------------------- End to end ---------------------------------------------------

(defn- run [query paging]
  (mt/rows (qp/process-query (assoc query :middleware {:aibi-paging paging}))))

(deftest mbql-pages-test
  (testing "pages of an MBQL question are consecutive, in primary-key order"
    (let [query (mt/mbql-query venues {:fields [$id]})]
      (is (= (map vector (range 1 11)) (map #(vector (long (first %))) (run query {:page 1, :items 10}))))
      (is (= (map vector (range 11 21)) (map #(vector (long (first %))) (run query {:page 2, :items 10}))))
      (testing "past the end is empty"
        (is (= [] (run query {:page 11, :items 10})))))))

(deftest native-pages-test
  ;; SQL Server refuses an ORDER BY in a subselect: that SQL can't be paged there (see `unpageable-sql-test`)
  (mt/test-drivers (disj (mt/normal-drivers-with-feature :nested-queries) :sqlserver)
    (testing "a native question is paged through a subselect"
      (let [query (mt/native-query {:query (str "SELECT " (mt/format-name "id") " FROM " (mt/format-name "venues")
                                                " ORDER BY " (mt/format-name "id"))})]
        (is (= [11 12 13 14 15]
               (map (comp long first) (run query {:page 3, :items 5}))))))))

(deftest count-rows-test
  (testing "the count covers the whole result, not Metabase's row limit"
    (is (= [[100]] (mt/formatted-rows [int] (qp/process-query (assoc (mt/mbql-query venues)
                                                                       :middleware {:aibi-paging {:count? true}})))))))

(defn- all-pages [query sort items]
  (mapcat (fn [page] (run query {:page page, :items items, :sort sort}))
          (range 1 (inc (/ 100 items)))))

(deftest sorted-pages-test
  (testing "pages of a sorted result are consecutive pieces of the whole result in that order"
    (let [query (mt/mbql-query venues {:fields [$id $price]})
          rows  (map (partial mapv long) (all-pages query [{:name "PRICE", :dir :desc}] 10))]
      (is (= 100 (count rows) (count (set rows))))
      (is (= (sort-by (juxt (comp - second) first) rows)
             rows)))))

(deftest sorted-native-pages-test
  (testing "a native question is sorted as a whole, and ties don't move rows between pages"
    (let [query (mt/native-query {:query "SELECT ID, PRICE FROM VENUES"})
          rows  (map (partial mapv long) (all-pages query [{:name "PRICE", :dir :desc}] 10))]
      (is (= 100 (count rows) (count (set rows))))
      (is (= (sort-by (juxt (comp - second) first) rows)
             rows)))))

(deftest sorted-limited-pages-test
  (testing "sorting a question with its own limit only reorders the rows it returns"
    (let [query (mt/mbql-query venues {:fields [$id], :order-by [[:asc $id]], :limit 30})]
      (is (= (range 30 20 -1)
             (map (comp long first) (run query {:page 1, :items 10, :sort [{:name "ID", :dir :desc}]})))))))

(deftest sorted-aggregated-pages-test
  (let [query (mt/mbql-query venues {:aggregation [[:count]], :breakout [$price]})]
    (is (= [[2 59] [1 22]]
           (map (partial mapv long) (run query {:page 1, :items 2, :sort [{:name "count", :dir :desc}]}))))))

(deftest nulls-last-test
  (testing "rows without a value come last in both directions"
    (let [query (mt/native-query {:query (str "SELECT 1 AS \"N\" UNION ALL SELECT 2 AS \"N\""
                                              " UNION ALL SELECT CAST(NULL AS INTEGER) AS \"N\"")})]
      (doseq [[dir expected] {:asc [1 2 nil], :desc [2 1 nil]}]
        (is (= expected
               (map (comp #(some-> % long) first)
                    (run query {:page 1, :items 10, :sort [{:name "N", :dir dir}]}))))))))

(defn- run-totals
  "The totals as a map of column name -> value."
  [query totals]
  (let [results (qp/process-query (assoc query :middleware {:aibi-paging {:totals totals}}))]
    (zipmap (map :name (mt/cols results))
            (map #(if (number? %) (long %) %) (first (mt/rows results))))))

(deftest integer-overflow-test
  (testing "a sum beyond what an INT holds"
    (is (= 4294967294
           (get (run-totals (mt/native-query {:query (str "SELECT CAST(2147483647 AS INTEGER) AS \"N\" UNION ALL"
                                                           " SELECT CAST(2147483647 AS INTEGER) AS \"N\"")})
                             [{:name "N"}])
                "aibi_0_sum")))))

(def ^:private price-totals
  {"aibi_rows" 100, "aibi_0_nonNull" 100, "aibi_0_sum" 203, "aibi_0_min" 1, "aibi_0_max" 4})

(deftest totals-of-the-whole-result-test
  (testing "MBQL"
    (is (= price-totals
           (run-totals (mt/mbql-query venues) [{:name "PRICE"}]))))
  (testing "native"
    (is (= price-totals
           (run-totals (mt/native-query {:query "SELECT * FROM VENUES"}) [{:name "PRICE"}]))))
  (testing "a question with its own limit: of the rows it returns"
    (is (= {"aibi_rows" 10, "aibi_0_nonNull" 10, "aibi_0_sum" 55, "aibi_0_min" 1, "aibi_0_max" 10}
           (run-totals (mt/mbql-query venues {:fields [$id], :order-by [[:asc $id]], :limit 10}) [{:name "ID"}]))))
  (testing "nulls count as rows, but not as values"
    (is (= {"aibi_rows" 3, "aibi_0_nonNull" 2, "aibi_0_sum" 3, "aibi_0_min" 1, "aibi_0_max" 2}
           (run-totals (mt/native-query {:query (str "SELECT 1 AS \"N\" UNION ALL SELECT 2 AS \"N\""
                                                     " UNION ALL SELECT CAST(NULL AS INTEGER) AS \"N\"")})
                       [{:name "N"}]))))
  (testing "a filtered question"
    (is (= 0 (get (run-totals (mt/mbql-query venues {:filter [:= $price 99]}) [{:name "PRICE"}]) "aibi_rows")))))

(deftest unknown-native-columns-test
  (let [query (mt/native-query {:query "SELECT ID FROM VENUES"})]
    (doseq [paging [{:page 1, :items 5, :sort [{:name "PRICE", :dir :asc}]}
                    {:totals [{:name "PRICE"}]}]]
      (is (thrown-with-msg? clojure.lang.ExceptionInfo #"does not return a column named"
                            (run query paging))))))

(deftest unpageable-sql-test
  (testing "SQL that doesn't run in a subselect fails with an error type of its own, for every form"
    (doseq [paging [{:page 1, :items 5} {:count? true} {:totals [{:name "ID"}]}]]
      (testing (pr-str paging)
        (is (=? {:status :failed, :error_type :aibi-paging-unsupported}
                (qp/process-query
                 (qp/userland-query
                  (assoc (mt/native-query {:query "EXPLAIN SELECT ID FROM VENUES"})
                         :middleware {:aibi-paging paging})))))))))

(deftest dataset-endpoint-test
  (testing "POST /api/dataset pages an unsaved question"
    (is (= [[3] [4]]
           (->> (mt/user-http-request :crowberto :post 202 "dataset"
                                      (assoc (mt/mbql-query venues {:fields [$id]})
                                             :middleware {:aibi-paging {:page 2, :items 2}}))
                mt/rows
                (map (partial mapv long))))))
  (testing "sorted"
    (is (= [[100] [99]]
           (->> (mt/user-http-request :crowberto :post 202 "dataset"
                                      (assoc (mt/mbql-query venues {:fields [$id]})
                                             :middleware {:aibi-paging {:page 1
                                                                        :items 2
                                                                        :sort [{:name "ID", :dir "desc"}]}}))
                mt/rows
                (map (partial mapv long)))))))

;;; ------------------------------------------------------ API -------------------------------------------------------

(deftest card-query-endpoint-test
  (testing "POST /api/card/:id/query takes aibi_paging"
    (mt/with-temp [:model/Card {card-id :id} {:dataset_query (mt/mbql-query venues {:fields [$id]})}]
      (let [rows (fn [body]
                   (mt/rows (mt/user-http-request :crowberto :post 202 (format "card/%d/query" card-id) body)))]
        (is (= [6 7 8 9 10] (map (comp long first) (rows {:aibi_paging {:page 2, :items 5}}))))
        (is (= [[100]] (rows {:aibi_paging {:count true}})))
        (testing "without it, the usual result"
          (is (= 100 (count (rows {})))))
        (testing "a page is not served from, nor saved over, the cached full result"
          (is (= 5 (count (rows {:aibi_paging {:page 1, :items 5}}))))
          (is (= 100 (count (rows {})))))))))

(deftest card-sort-and-totals-endpoint-test
  (doseq [[query-type query] {"MBQL"   (mt/mbql-query venues {:fields [$id $price]})
                              "native" (mt/native-query {:query "SELECT ID, PRICE FROM VENUES"})}]
    (testing query-type
      (mt/with-temp [:model/Card {card-id :id} {:dataset_query query}]
        (let [run  (fn [status body]
                     (mt/user-http-request :crowberto :post status (format "card/%d/query" card-id) body))
              rows (fn [body] (map (partial mapv long) (mt/rows (run 202 body))))]
          (is (= 100 (count (rows {}))))
          (is (= [[100 2] [99 2]]
                 (rows {:aibi_paging {:page 1, :items 2, :sort [{:name "ID", :dir "desc"}]}})))
          (is (= [[100 100 203 1 4]]
                 (rows {:aibi_paging {:totals [{:name "PRICE"}]}})))
          (testing "an unknown column is an error, not a query"
            (is (=? {:status "failed"}
                    (mt/user-http-request :crowberto :post (format "card/%d/query" card-id)
                                          {:aibi_paging {:totals [{:name "NAME"}]}}))))
          (testing "a direction other than asc and desc is refused"
            (run 400 {:aibi_paging {:page 1, :sort [{:name "ID", :dir "sideways"}]}})))))))

(deftest result-metadata-is-kept-test
  (testing "a page, count or totals run doesn't replace the card's saved columns"
    (mt/with-temp [:model/Card {card-id :id} {:dataset_query (mt/native-query {:query "SELECT ID, PRICE FROM VENUES"})}]
      (let [run     (fn [body]
                      (mt/user-http-request :crowberto :post 202 (format "card/%d/query" card-id) body))
            columns (fn [] (map :name (t2/select-one-fn :result_metadata :model/Card :id card-id)))]
        (run {})
        (is (= ["ID" "PRICE"] (columns)))
        (doseq [paging [{:count true} {:totals [{:name "PRICE"}]} {:page 2, :items 5}]]
          (run {:aibi_paging paging})
          (is (= ["ID" "PRICE"] (columns))))))))

(deftest public-card-endpoint-test
  (testing "GET /api/public/card/:uuid/query takes aibi_paging as JSON"
    (mt/with-temporary-setting-values [enable-public-sharing true]
      (let [uuid (str (random-uuid))]
        (mt/with-temp [:model/Card _ {:dataset_query (mt/mbql-query venues {:fields [$id]}), :public_uuid uuid}]
          (let [rows (fn [paging]
                       (mt/rows (mt/client :get 202 (format "public/card/%s/query" uuid)
                                           :aibi_paging (json/encode paging))))]
            (is (= [[100] [99]]
                   (map (partial mapv long) (rows {:page 1, :items 2, :sort [{:name "ID", :dir "desc"}]}))))
            (is (= [[100]] (rows {:count true}))))
          (testing "an invalid one is refused"
            (mt/client :get 400 (format "public/card/%s/query" uuid) :aibi_paging "{\"items\": 5000}")))))))

(deftest public-dashcard-endpoint-test
  (testing "GET /api/public/dashboard/:uuid/dashcard/:id/card/:id takes aibi_paging as JSON"
    (mt/with-temporary-setting-values [enable-public-sharing true]
      (let [uuid (str (random-uuid))]
        (mt/with-temp [:model/Dashboard {dashboard-id :id} {:public_uuid uuid}
                       :model/Card {card-id :id} {:dataset_query (mt/mbql-query venues {:fields [$id]})}
                       :model/DashboardCard {dashcard-id :id} {:dashboard_id dashboard-id, :card_id card-id}]
          (is (= [[100] [99]]
                 (->> (mt/client :get 202 (format "public/dashboard/%s/dashcard/%d/card/%d" uuid dashcard-id card-id)
                                 :aibi_paging (json/encode {:page 1, :items 2, :sort [{:name "ID", :dir "desc"}]}))
                      mt/rows
                      (map (partial mapv long))))))))))

(deftest embedded-card-endpoint-test
  (testing "GET /api/embed/card/:token/query takes aibi_paging as JSON, and locked parameters apply to every form"
    (embed-test/with-embedding-enabled-and-new-secret-key!
      (mt/with-temp [:model/Card card {:enable_embedding true
                                       :embedding_params {:price "locked"}
                                       :dataset_query
                                       (mt/native-query
                                        {:query         "SELECT ID, PRICE FROM VENUES WHERE PRICE = {{price}}"
                                         :template-tags {"price" {:id           "price"
                                                                  :name         "price"
                                                                  :display-name "Price"
                                                                  :type         :number}}})}]
        (let [url  (embed-test/card-query-url card "" {:params {:price 4}})
              rows (fn [paging]
                     (map (partial mapv long)
                          (mt/rows (mt/client :get 202 url :aibi_paging (json/encode paging)))))]
          (is (= [[6]] (rows {:count true})))
          (is (= [[6 6 24 4 4]] (rows {:totals [{:name "PRICE"}]})))
          (let [page (rows {:page 1, :items 100, :sort [{:name "ID", :dir "desc"}]})]
            (is (= 6 (count page)))
            (is (= #{4} (set (map second page))))))))))

(deftest ^:parallel split-json-query-param-test
  (testing "embed endpoints take paging from one JSON query param"
    (is (= [{:state "CA"} {:skip-results-metadata? true
                           :aibi-paging            {:page 2
                                                    :items 50
                                                    :sort  [{:name "TOTAL", :dir :desc} {:name "ID", :dir :asc}]}}]
           (qp.card/split-aibi-paging-query-params
            {:state       "CA"
             :aibi_paging (json/encode {:page 2
                                        :items 50
                                        :sort  [{:name "TOTAL", :dir "desc"} {:name "ID"}]})})))
    (is (=? [{} {:aibi-paging {:totals [{:name "TOTAL"}]}}]
            (qp.card/split-aibi-paging-query-params {:aibi_paging (json/encode {:totals [{:name "TOTAL"}]})})))
    (doseq [invalid ["nope" "[]" "{\"items\": 5000}" "{\"page\": 0}" "{\"sort\": [{\"dir\": \"asc\"}]}"
                     "{\"sort\": [{\"name\": \"ID\", \"dir\": \"down\"}]}"]]
      (is (thrown-with-msg? clojure.lang.ExceptionInfo #"Invalid paging"
                            (qp.card/split-aibi-paging-query-params {:aibi_paging invalid}))))))

(deftest ^:parallel split-query-params-test
  (testing "embed endpoints take paging from reserved query params"
    (is (= [{:state "CA"} {:skip-results-metadata? true, :aibi-paging {:page 2, :items 50}}]
           (qp.card/split-aibi-paging-query-params {:state "CA", :aibi_page "2", :aibi_items "50"})))
    (is (= [{} {:skip-results-metadata? true, :aibi-paging {:count? true}}]
           (qp.card/split-aibi-paging-query-params {:aibi_count "true"})))
    (is (= [{:state "CA"} nil]
           (qp.card/split-aibi-paging-query-params {:state "CA"})))
    (is (thrown-with-msg? clojure.lang.ExceptionInfo #"Invalid paging"
                          (qp.card/split-aibi-paging-query-params {:aibi_items "5000"})))))
