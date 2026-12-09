-- Migration 0001: Load a year of messy Stockroom sales history into staging.flat_sales.
--
-- Why this table exists:
-- Stockroom's customers send historical sales as a flat spreadsheet (one row per
-- order line, repeating customer details and product details on every row).
-- We intentionally preserve realistic spreadsheet defects here so later
-- migrations (0002 -> 0004) and the `compare_designs` tool can demonstrate:
--   1. 1NF violations: 4 rows pack multiple products into semicolon-delimited cells.
--   2. Update anomaly: Karachi Foods Mart appears with 'Hyderabad' on 2 older rows
--      and 'Karachi' on 4 newer rows; Crescent Grocers appears with 'Lahore Cantt'
--      on 1 older row and 'Lahore' on 3 newer rows.
--   3. Insert anomaly: you cannot add a new customer, category, or product without
--      fabricating a fake order because order_id/order_date/quantities are NOT NULL.
--   4. Delete anomaly: 'Food-Safe Nitrile Gloves (10x100)' (prod_gloves_box) appears
--      only on order ord_2025_029; deleting that order erases the product completely.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_codes TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_names TEXT NOT NULL,
  quantities TEXT NOT NULL,
  unit_prices TEXT NOT NULL,
  reported_line_total NUMERIC(12, 2) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_flat_sales_org_id
  ON staging.flat_sales (org_id);

-- Seed 12 months of 2025 Stockroom B2B distributor sales for the demo company
-- ('org_demo_stockroom'). Wrapped with a WHERE NOT EXISTS guard so this
-- migration is idempotent even if re-executed outside db/migrate.ts.
-- All line totals match SUM(quantity * unit_price).
INSERT INTO staging.flat_sales (
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_codes,
  product_names,
  category_names,
  quantities,
  unit_prices,
  reported_line_total
)
SELECT
  v.org_id,
  v.order_id,
  v.order_date::DATE,
  v.order_status,
  v.customer_id,
  v.customer_name,
  v.customer_email,
  v.customer_city,
  v.product_codes,
  v.product_names,
  v.category_names,
  v.quantities,
  v.unit_prices,
  v.reported_line_total::NUMERIC(12, 2)
