(ns ^:mb/driver-tests metabase.query-processor.aibi-pivot-paging-test
  "AIBI fork: a pivot table paged by its outermost row group. See the AIBI section of [[metabase.query-processor.pivot]].

  The driver tests run on every driver the pivot tests run on, SQL Server included (`DRIVERS=sqlserver`)."
  {:clj-kondo/config '{:linters {:deprecated-var {:exclude {metabase.test.data/mbql-query {:namespaces [metabase.query-processor.aibi-pivot-paging-test]}}}}}}
  (:require
   [clojure.test :refer :all]
   [metabase.query-processor.pivot :as qp.pivot]
   [metabase.query-processor.pivot.test-util :as qp.pivot.test-util]
   [metabase.test :as mt]))

(set! *warn-on-reflection* true)

(defn- run [query paging]
  (qp.pivot/run-pivot-query (cond-> query
                              paging (assoc-in [:middleware :aibi-paging] paging))))

(defn- excludes? [grouping index]
  ;; the pivot-grouping bitmask has a bit set for each breakout a row is a total over
  (bit-test (long grouping) index))

(defn- expected-page
  "The rows of the unpaged pivot table that page `page-keys` of breakout `b0` should hold: those of the page's groups,
  and every grand total."
  [full-rows b0 key-column grouping-column page-keys]
  (let [page-keys (set page-keys)]
    (filter (fn [row]
              (or (excludes? (nth row grouping-column) b0)
                  (contains? page-keys (nth row key-column))))
            full-rows)))

(defn- sorted-rows [rows]
  (sort-by pr-str rows))

(deftest page-by-outermost-group-test
  (mt/test-drivers (qp.pivot.test-util/applicable-drivers)
    (mt/dataset test-data
      ;; rows [source state], columns [category]: pages are made of sources
      (let [query     (qp.pivot.test-util/pivot-query)
            full      (mt/rows (run query nil))
            sources   (sort (distinct (keep second full)))
            ;; [state source category pivot-grouping count sum]
            check     (fn [page items]
                        (let [result    (run query {:page page, :items items})
                              page-keys (take items (drop (* (dec page) items) sources))]
                          (testing (format "page %d of %d sources" page items)
                            (is (= (sorted-rows (expected-page full 1 1 3 page-keys))
                                   (sorted-rows (mt/rows result))))
                            (is (= {:page    page
                                    :items   items
                                    :groups  (count page-keys)
                                    :hasMore (= (count page-keys) items)}
                                   (get-in result [:data :aibi_pivot_page]))))))]
        (is (= 5 (count sources)))
        (check 1 2)
        (check 2 2)
        (check 3 2)
        (testing "past the last page, only the grand totals"
          (check 4 2))
        (testing "the grand totals are those of the whole result on every page"
          (let [totals (fn [rows] (sorted-rows (filter #(excludes? (nth % 3) 1) rows)))]
            (is (= (totals full)
                   (totals (mt/rows (run query {:page 1, :items 2})))
                   (totals (mt/rows (run query {:page 3, :items 2})))))))))))

(deftest count-groups-test
  (mt/test-drivers (qp.pivot.test-util/applicable-drivers)
    (mt/dataset test-data
      (is (= [[5]]
             (mt/formatted-rows [int] (run (qp.pivot.test-util/pivot-query) {:count? true})))))))

(deftest descending-order-test
  (testing "the page follows the table's own order of the outermost group"
    (mt/test-drivers (qp.pivot.test-util/applicable-drivers)
      (mt/dataset test-data
        (let [query (assoc (qp.pivot.test-util/pivot-query false)
                           :viz-settings
                           {:pivot_table.column_split {:rows ["STATE" "SOURCE"], :columns ["CATEGORY"]}
                            :column_settings          {"[\"name\",\"STATE\"]" {:pivot_table.column_sort_order "descending"}}})
              full  (mt/rows (run query nil))
              keys  (take 3 (reverse (sort (distinct (keep first full)))))]
          (is (= (sorted-rows (expected-page full 0 0 3 keys))
                 (sorted-rows (mt/rows (run query {:page 1, :items 3}))))))))))

(deftest temporal-group-test
  (testing "a month-bucketed date as the outermost group"
    (mt/test-drivers (qp.pivot.test-util/applicable-drivers)
      (mt/dataset test-data
        (let [query (merge (mt/mbql-query orders
                             {:aggregation [[:count] [:sum $total]]
                              :breakout    [!month.created_at $product_id->products.category]
                              :filter      [:between $created_at "2023-01-01" "2023-12-31"]})
                           {:pivot-rows [0]
                            :pivot-cols [1]})
              full  (mt/rows (run query nil))
              keys  (sort (distinct (keep first full)))]
          (is (= 12 (count keys)))
          (doseq [page [1 2 3]]
            (testing (str "page " page)
              (is (= (sorted-rows (expected-page full 0 0 2 (take 5 (drop (* 5 (dec page)) keys))))
                     (sorted-rows (mt/rows (run query {:page page, :items 5}))))))))))))

(deftest null-group-test
  (testing "rows without a value of the outermost group are a group of their own, last"
    (mt/test-drivers (qp.pivot.test-util/applicable-drivers)
      (mt/dataset test-data
        (let [query (merge (mt/mbql-query orders
                             {:expressions {"discounted" [:case [[[:> $discount 0] "yes"]]]}
                              :aggregation [[:count]]
                              :breakout    [[:expression "discounted"] $product_id->products.category]})
                           {:pivot-rows [0]
                            :pivot-cols [1]})
              full  (mt/rows (run query nil))]
          (is (= (sorted-rows (expected-page full 0 0 2 ["yes"]))
                 (sorted-rows (mt/rows (run query {:page 1, :items 1})))))
          (is (= (sorted-rows (expected-page full 0 0 2 [nil]))
                 (sorted-rows (mt/rows (run query {:page 2, :items 1}))))))))))

(defn- error-type
  "The `:type` of `e` or of the first of its causes that has one."
  [^Throwable e]
  (some (comp :type ex-data) (take-while some? (iterate #(.getCause ^Throwable %) e))))

(deftest unsupported-test
  (mt/dataset test-data
    (testing "a pivot table without rows can't be paged"
      (is (= :aibi-paging-unsupported
             (try
               (run (assoc (qp.pivot.test-util/pivot-query) :pivot-rows [] :pivot-cols [0 1 2]) {:page 1, :items 2})
               ::no-error
               (catch Throwable e
                 (error-type e))))))))

(deftest card-query-endpoint-test
  (testing "POST /api/card/:id/query pages a pivot card by its outermost row group"
    (mt/dataset test-data
      (mt/with-temp [:model/Card {card-id :id} (assoc (qp.pivot.test-util/pivot-card) :display :pivot)]
        (let [rows (fn [body]
                     (mt/rows (mt/user-http-request :crowberto :post 202 (format "card/%d/query" card-id) body)))
              full (rows {})]
          (is (= [[5]] (map (partial mapv long) (rows {:aibi_paging {:count true}}))))
          ;; [state source category pivot-grouping count sum]; rows are [source state]
          (is (= (sorted-rows (expected-page full 1 1 3 ["Affiliate" "Facebook"]))
                 (sorted-rows (rows {:aibi_paging {:page 1, :items 2}})))))))))

(deftest dashboard-filter-test
  (testing "a dashboard filter on a pivot dashcard applies to the page and to the count"
    (mt/dataset test-data
      (let [target [:dimension (mt/$ids orders $product_id->products.category)]]
        (mt/with-temp [:model/Dashboard {dashboard-id :id} {:parameters [{:id   "cat"
                                                                          :slug "category"
                                                                          :name "Category"
                                                                          :type "category"}]}
                       :model/Card {card-id :id} (assoc (qp.pivot.test-util/pivot-card) :display :pivot)
                       :model/DashboardCard {dashcard-id :id} {:dashboard_id       dashboard-id
                                                               :card_id            card-id
                                                               :parameter_mappings [{:parameter_id "cat"
                                                                                     :card_id      card-id
                                                                                     :target       target}]}]
          (let [rows (fn [paging]
                       (mt/rows (mt/user-http-request
                                 :crowberto :post 202
                                 (format "dashboard/%d/dashcard/%d/card/%d/query" dashboard-id dashcard-id card-id)
                                 {:parameters  [{:id "cat", :type "category", :value ["Gizmo"], :target target}]
                                  :aibi_paging paging})))
                page (rows {:page 1, :items 5})]
            (is (= [[5]] (map (partial mapv long) (rows {:count true}))))
            (is (seq page))
            ;; [state source category pivot-grouping count sum]
            (is (= #{"Gizmo" nil} (set (map #(nth % 2) page))))))))))
