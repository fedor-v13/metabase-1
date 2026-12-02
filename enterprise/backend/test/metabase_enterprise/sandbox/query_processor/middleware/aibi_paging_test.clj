(ns metabase-enterprise.sandbox.query-processor.middleware.aibi-paging-test
  "AIBI fork: server-side paging must never reach past a user's sandbox. `apply-sandboxing` runs after the paging
  middleware and replaces the source tables underneath the stages it adds."
  (:require
   [clojure.test :refer :all]
   [metabase-enterprise.test :as met]
   [metabase.query-processor.test :as qp]
   [metabase.test :as mt]))

(defn- run [query paging]
  (map (partial mapv long)
       (mt/rows (qp/process-query (assoc query :middleware {:aibi-paging paging})))))

(defn- check-sandboxed-venues
  "`query` returns the ID and PRICE of venues; the user may only see those with price 4."
  [query]
  (testing "count"
    (is (= [[6]] (run query {:count? true}))))
  (testing "totals"
    (is (= [[6 6 24 4 4]] (run query {:totals [{:name "PRICE"}]}))))
  (testing "pages"
    (let [unsorted (run query {:page 1, :items 100})
          sorted   (run query {:page 1, :items 100, :sort [{:name "ID", :dir :desc}]})]
      (is (= 6 (count unsorted) (count sorted)))
      (is (= #{4} (set (map second unsorted)) (set (map second sorted))))
      (is (= (reverse (sort (map first sorted)))
             (map first sorted)))
      (is (= (take 2 (drop 2 sorted))
             (run query {:page 2, :items 2, :sort [{:name "ID", :dir :desc}]})))
      (testing "past the end is empty"
        (is (= [] (run query {:page 2, :items 100})))))))

(deftest mbql-sandbox-test
  (met/with-gtaps! {:gtaps      {:venues {:query      (mt/mbql-query venues)
                                          :remappings {:price ["variable" [:field (mt/id :venues :price) nil]]}}}
                    :attributes {"price" "4"}}
    (testing "a question"
      (check-sandboxed-venues (mt/mbql-query venues {:fields [$id $price]})))
    (testing "a question with its own limit, which gets a stage appended"
      (check-sandboxed-venues (mt/mbql-query venues {:fields [$id $price], :order-by [[:asc $id]], :limit 50})))
    (testing "a nested question"
      (check-sandboxed-venues (mt/mbql-query venues {:source-query {:source-table $$venues
                                                                    :fields       [$id $price]}})))))

(deftest native-sandbox-test
  (met/with-gtaps! {:gtaps {:venues {:query (mt/native-query {:query "SELECT * FROM VENUES WHERE PRICE = 4"})}}}
    (check-sandboxed-venues (mt/mbql-query venues {:fields [$id $price]}))))

(deftest saved-question-sandbox-test
  (testing "through the card API"
    (met/with-gtaps! {:gtaps {:venues {:query (mt/mbql-query venues {:filter [:= $price 4]})}}}
      (mt/with-temp [:model/Card {card-id :id} {:dataset_query (mt/mbql-query venues {:fields [$id $price]})}]
        (let [rows (fn [paging]
                     (->> (mt/user-http-request :rasta :post 202 (format "card/%d/query" card-id)
                                                {:aibi_paging paging})
                          mt/rows
                          (map (partial mapv long))))]
          (is (= [[6]] (rows {:count true})))
          (is (= [[6 6 24 4 4]] (rows {:totals [{:name "PRICE"}]})))
          (is (= #{4} (set (map second (rows {:page 1, :items 100, :sort [{:name "ID", :dir "desc"}]}))))))))))

(deftest hidden-column-test
  (testing "a column the sandbox leaves out can't be added up"
    (met/with-gtaps! {:gtaps {:venues {:query (mt/mbql-query venues {:fields [$id $name]})}}}
      (let [figures (try
                      (flatten (run (mt/mbql-query venues {:fields [$id $price]}) {:totals [{:name "PRICE"}]}))
                      ;; a query for a column that isn't there fails
                      (catch Throwable _
                        nil))]
        (is (not-any? #{203} figures))))))
