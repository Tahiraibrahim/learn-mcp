-- Migration 0004: Third Normal Form (3NF) — Production Tenant-Scoped Sales Schema.
--
-- Rule (3NF):
--   Must be in 2NF, and no non-key column may depend on another non-key column
--   (no transitive dependencies). Every fact belongs in one place: the table
--   whose key it describes.
--
-- Columns in 2NF that broke 3NF:
--   1. In staging.orders_2nf: customer_name, customer_email, and customer_city
--      depend on customer_id, not directly on order_id. That transitive
--      dependency let Karachi Foods Mart carry 'Hyderabad' on 2 orders and
--      'Karachi' on 4 orders.
--   2. In staging.products_2nf: category details depend on the category, not
--      on each individual product row.
--
-- Deliberate Copy on Purpose:
--   public.order_items keeps `unit_price` even though public.products stores
--   `catalog_price`. That breaks 3NF intentionally: historical invoices must
--   preserve the exact price charged at the time of sale when catalog prices
--   later rise (as happened for Assam Black Tea, Basmati Rice, and Kraft Boxes).
--
-- Multi-Tenant Key Rule (book lesson 19.7):
--   Every table carries `org_id` in its PRIMARY KEY and in every FOREIGN KEY
--   so PostgreSQL itself makes it impossible for one company's order or line
--   item to reference another company's customer, category, or product.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  customer_id TEXT NOT NULL CHECK (btrim(customer_id) <> ''),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  email TEXT NOT NULL CHECK (position('@' IN email) > 1),
  city TEXT NOT NULL CHECK (btrim(city) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  category_id TEXT NOT NULL CHECK (btrim(category_id) <> ''),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  description TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  product_id TEXT NOT NULL CHECK (btrim(product_id) <> ''),
  category_id TEXT NOT NULL CHECK (btrim(category_id) <> ''),
  sku TEXT NOT NULL CHECK (btrim(sku) <> ''),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  order_id TEXT NOT NULL CHECK (btrim(order_id) <> ''),
  customer_id TEXT NOT NULL CHECK (btrim(customer_id) <> ''),
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('completed', 'shipped', 'processing', 'cancelled')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL CHECK (btrim(org_id) <> ''),
  order_id TEXT NOT NULL CHECK (btrim(order_id) <> ''),
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL CHECK (btrim(product_id) <> ''),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

COMMENT ON COLUMN public.order_items.unit_price IS
  'Deliberate copy on purpose (intentional 3NF exception): captures the historical sale price at order time so catalog price changes in public.products never rewrite past revenue.';

-- Tenant-scoped lookup indexes for business queries.
CREATE INDEX IF NOT EXISTS idx_products_org_category
  ON public.products (org_id, category_id);

CREATE INDEX IF NOT EXISTS idx_orders_org_date
  ON public.orders (org_id, order_date DESC);

CREATE INDEX IF NOT EXISTS idx_orders_org_customer
  ON public.orders (org_id, customer_id);

CREATE INDEX IF NOT EXISTS idx_order_items_org_product
  ON public.order_items (org_id, product_id);

-- 1. Load canonical customers (latest order wins when resolving historical city conflicts).
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  lower(btrim(customer_email)),
  customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_id, order_date DESC, order_id DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- 2. Load unique categories with deterministic slug IDs.
INSERT INTO public.categories (org_id, category_id, name, description)
SELECT DISTINCT
  org_id,
  'cat_' || trim(BOTH '_' FROM lower(regexp_replace(btrim(category_name), '[^a-zA-Z0-9]+', '_', 'g'))) AS category_id,
  category_name AS name,
  CASE category_name
    WHEN 'Beverages' THEN 'Bulk tea, bottled water, and coffee concentrates for retail resale'
    WHEN 'Pantry Staples' THEN 'Core dry goods including rice, cooking oil, and lentils'
    WHEN 'Packaging & Supplies' THEN 'Warehouse shipping cartons and thermal barcode labels'
    WHEN 'Cleaning & Hygiene' THEN 'Food-safe sanitizers and protective gloves'
    ELSE 'General Stockroom product category'
  END AS description
FROM staging.products_2nf
ON CONFLICT (org_id, category_id) DO NOTHING;

-- 3. Load products linked to their canonical (org_id, category_id).
INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
SELECT
  p.org_id,
  p.product_id,
  'cat_' || trim(BOTH '_' FROM lower(regexp_replace(btrim(p.category_name), '[^a-zA-Z0-9]+', '_', 'g'))) AS category_id,
  upper(replace(p.product_id, 'prod_', 'SKU-')) AS sku,
  p.product_name,
  p.catalog_price
FROM staging.products_2nf AS p
ON CONFLICT (org_id, product_id) DO NOTHING;

-- 4. Load orders referencing (org_id, customer_id).
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  o.org_id,
  o.order_id,
  o.customer_id,
  o.order_date,
  o.order_status
FROM staging.orders_2nf AS o
ON CONFLICT (org_id, order_id) DO NOTHING;

-- 5. Load order items referencing (org_id, order_id) and (org_id, product_id),
--    preserving each line's historical unit_price.
INSERT INTO public.order_items (
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price
)
SELECT
  i.org_id,
  i.order_id,
  i.line_number,
  i.product_id,
  i.quantity,
  i.unit_price
FROM staging.order_items_2nf AS i
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
