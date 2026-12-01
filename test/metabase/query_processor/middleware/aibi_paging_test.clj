(ns metabase.query-processor.middleware.aibi-paging-test
  "AIBI fork: server-side paging for custom visualizations."
  (:require
   [clojure.test :refer :all]
   [metabase.lib.core :as lib]
   [metabase.lib.test-metadata :as meta]
   [metabase.query-processor.card :as qp.card]
   [metabase.query-processor.middleware.aibi-paging :as aibi-paging]
   [metabase.query-processor.test :as qp]
   [metabase.test :as mt]))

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
  (mt/test-drivers (mt/normal-drivers-with-feature :nested-queries)
    (testing "a native question is paged through a subselect"
      (let [query (mt/native-query {:query (str "SELECT " (mt/format-name "id") " FROM " (mt/format-name "venues")
                                                " ORDER BY " (mt/format-name "id"))})]
        (is (= [11 12 13 14 15]
               (map (comp long first) (run query {:page 3, :items 5}))))))))

(deftest count-rows-test
  (testing "the count covers the whole result, not Metabase's row limit"
    (is (= [[100]] (mt/formatted-rows [int] (qp/process-query (assoc (mt/mbql-query venues)
                                                                       :middleware {:aibi-paging {:count? true}})))))))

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

(deftest ^:parallel split-query-params-test
  (testing "embed endpoints take paging from reserved query params"
    (is (= [{:state "CA"} {:aibi-paging {:page 2, :items 50}}]
           (qp.card/split-aibi-paging-query-params {:state "CA", :aibi_page "2", :aibi_items "50"})))
    (is (= [{} {:aibi-paging {:count? true}}]
           (qp.card/split-aibi-paging-query-params {:aibi_count "true"})))
    (is (= [{:state "CA"} nil]
           (qp.card/split-aibi-paging-query-params {:state "CA"})))
    (is (thrown-with-msg? clojure.lang.ExceptionInfo #"Invalid paging"
                          (qp.card/split-aibi-paging-query-params {:aibi_items "5000"})))))
