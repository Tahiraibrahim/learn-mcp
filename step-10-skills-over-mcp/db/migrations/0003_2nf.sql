-- Migration 0003: Second Normal Form (2NF).
--
-- Rule (2NF):
--   Must be in 1NF, and in a table with a composite primary key, every non-key
--   column must depend on the WHOLE primary key, not on only part of it.
--
-- Columns in staging.sales_1nf that broke 2NF:
--   The composite key is (org_id, order_id, line_number), yet:
--   - order_date, order_status, customer_id, customer_name, customer_email,
--     customer_city depend only on (org_id, order_id) — not line_number.
--   - product_name, category_name, and catalog_price depend only on
--     (org_id, product_id) — not on the order line.
--
-- Transformation:
--   Split staging.sales_1nf into staging.orders_2nf, staging.products_2nf, and
--   staging.order_items_2nf. Keep unit_price on order_items_2nf as a deliberate
--   copy of the sale price at order time while products_2nf tracks the latest
--   catalog_price.

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES staging.products_2nf (org_id, product_id)
);

INSERT INTO staging.orders_2nf (
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_number ASC
ON CONFLICT (org_id, order_id) DO NOTHING;

-- Latest observed unit_price for each product becomes its current catalog_price.
INSERT INTO staging.products_2nf (
  org_id,
  product_id,
  product_name,
  category_name,
  catalog_price
)
SELECT DISTINCT ON (org_id, product_id)
  org_id,
  product_id,
  product_name,
  category_name,
  unit_price AS catalog_price
FROM staging.sales_1nf
ORDER BY org_id, product_id, order_date DESC, order_id DESC, line_number DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO staging.order_items_2nf (
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price
)
SELECT
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price
FROM staging.sales_1nf
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
