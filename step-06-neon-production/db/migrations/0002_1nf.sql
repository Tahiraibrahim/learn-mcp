-- Migration 0002: First Normal Form (1NF).
--
-- Rule (1NF):
--   Every cell must hold a single atomic value, with no repeating groups or
--   delimited lists inside a column, and every row must have a primary key.
--
-- Columns in staging.flat_sales that broke 1NF:
--   product_codes, product_names, category_names, quantities, unit_prices
--   (orders ord_2025_003, ord_2025_009, ord_2025_016, and ord_2025_023 packed
--    multiple products into semicolon-delimited text cells).
--
-- Transformation:
--   Split those delimited lists with Postgres `unnest(string_to_array(...))`
--   so each row holds exactly one product, one typed integer quantity, and one
--   typed decimal unit_price, identified by PRIMARY KEY (org_id, order_id, line_number).

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

INSERT INTO staging.sales_1nf (
  org_id,
  order_id,
  line_number,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_id,
  product_name,
  category_name,
  quantity,
  unit_price
)
SELECT
  f.org_id,
  f.order_id,
  ROW_NUMBER() OVER (
    PARTITION BY f.org_id, f.order_id
    ORDER BY f.row_id, u.elem_pos
  )::INTEGER AS line_number,
  f.order_date,
  f.order_status,
  f.customer_id,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(u.raw_product_code) AS product_id,
  btrim(u.raw_product_name) AS product_name,
  btrim(u.raw_category_name) AS category_name,
  btrim(u.raw_quantity)::INTEGER AS quantity,
  btrim(u.raw_unit_price)::NUMERIC(10, 2) AS unit_price
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_codes, ';'),
  string_to_array(f.product_names, ';'),
  string_to_array(f.category_names, ';'),
  string_to_array(f.quantities, ';'),
  string_to_array(f.unit_prices, ';')
) WITH ORDINALITY AS u(
  raw_product_code,
  raw_product_name,
  raw_category_name,
  raw_quantity,
  raw_unit_price,
  elem_pos
)
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