FROM (VALUES
  -- January 2025
  ('org_demo_stockroom', 'ord_2025_001', '2025-01-08', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Hyderabad', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '6', '76.00', 456.00),
  ('org_demo_stockroom', 'ord_2025_001', '2025-01-08', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Hyderabad', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '10', '42.00', 420.00),
  ('org_demo_stockroom', 'ord_2025_002', '2025-01-19', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_cooking_oil', 'Canola Cooking Oil Carton (12x1L)', 'Pantry Staples', '15', '36.00', 540.00),
  ('org_demo_stockroom', 'ord_2025_002', '2025-01-19', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_kraft_boxes', 'Corrugated Shipping Boxes (50-pack)', 'Packaging & Supplies', '5', '49.00', 245.00),

  -- February 2025 (ord_2025_003 has a multi-product cell violating 1NF)
  ('org_demo_stockroom', 'ord_2025_003', '2025-02-05', 'completed', 'cust_003', 'Capital QuickMart', 'supply@capitalquickmart.pk', 'Islamabad', 'prod_chai_bulk; prod_kraft_boxes', 'Assam Black Tea Case (24x250g); Corrugated Shipping Boxes (50-pack)', 'Beverages; Packaging & Supplies', '4; 2', '76.00; 49.00', 402.00),
  ('org_demo_stockroom', 'ord_2025_004', '2025-02-18', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore Cantt', 'prod_mineral_water', 'Spring Water Pallet (48x1.5L)', 'Beverages', '12', '32.00', 384.00),
  ('org_demo_stockroom', 'ord_2025_004', '2025-02-18', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore Cantt', 'prod_lentils_10kg', 'Red Lentils Bulk Bag (10kg)', 'Pantry Staples', '8', '22.50', 180.00),

  -- March 2025
  ('org_demo_stockroom', 'ord_2025_005', '2025-03-04', 'completed', 'cust_005', 'Faisalabad Agro Traders', 'desk@faisalabadagro.pk', 'Faisalabad', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '20', '42.00', 840.00),
  ('org_demo_stockroom', 'ord_2025_006', '2025-03-16', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Hyderabad', 'prod_cold_brew', 'Cold Brew Concentrate (12x1L)', 'Beverages', '5', '68.00', 340.00),
  ('org_demo_stockroom', 'ord_2025_006', '2025-03-16', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Hyderabad', 'prod_thermal_labels', 'Thermal Barcode Labels (10 Rolls)', 'Packaging & Supplies', '6', '28.00', 168.00),
  ('org_demo_stockroom', 'ord_2025_007', '2025-03-27', 'cancelled', 'cust_006', 'Multan Bazaar Supply', 'orders@multanbazaar.pk', 'Multan', 'prod_sanitizer_gal', 'Surface Sanitizer Refill (4x5L)', 'Cleaning & Hygiene', '10', '44.00', 440.00),

  -- April 2025 (ord_2025_009 has a multi-product cell violating 1NF)
  ('org_demo_stockroom', 'ord_2025_008', '2025-04-06', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '10', '76.00', 760.00),
  ('org_demo_stockroom', 'ord_2025_008', '2025-04-06', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_sanitizer_gal', 'Surface Sanitizer Refill (4x5L)', 'Cleaning & Hygiene', '4', '44.00', 176.00),
  ('org_demo_stockroom', 'ord_2025_009', '2025-04-21', 'completed', 'cust_007', 'Peshawar Cash & Carry', 'stock@peshawarcash.pk', 'Peshawar', 'prod_basmati_25kg; prod_cooking_oil', 'Aged Basmati Rice Sack (25kg); Canola Cooking Oil Carton (12x1L)', 'Pantry Staples; Pantry Staples', '8; 6', '42.00; 36.00', 552.00),

  -- May 2025 (kraft boxes catalog price increases from 49.00 -> 54.00)
  ('org_demo_stockroom', 'ord_2025_010', '2025-05-03', 'completed', 'cust_003', 'Capital QuickMart', 'supply@capitalquickmart.pk', 'Islamabad', 'prod_kraft_boxes', 'Corrugated Shipping Boxes (50-pack)', 'Packaging & Supplies', '9', '54.00', 486.00),
  ('org_demo_stockroom', 'ord_2025_010', '2025-05-03', 'completed', 'cust_003', 'Capital QuickMart', 'supply@capitalquickmart.pk', 'Islamabad', 'prod_thermal_labels', 'Thermal Barcode Labels (10 Rolls)', 'Packaging & Supplies', '10', '28.00', 280.00),
  ('org_demo_stockroom', 'ord_2025_011', '2025-05-19', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '12', '76.00', 912.00),
  ('org_demo_stockroom', 'ord_2025_011', '2025-05-19', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_mineral_water', 'Spring Water Pallet (48x1.5L)', 'Beverages', '10', '32.00', 320.00),

  -- June 2025 (basmati rice catalog price increases from 42.00 -> 48.00)
  ('org_demo_stockroom', 'ord_2025_012', '2025-06-07', 'completed', 'cust_006', 'Multan Bazaar Supply', 'orders@multanbazaar.pk', 'Multan', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '14', '48.00', 672.00),
  ('org_demo_stockroom', 'ord_2025_013', '2025-06-18', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore', 'prod_cold_brew', 'Cold Brew Concentrate (12x1L)', 'Beverages', '7', '68.00', 476.00),
  ('org_demo_stockroom', 'ord_2025_013', '2025-06-18', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore', 'prod_lentils_10kg', 'Red Lentils Bulk Bag (10kg)', 'Pantry Staples', '12', '22.50', 270.00),
  ('org_demo_stockroom', 'ord_2025_014', '2025-06-28', 'completed', 'cust_008', 'Quetta Valley Retailers', 'buy@quettavalley.pk', 'Quetta', 'prod_cooking_oil', 'Canola Cooking Oil Carton (12x1L)', 'Pantry Staples', '10', '36.00', 360.00),

  -- July 2025 (chai bulk catalog price increases from 76.00 -> 84.00; ord_2025_016 violates 1NF)
  ('org_demo_stockroom', 'ord_2025_015', '2025-07-09', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '8', '84.00', 672.00),
  ('org_demo_stockroom', 'ord_2025_015', '2025-07-09', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '12', '48.00', 576.00),
  ('org_demo_stockroom', 'ord_2025_016', '2025-07-22', 'completed', 'cust_005', 'Faisalabad Agro Traders', 'desk@faisalabadagro.pk', 'Faisalabad', 'prod_mineral_water; prod_sanitizer_gal', 'Spring Water Pallet (48x1.5L); Surface Sanitizer Refill (4x5L)', 'Beverages; Cleaning & Hygiene', '15; 5', '32.00; 44.00', 700.00),

  -- August 2025
  ('org_demo_stockroom', 'ord_2025_017', '2025-08-04', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '9', '84.00', 756.00),
  ('org_demo_stockroom', 'ord_2025_017', '2025-08-04', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_kraft_boxes', 'Corrugated Shipping Boxes (50-pack)', 'Packaging & Supplies', '8', '54.00', 432.00),
  ('org_demo_stockroom', 'ord_2025_018', '2025-08-19', 'completed', 'cust_003', 'Capital QuickMart', 'supply@capitalquickmart.pk', 'Islamabad', 'prod_cold_brew', 'Cold Brew Concentrate (12x1L)', 'Beverages', '10', '68.00', 680.00),
  ('org_demo_stockroom', 'ord_2025_019', '2025-08-29', 'cancelled', 'cust_007', 'Peshawar Cash & Carry', 'stock@peshawarcash.pk', 'Peshawar', 'prod_thermal_labels', 'Thermal Barcode Labels (10 Rolls)', 'Packaging & Supplies', '12', '28.00', 336.00),

  -- September 2025
  ('org_demo_stockroom', 'ord_2025_020', '2025-09-06', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '18', '48.00', 864.00),
  ('org_demo_stockroom', 'ord_2025_021', '2025-09-17', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore', 'prod_cooking_oil', 'Canola Cooking Oil Carton (12x1L)', 'Pantry Staples', '14', '36.00', 504.00),
  ('org_demo_stockroom', 'ord_2025_021', '2025-09-17', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore', 'prod_sanitizer_gal', 'Surface Sanitizer Refill (4x5L)', 'Cleaning & Hygiene', '6', '44.00', 264.00),

  -- October 2025 (ord_2025_023 violates 1NF with 3 products in one cell)
  ('org_demo_stockroom', 'ord_2025_022', '2025-10-05', 'completed', 'cust_006', 'Multan Bazaar Supply', 'orders@multanbazaar.pk', 'Multan', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '7', '84.00', 588.00),
  ('org_demo_stockroom', 'ord_2025_023', '2025-10-14', 'completed', 'cust_003', 'Capital QuickMart', 'supply@capitalquickmart.pk', 'Islamabad', 'prod_lentils_10kg; prod_thermal_labels; prod_sanitizer_gal', 'Red Lentils Bulk Bag (10kg); Thermal Barcode Labels (10 Rolls); Surface Sanitizer Refill (4x5L)', 'Pantry Staples; Packaging & Supplies; Cleaning & Hygiene', '10; 5; 3', '22.50; 28.00; 44.00', 497.00),
  ('org_demo_stockroom', 'ord_2025_024', '2025-10-26', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '16', '48.00', 768.00),

  -- November 2025
  ('org_demo_stockroom', 'ord_2025_025', '2025-11-04', 'completed', 'cust_005', 'Faisalabad Agro Traders', 'desk@faisalabadagro.pk', 'Faisalabad', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '11', '84.00', 924.00),
  ('org_demo_stockroom', 'ord_2025_026', '2025-11-15', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_cold_brew', 'Cold Brew Concentrate (12x1L)', 'Beverages', '9', '68.00', 612.00),
  ('org_demo_stockroom', 'ord_2025_026', '2025-11-15', 'completed', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_kraft_boxes', 'Corrugated Shipping Boxes (50-pack)', 'Packaging & Supplies', '10', '54.00', 540.00),
  ('org_demo_stockroom', 'ord_2025_027', '2025-11-24', 'shipped', 'cust_007', 'Peshawar Cash & Carry', 'stock@peshawarcash.pk', 'Peshawar', 'prod_mineral_water', 'Spring Water Pallet (48x1.5L)', 'Beverages', '20', '32.00', 640.00),

  -- December 2025 (ord_2025_029 is the sole order containing prod_gloves_box -> delete anomaly)
  ('org_demo_stockroom', 'ord_2025_028', '2025-12-03', 'completed', 'cust_004', 'Crescent Grocers', 'procurement@crescentgrocers.pk', 'Lahore', 'prod_chai_bulk', 'Assam Black Tea Case (24x250g)', 'Beverages', '10', '84.00', 840.00),
  ('org_demo_stockroom', 'ord_2025_029', '2025-12-10', 'shipped', 'cust_008', 'Quetta Valley Retailers', 'buy@quettavalley.pk', 'Quetta', 'prod_gloves_box', 'Food-Safe Nitrile Gloves (10x100)', 'Cleaning & Hygiene', '6', '62.00', 372.00),
  ('org_demo_stockroom', 'ord_2025_030', '2025-12-16', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_basmati_25kg', 'Aged Basmati Rice Sack (25kg)', 'Pantry Staples', '22', '48.00', 1056.00),
  ('org_demo_stockroom', 'ord_2025_030', '2025-12-16', 'completed', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi', 'prod_cooking_oil', 'Canola Cooking Oil Carton (12x1L)', 'Pantry Staples', '12', '36.00', 432.00),
  ('org_demo_stockroom', 'ord_2025_031', '2025-12-21', 'processing', 'cust_003', 'Capital QuickMart', 'supply@capitalquickmart.pk', 'Islamabad', 'prod_cold_brew', 'Cold Brew Concentrate (12x1L)', 'Beverages', '8', '68.00', 544.00),
  ('org_demo_stockroom', 'ord_2025_032', '2025-12-28', 'processing', 'cust_002', 'Lahore Wholesale Depot', 'buying@lahoredepot.pk', 'Lahore', 'prod_kraft_boxes', 'Corrugated Shipping Boxes (50-pack)', 'Packaging & Supplies', '12', '54.00', 648.00)
) AS v(
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_codes,
  product_names,
  category_names,
  quantities,
  unit_prices,
  reported_line_total
)
WHERE NOT EXISTS (
  SELECT 1 FROM staging.flat_sales WHERE org_id = 'org_demo_stockroom'
);
