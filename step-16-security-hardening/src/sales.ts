import type { SqlExecutor, SqlParam } from "./db.ts";
import {
  DEACTIVATE_POLICY_PASSAGES_SQL,
  FIND_PRODUCTS_HYBRID_SQL,
  INSERT_POLICY_PASSAGE_SQL,
  SEARCH_SALES_POLICY_SQL,
  UPSERT_POLICY_DOCUMENT_SQL,
} from "./retrieval.ts";

export const NORMALIZED_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
] as const;

export type NormalizedTableName = (typeof NORMALIZED_TABLES)[number];

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "price_history_drift",
  "order_status_breakdown",
  "recent_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const COMPARE_SCENARIOS = [
  "customer_city_conflicts",
  "multi_product_cells",
  "price_drift_accuracy",
  "delete_and_insert_anomalies",
] as const;

export type CompareScenario = (typeof COMPARE_SCENARIOS)[number];

export const DEFAULT_QUERY_LIMIT = 10;
export const MAX_QUERY_LIMIT = 25;

export const ORDER_STATUSES = [
  "completed",
  "shipped",
  "processing",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CREATE_ORDER_STATUSES = [
  "processing",
  "completed",
  "shipped",
] as const;
export type CreateOrderStatus = (typeof CREATE_ORDER_STATUSES)[number];

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

export class SalesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SalesValidationError";
  }
}

export interface SchemaColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
}

export interface SchemaForeignKeyInfo {
  constraintName: string;
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
}

export interface SchemaTableDescription {
  name: NormalizedTableName;
  purpose: string;
  rowCount: number;
  primaryKey: string[];
  foreignKeys: SchemaForeignKeyInfo[];
  uniqueConstraints: string[][];
  columns: SchemaColumnInfo[];
}

export interface DescribeSchemaResult {
  companyId: string;
  companyName: string;
  normalForm: "3NF";
  tables: SchemaTableDescription[];
  designNotes: string[];
  note?: string;
}

export interface BusinessQuestionResult {
  companyId: string;
  companyName: string;
  question: BusinessQuestion;
  description: string;
  rowCount: number;
  rows: Record<string, string | number | boolean | null>[];
  note?: string;
}

export interface CompareDesignsResult {
  companyId: string;
  companyName: string;
  scenario: CompareScenario;
  anomalyType: string;
  explanation: string;
  flatDesign: {
    table: string;
    rowCount: number;
    rows: Record<string, string | number | boolean | null>[];
  };
  normalizedDesign: {
    tables: string[];
    rowCount: number;
    rows: Record<string, string | number | boolean | null>[];
  };
  takeaway: string;
  note?: string;
}

interface RawColumnRow extends Record<string, unknown> {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
}

interface RawConstraintRow extends Record<string, unknown> {
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  column_name: string;
  ordinal_position: number;
  referenced_table: string | null;
  referenced_column: string | null;
}

interface RawCountRow extends Record<string, unknown> {
  table_name: string;
  row_count: string | number;
}

const TABLE_PURPOSES: Record<NormalizedTableName, string> = {
  customers:
    "One row per B2B customer per company; stores canonical name, email, and city once (resolves 3NF update anomalies).",
  categories:
    "One row per product category per company; separates category names and descriptions from individual products.",
  products:
    "One row per product per company; holds SKU, name, current catalog_price, and a tenant-scoped FK to categories.",
  orders:
    "One row per sales order per company; stores order_date, status, and a tenant-scoped FK to customers.",
  order_items:
    "Atomic order lines (one product per row) with quantity and historical unit_price (deliberate copy on purpose).",
};

const SCHEMA_DESIGN_NOTES: readonly string[] = [
  "Every table includes org_id in its PRIMARY KEY and in every FOREIGN KEY so PostgreSQL prevents any cross-company reference.",
  "order_items.unit_price is a deliberate copy on purpose (intentional 3NF exception): it freezes the price charged at order time so catalog_price updates in products never alter historical revenue.",
  "staging.flat_sales preserves the messy imported spreadsheet so compare_designs can demonstrate 1NF, update, insert, and delete anomalies side by side.",
];

// Fixed SQL queries for schema introspection (parameterized strictly by org_id).
export const DESCRIBE_SCHEMA_COLUMNS_SQL = `
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
ORDER BY table_name ASC, ordinal_position ASC;
`.trim();

export const DESCRIBE_SCHEMA_CONSTRAINTS_SQL = `
SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  kcu.column_name,
  kcu.ordinal_position,
  ccu.table_name AS referenced_table,
  ccu.column_name AS referenced_column
FROM information_schema.table_constraints AS tc
INNER JOIN information_schema.key_column_usage AS kcu
  ON tc.constraint_catalog = kcu.constraint_catalog
  AND tc.constraint_schema = kcu.constraint_schema
  AND tc.table_name = kcu.table_name
  AND tc.constraint_name = kcu.constraint_name
LEFT JOIN information_schema.referential_constraints AS rc
  ON tc.constraint_catalog = rc.constraint_catalog
  AND tc.constraint_schema = rc.constraint_schema
  AND tc.constraint_name = rc.constraint_name
LEFT JOIN information_schema.key_column_usage AS ccu
  ON rc.unique_constraint_catalog = ccu.constraint_catalog
  AND rc.unique_constraint_schema = ccu.constraint_schema
  AND rc.unique_constraint_name = ccu.constraint_name
  AND kcu.position_in_unique_constraint = ccu.ordinal_position
WHERE tc.table_schema = 'public'
  AND tc.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
  AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
ORDER BY tc.table_name ASC, tc.constraint_name ASC, kcu.ordinal_position ASC;
`.trim();

export const DESCRIBE_SCHEMA_COUNTS_SQL = `
SELECT 'customers' AS table_name, COUNT(*)::INTEGER AS row_count FROM public.customers WHERE org_id = $1
UNION ALL
SELECT 'categories' AS table_name, COUNT(*)::INTEGER AS row_count FROM public.categories WHERE org_id = $1
UNION ALL
SELECT 'products' AS table_name, COUNT(*)::INTEGER AS row_count FROM public.products WHERE org_id = $1
UNION ALL
SELECT 'orders' AS table_name, COUNT(*)::INTEGER AS row_count FROM public.orders WHERE org_id = $1
UNION ALL
SELECT 'order_items' AS table_name, COUNT(*)::INTEGER AS row_count FROM public.order_items WHERE org_id = $1;
`.trim();

interface FixedQuestionDefinition {
  description: string;
  usesLimit: boolean;
  sql: string;
}

/**
 * Ten fixed, reviewed, parameterized SQL queries — one per named business
 * question. Every query filters strictly by `org_id = $1` (never from tool
 * arguments) and caps result size for model context budgets.
 */
export const BUSINESS_QUESTION_QUERIES: Record<
  BusinessQuestion,
  FixedQuestionDefinition
> = {
  monthly_revenue: {
    description:
      "Monthly revenue, non-cancelled order count, and units sold ordered by month.",
    usesLimit: false,
    sql: `
SELECT
  to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
  COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
  SUM(oi.quantity)::INTEGER AS units_sold,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue
FROM public.orders AS o
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
  AND o.status <> 'cancelled'
GROUP BY date_trunc('month', o.order_date)
ORDER BY month ASC;
`.trim(),
  },
  top_products: {
    description:
      "Top products ranked by total non-cancelled sales revenue and units sold.",
    usesLimit: true,
    sql: `
SELECT
  p.product_id,
  p.sku,
  p.name AS product_name,
  c.name AS category_name,
  p.catalog_price::DOUBLE PRECISION AS current_catalog_price,
  SUM(oi.quantity)::INTEGER AS units_sold,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue
FROM public.products AS p
INNER JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
INNER JOIN public.order_items AS oi
  ON oi.org_id = p.org_id AND oi.product_id = p.product_id
INNER JOIN public.orders AS o
  ON o.org_id = oi.org_id AND o.order_id = oi.order_id
WHERE p.org_id = $1
  AND o.status <> 'cancelled'
GROUP BY p.product_id, p.sku, p.name, c.name, p.catalog_price
ORDER BY revenue DESC, units_sold DESC, p.product_id ASC
LIMIT $2;
`.trim(),
  },
  best_customers: {
    description:
      "Top customers ranked by total non-cancelled spend, with canonical city and order count.",
    usesLimit: true,
    sql: `
SELECT
  cu.customer_id,
  cu.name AS customer_name,
  cu.city,
  COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
  SUM(oi.quantity)::INTEGER AS units_bought,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS total_spend
FROM public.customers AS cu
INNER JOIN public.orders AS o
  ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE cu.org_id = $1
  AND o.status <> 'cancelled'
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY total_spend DESC, order_count DESC, cu.customer_id ASC
LIMIT $2;
`.trim(),
  },
  revenue_by_category: {
    description:
      "Total non-cancelled revenue, order count, units sold, and revenue share by category.",
    usesLimit: false,
    sql: `
WITH category_totals AS (
  SELECT
    c.category_id,
    c.name AS category_name,
    COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
    SUM(oi.quantity)::INTEGER AS units_sold,
    SUM(oi.quantity * oi.unit_price) AS revenue
  FROM public.categories AS c
  INNER JOIN public.products AS p
    ON p.org_id = c.org_id AND p.category_id = c.category_id
  INNER JOIN public.order_items AS oi
    ON oi.org_id = p.org_id AND oi.product_id = p.product_id
  INNER JOIN public.orders AS o
    ON o.org_id = oi.org_id AND o.order_id = oi.order_id
  WHERE c.org_id = $1
    AND o.status <> 'cancelled'
  GROUP BY c.category_id, c.name
)
SELECT
  category_id,
  category_name,
  order_count,
  units_sold,
  ROUND(revenue, 2)::DOUBLE PRECISION AS revenue,
  ROUND((revenue * 100.0) / NULLIF(SUM(revenue) OVER (), 0), 1)::DOUBLE PRECISION AS revenue_share_pct
FROM category_totals
ORDER BY revenue DESC, category_name ASC;
`.trim(),
  },
  revenue_by_city: {
    description:
      "Total non-cancelled revenue, distinct customer count, and order count by canonical customer city.",
    usesLimit: false,
    sql: `
SELECT
  cu.city,
  COUNT(DISTINCT cu.customer_id)::INTEGER AS customer_count,
  COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS revenue
FROM public.customers AS cu
INNER JOIN public.orders AS o
  ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE cu.org_id = $1
  AND o.status <> 'cancelled'
GROUP BY cu.city
ORDER BY revenue DESC, cu.city ASC;
`.trim(),
  },
  average_order_value: {
    description:
      "Monthly average order value (AOV), minimum order value, and maximum order value across non-cancelled orders.",
    usesLimit: false,
    sql: `
WITH order_totals AS (
  SELECT
    o.order_id,
    to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
    SUM(oi.quantity * oi.unit_price) AS order_total
  FROM public.orders AS o
  INNER JOIN public.order_items AS oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND o.status <> 'cancelled'
  GROUP BY o.order_id, date_trunc('month', o.order_date)
)
SELECT
  month,
  COUNT(*)::INTEGER AS order_count,
  ROUND(AVG(order_total), 2)::DOUBLE PRECISION AS avg_order_value,
  ROUND(MIN(order_total), 2)::DOUBLE PRECISION AS min_order_value,
  ROUND(MAX(order_total), 2)::DOUBLE PRECISION AS max_order_value
FROM order_totals
GROUP BY month
ORDER BY month ASC;
`.trim(),
  },
  repeat_customers: {
    description:
      "Customers with two or more non-cancelled orders, showing order frequency, date span, and lifetime spend.",
    usesLimit: true,
    sql: `
SELECT
  cu.customer_id,
  cu.name AS customer_name,
  cu.city,
  COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
  MIN(o.order_date)::TEXT AS first_order_date,
  MAX(o.order_date)::TEXT AS last_order_date,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS lifetime_spend
FROM public.customers AS cu
INNER JOIN public.orders AS o
  ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE cu.org_id = $1
  AND o.status <> 'cancelled'
GROUP BY cu.customer_id, cu.name, cu.city
HAVING COUNT(DISTINCT o.order_id) >= 2
ORDER BY order_count DESC, lifetime_spend DESC, cu.customer_id ASC
LIMIT $2;
`.trim(),
  },
  price_history_drift: {
    description:
      "Products whose historical order_items.unit_price differs from current products.catalog_price, proving why unit_price is stored as a copy on purpose.",
    usesLimit: false,
    sql: `
SELECT
  p.product_id,
  p.name AS product_name,
  COUNT(*)::INTEGER AS affected_lines,
  SUM(oi.quantity)::INTEGER AS affected_units,
  MIN(oi.unit_price)::DOUBLE PRECISION AS min_historical_unit_price,
  MAX(oi.unit_price)::DOUBLE PRECISION AS max_historical_unit_price,
  p.catalog_price::DOUBLE PRECISION AS current_catalog_price,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS actual_historical_revenue,
  ROUND(SUM(oi.quantity * p.catalog_price), 2)::DOUBLE PRECISION AS if_repriced_at_catalog,
  ROUND(SUM(oi.quantity * (p.catalog_price - oi.unit_price)), 2)::DOUBLE PRECISION AS prevented_overstatement
FROM public.order_items AS oi
INNER JOIN public.orders AS o
  ON o.org_id = oi.org_id AND o.order_id = oi.order_id
INNER JOIN public.products AS p
  ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = $1
  AND o.status <> 'cancelled'
  AND oi.unit_price <> p.catalog_price
GROUP BY p.product_id, p.name, p.catalog_price
ORDER BY prevented_overstatement DESC, p.product_id ASC;
`.trim(),
  },
  order_status_breakdown: {
    description:
      "Order counts and total dollar value grouped by order status (completed, shipped, processing, cancelled).",
    usesLimit: false,
    sql: `
SELECT
  o.status,
  COUNT(DISTINCT o.order_id)::INTEGER AS order_count,
  SUM(oi.quantity)::INTEGER AS units,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS total_value
FROM public.orders AS o
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY o.status
ORDER BY total_value DESC, o.status ASC;
`.trim(),
  },
  recent_orders: {
    description:
      "Most recent orders with customer name, canonical city, status, line count, and computed order total.",
    usesLimit: true,
    sql: `
SELECT
  o.order_id,
  o.order_date::TEXT AS order_date,
  o.status,
  cu.name AS customer_name,
  cu.city,
  COUNT(oi.line_number)::INTEGER AS line_count,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS order_total
FROM public.orders AS o
INNER JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY o.order_id, o.order_date, o.status, cu.name, cu.city
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT $2;
`.trim(),
  },
};

interface CompareScenarioDefinition {
  anomalyType: string;
  explanation: string;
  flatTable: string;
  normalizedTables: string[];
  flatSql: string;
  normalizedSql: string;
  takeaway: string;
}

export const COMPARE_SCENARIO_QUERIES: Record<
  CompareScenario,
  CompareScenarioDefinition
> = {
  customer_city_conflicts: {
    anomalyType: "Update anomaly (3NF violation)",
    explanation:
      "In staging.flat_sales, customer_city is repeated on every order line. When a customer's city is corrected or updated on newer rows, older rows keep the stale city, leaving one customer with two conflicting cities.",
    flatTable: "staging.flat_sales",
    normalizedTables: ["public.customers", "public.orders"],
    flatSql: `
SELECT
  customer_id,
  customer_name,
  COUNT(DISTINCT customer_city)::INTEGER AS distinct_cities,
  STRING_AGG(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities_seen,
  COUNT(DISTINCT order_id)::INTEGER AS order_count
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY customer_id, customer_name
HAVING COUNT(DISTINCT customer_city) > 1
ORDER BY customer_id ASC;
`.trim(),
    normalizedSql: `
SELECT
  cu.customer_id,
  cu.name AS customer_name,
  1::INTEGER AS distinct_cities,
  cu.city AS canonical_city,
  COUNT(DISTINCT o.order_id)::INTEGER AS order_count
FROM public.customers AS cu
INNER JOIN public.orders AS o
  ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
WHERE cu.org_id = $1
  AND cu.customer_id IN (
    SELECT customer_id
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_id
    HAVING COUNT(DISTINCT customer_city) > 1
  )
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY cu.customer_id ASC;
`.trim(),
    takeaway:
      "Because 3NF stores each customer's city once in public.customers, updating a city changes exactly one row and eliminates conflicting city reports.",
  },
  multi_product_cells: {
    anomalyType: "1NF violation (non-atomic repeating groups)",
    explanation:
      "Four rows in staging.flat_sales pack multiple products and categories into semicolon-delimited text cells. Grouping by category_names in the flat table invents fake compound categories and makes per-product totals impossible without string parsing.",
    flatTable: "staging.flat_sales",
    normalizedTables: [
      "public.categories",
      "public.products",
      "public.order_items",
    ],
    flatSql: `
SELECT
  category_names AS flat_category_cell,
  COUNT(*)::INTEGER AS spreadsheet_rows,
  ROUND(SUM(reported_line_total), 2)::DOUBLE PRECISION AS reported_total
FROM staging.flat_sales
WHERE org_id = $1
  AND order_status <> 'cancelled'
GROUP BY category_names
ORDER BY reported_total DESC, category_names ASC;
`.trim(),
    normalizedSql: `
SELECT
  c.name AS category_name,
  COUNT(*)::INTEGER AS atomic_order_lines,
  ROUND(SUM(oi.quantity * oi.unit_price), 2)::DOUBLE PRECISION AS exact_revenue
FROM public.categories AS c
INNER JOIN public.products AS p
  ON p.org_id = c.org_id AND p.category_id = c.category_id
INNER JOIN public.order_items AS oi
  ON oi.org_id = p.org_id AND oi.product_id = p.product_id
INNER JOIN public.orders AS o
  ON o.org_id = oi.org_id AND o.order_id = oi.order_id
WHERE c.org_id = $1
  AND o.status <> 'cancelled'
GROUP BY c.name
ORDER BY exact_revenue DESC, c.name ASC;
`.trim(),
    takeaway:
      "Splitting delimited lists into atomic rows in 1NF removes compound category labels like 'Beverages; Packaging & Supplies' and makes every category total exact.",
  },
  price_drift_accuracy: {
    anomalyType: "Deliberate copy on purpose (intentional 3NF exception)",
    explanation:
      "If order_items did not keep its own copy of unit_price and instead joined to products.catalog_price, every historical sale before a price increase would be silently recalculated at today's higher catalog price.",
    flatTable:
      "Strict 3NF without unit_price copy (public.order_items JOIN public.products.catalog_price)",
    normalizedTables: ["public.order_items", "public.products", "public.orders"],
    flatSql: `
SELECT
  'naive_current_catalog_price' AS calculation_method,
  COUNT(*)::INTEGER AS order_lines,
  COALESCE(ROUND(SUM(oi.quantity * p.catalog_price), 2), 0)::DOUBLE PRECISION AS total_revenue
FROM public.order_items AS oi
INNER JOIN public.orders AS o
  ON o.org_id = oi.org_id AND o.order_id = oi.order_id
INNER JOIN public.products AS p
  ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = $1
  AND o.status <> 'cancelled'
HAVING COUNT(*) > 0;
`.trim(),
    normalizedSql: `
SELECT
  'historical_order_item_unit_price' AS calculation_method,
  COUNT(*)::INTEGER AS order_lines,
  COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::DOUBLE PRECISION AS total_revenue
FROM public.order_items AS oi
INNER JOIN public.orders AS o
  ON o.org_id = oi.org_id AND o.order_id = oi.order_id
WHERE oi.org_id = $1
  AND o.status <> 'cancelled'
HAVING COUNT(*) > 0;
`.trim(),
    takeaway:
      "Keeping unit_price on public.order_items is an intentional, documented exception to 3NF so catalog price updates never corrupt past financial reports.",
  },
  delete_and_insert_anomalies: {
    anomalyType: "Delete and insert anomalies (2NF/3NF violation)",
    explanation:
      "In staging.flat_sales, products only exist inside order rows: deleting a product's sole order erases the product and its price forever (delete anomaly), and you cannot insert a new product or customer without inventing a fake order (insert anomaly).",
    flatTable: "staging.flat_sales",
    normalizedTables: ["public.products", "public.order_items"],
    flatSql: `
SELECT
  product_codes AS product_id,
  product_names AS product_name,
  category_names AS category_name,
  COUNT(DISTINCT order_id)::INTEGER AS orders_referencing_product,
  MIN(order_id) AS sole_order_id
FROM staging.flat_sales
WHERE org_id = $1
  AND position(';' IN product_codes) = 0
GROUP BY product_codes, product_names, category_names
HAVING COUNT(DISTINCT order_id) = 1
ORDER BY product_codes ASC;
`.trim(),
    normalizedSql: `
SELECT
  p.product_id,
  p.name AS product_name,
  c.name AS category_name,
  p.catalog_price::DOUBLE PRECISION AS catalog_price,
  COUNT(DISTINCT oi.order_id)::INTEGER AS orders_referencing_product
FROM public.products AS p
INNER JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
LEFT JOIN public.order_items AS oi
  ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE p.org_id = $1
GROUP BY p.product_id, p.name, c.name, p.catalog_price
HAVING COUNT(DISTINCT oi.order_id) <= 1
ORDER BY p.product_id ASC;
`.trim(),
    takeaway:
      "In 3NF, public.products exists independently of public.orders: you can add a new SKU before its first sale and delete a cancelled order without losing product catalog facts.",
  },
};

function sanitizeRow(
  row: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const cleaned: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(row)) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      cleaned[key] = value;
    } else if (value instanceof Date) {
      cleaned[key] = value.toISOString();
    } else {
      cleaned[key] = String(value);
    }
  }
  return cleaned;
}

function assertTenantOrgId(orgId: string): string {
  const trimmed = orgId.trim();
  if (!trimmed) {
    throw new Error("Verified tenant orgId is required for every sales query.");
  }
  return trimmed;
}

function buildEmptyCompanyNote(orgId: string, orgName: string): string {
  return `No sales rows found for company "${orgName}" (${orgId}). Run "npm run db:seed-company -- ${orgId}" to copy the Stockroom sample dataset into this company.`;
}

/**
 * Inspects the 3NF sales schema metadata and live tenant-scoped row counts.
 */
export async function describeSalesSchema(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
): Promise<DescribeSchemaResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const columnRows = await db.query<RawColumnRow>(DESCRIBE_SCHEMA_COLUMNS_SQL);
  const constraintRows = await db.query<RawConstraintRow>(
    DESCRIBE_SCHEMA_CONSTRAINTS_SQL,
  );
  const countRows = await db.query<RawCountRow>(DESCRIBE_SCHEMA_COUNTS_SQL, [
    verifiedOrgId,
  ]);

  const countsByTable = new Map<string, number>();
  for (const row of countRows) {
    countsByTable.set(String(row.table_name), Number(row.row_count ?? 0));
  }

  const columnsByTable = new Map<string, SchemaColumnInfo[]>();
  for (const row of columnRows) {
    const list = columnsByTable.get(row.table_name) ?? [];
    list.push({
      name: String(row.column_name),
      dataType: String(row.data_type),
      nullable: String(row.is_nullable).toUpperCase() === "YES",
      defaultValue: row.column_default === null ? null : String(row.column_default),
    });
    columnsByTable.set(row.table_name, list);
  }

  const pkByTable = new Map<string, string[]>();
  const uniqueMap = new Map<string, Map<string, string[]>>();
  const fkMap = new Map<string, Map<string, SchemaForeignKeyInfo>>();

  for (const row of constraintRows) {
    const table = String(row.table_name);
    const constraintName = String(row.constraint_name);
    const type = String(row.constraint_type);
    const column = String(row.column_name);

    if (type === "PRIMARY KEY") {
      const pk = pkByTable.get(table) ?? [];
      if (!pk.includes(column)) {
        pk.push(column);
      }
      pkByTable.set(table, pk);
    } else if (type === "UNIQUE") {
      const tableUniques = uniqueMap.get(table) ?? new Map<string, string[]>();
      const cols = tableUniques.get(constraintName) ?? [];
      if (!cols.includes(column)) {
        cols.push(column);
      }
      tableUniques.set(constraintName, cols);
      uniqueMap.set(table, tableUniques);
    } else if (type === "FOREIGN KEY") {
      const tableFks =
        fkMap.get(table) ?? new Map<string, SchemaForeignKeyInfo>();
      const existing = tableFks.get(constraintName) ?? {
        constraintName,
        columns: [],
        referencesTable: String(row.referenced_table ?? ""),
        referencesColumns: [],
      };
      if (!existing.columns.includes(column)) {
        existing.columns.push(column);
        if (row.referenced_column) {
          existing.referencesColumns.push(String(row.referenced_column));
        }
      }
      tableFks.set(constraintName, existing);
      fkMap.set(table, tableFks);
    }
  }

  const tables: SchemaTableDescription[] = NORMALIZED_TABLES.map((name) => ({
    name,
    purpose: TABLE_PURPOSES[name],
    rowCount: countsByTable.get(name) ?? 0,
    primaryKey: pkByTable.get(name) ?? [],
    foreignKeys: [...(fkMap.get(name)?.values() ?? [])],
    uniqueConstraints: [...(uniqueMap.get(name)?.values() ?? [])],
    columns: columnsByTable.get(name) ?? [],
  }));

  const totalRows = tables.reduce((sum, table) => sum + table.rowCount, 0);

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    normalForm: "3NF",
    tables,
    designNotes: [...SCHEMA_DESIGN_NOTES],
    ...(totalRows === 0
      ? { note: buildEmptyCompanyNote(verifiedOrgId, orgName) }
      : {}),
  };
}

/**
 * Executes one of the 10 fixed, parameterized business queries scoped strictly
 * to the verified caller's company (`orgId`).
 */
export async function runBusinessQuestion(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  question: BusinessQuestion,
  limit = DEFAULT_QUERY_LIMIT,
): Promise<BusinessQuestionResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const def = BUSINESS_QUESTION_QUERIES[question];
  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(limit), MAX_QUERY_LIMIT),
  );
  const params: SqlParam[] = def.usesLimit
    ? [verifiedOrgId, clampedLimit]
    : [verifiedOrgId];
  const rawRows = await db.query(def.sql, params);
  const rows = rawRows.map(sanitizeRow);

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    question,
    description: def.description,
    rowCount: rows.length,
    rows,
    ...(rows.length === 0
      ? { note: buildEmptyCompanyNote(verifiedOrgId, orgName) }
      : {}),
  };
}

/**
 * Runs a side-by-side comparison between staging.flat_sales and the normalized
 * 3NF tables for the verified caller's company (`orgId`).
 */
export async function runCompareDesigns(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  scenario: CompareScenario,
): Promise<CompareDesignsResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const def = COMPARE_SCENARIO_QUERIES[scenario];
  const flatRaw = await db.query(def.flatSql, [verifiedOrgId]);
  const normalizedRaw = await db.query(def.normalizedSql, [verifiedOrgId]);

  const flatRows = flatRaw.map(sanitizeRow);
  const normalizedRows = normalizedRaw.map(sanitizeRow);

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    scenario,
    anomalyType: def.anomalyType,
    explanation: def.explanation,
    flatDesign: {
      table: def.flatTable,
      rowCount: flatRows.length,
      rows: flatRows,
    },
    normalizedDesign: {
      tables: [...def.normalizedTables],
      rowCount: normalizedRows.length,
      rows: normalizedRows,
    },
    takeaway: def.takeaway,
    ...(flatRows.length === 0 && normalizedRows.length === 0
      ? { note: buildEmptyCompanyNote(verifiedOrgId, orgName) }
      : {}),
  };
}

export interface ListOrdersInput {
  startDate?: string;
  endDate?: string;
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  productId?: string;
  status?: string;
  limit?: number;
  cursor?: string;
}

export interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  orderTotal: number;
}

export interface ListOrdersResult {
  companyId: string;
  companyName: string;
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
  orders: OrderSummaryRow[];
  note?: string;
}

export interface SalesSummaryResult {
  companyId: string;
  companyName: string;
  groupBy: SummaryGroupBy;
  description: string;
  rowCount: number;
  hasMore: boolean;
  rows: Record<string, string | number | boolean | null>[];
  note?: string;
}

export interface CreateOrderLineInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  status?: CreateOrderStatus;
  items: CreateOrderLineInput[];
  idempotencyKey?: string;
}

export interface CreatedOrderLine {
  lineNumber: number;
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface CreateOrderResult {
  companyId: string;
  companyName: string;
  orderId: string;
  orderDate: string;
  status: CreateOrderStatus;
  customerId: string;
  customerName: string;
  lineCount: number;
  orderTotal: number;
  items: CreatedOrderLine[];
  reused?: boolean;
}

interface OrderCursorPayload {
  orderDate: string;
  orderId: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertValidIsoDate(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new SalesValidationError(`${fieldName} must use YYYY-MM-DD format.`);
  }
  const [yStr, mStr, dStr] = trimmed.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new SalesValidationError(`${fieldName} is not a valid calendar date.`);
  }
  return trimmed;
}

function encodeOrderCursor(payload: OrderCursorPayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeOrderCursor(cursor: string): OrderCursorPayload {
  const trimmed = cursor.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new SalesValidationError("Invalid pagination cursor.");
  }
  try {
    const padded = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<OrderCursorPayload>;
    if (
      typeof parsed.orderDate !== "string" ||
      typeof parsed.orderId !== "string" ||
      !parsed.orderId.trim()
    ) {
      throw new Error("missing fields");
    }
    return {
      orderDate: assertValidIsoDate(parsed.orderDate, "cursor.orderDate"),
      orderId: parsed.orderId.trim(),
    };
  } catch (error) {
    if (error instanceof SalesValidationError) {
      throw error;
    }
    throw new SalesValidationError("Invalid pagination cursor.");
  }
}

export function buildListOrdersQuery(
  orgId: string,
  input: ListOrdersInput,
): { sql: string; params: SqlParam[]; clampedLimit: number; hasFilters: boolean } {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const params: SqlParam[] = [verifiedOrgId];
  const conditions: string[] = ["o.org_id = $1"];
  let hasFilters = false;

  const rawStartDate = input.startDate?.trim() || undefined;
  const rawFromDate = input.fromDate?.trim() || undefined;
  if (rawStartDate && rawFromDate && rawStartDate !== rawFromDate) {
    throw new SalesValidationError(
      "Conflicting startDate and fromDate values were provided; pass one or make them match.",
    );
  }
  const rawEndDate = input.endDate?.trim() || undefined;
  const rawToDate = input.toDate?.trim() || undefined;
  if (rawEndDate && rawToDate && rawEndDate !== rawToDate) {
    throw new SalesValidationError(
      "Conflicting endDate and toDate values were provided; pass one or make them match.",
    );
  }

  const startDateInput = rawStartDate ?? rawFromDate;
  const endDateInput = rawEndDate ?? rawToDate;

  const startDate = startDateInput
    ? assertValidIsoDate(startDateInput, rawStartDate ? "startDate" : "fromDate")
    : undefined;
  const endDate = endDateInput
    ? assertValidIsoDate(endDateInput, rawEndDate ? "endDate" : "toDate")
    : undefined;
  if (startDate && endDate && startDate > endDate) {
    throw new SalesValidationError(
      "Invalid date range: startDate must be on or before endDate.",
    );
  }

  const rawStatus = input.status?.trim().toLowerCase();
  let normalizedStatus: OrderStatus | undefined;
  if (rawStatus) {
    if (!(ORDER_STATUSES as readonly string[]).includes(rawStatus)) {
      throw new SalesValidationError(
        `Invalid order status "${input.status}". Choose one of: ${ORDER_STATUSES.join(", ")}.`,
      );
    }
    normalizedStatus = rawStatus as OrderStatus;
  }

  if (startDate) {
    hasFilters = true;
    params.push(startDate);
    conditions.push(`o.order_date >= ($${params.length}::TEXT)::DATE`);
  }
  if (endDate) {
    hasFilters = true;
    params.push(endDate);
    conditions.push(`o.order_date <= ($${params.length}::TEXT)::DATE`);
  }
  if (input.customerId?.trim()) {
    hasFilters = true;
    params.push(input.customerId.trim());
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (normalizedStatus) {
    hasFilters = true;
    params.push(normalizedStatus);
    conditions.push(`o.status = $${params.length}`);
  }
  if (input.productId?.trim()) {
    hasFilters = true;
    params.push(input.productId.trim());
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items AS pf WHERE pf.org_id = o.org_id AND pf.order_id = o.order_id AND pf.product_id = $${params.length})`,
    );
  }
  if (input.cursor) {
    const decoded = decodeOrderCursor(input.cursor);
    params.push(decoded.orderDate);
    const dateParam = `$${params.length}`;
    params.push(decoded.orderId);
    const idParam = `$${params.length}`;
    conditions.push(
      `(o.order_date < (${dateParam}::TEXT)::DATE OR (o.order_date = (${dateParam}::TEXT)::DATE AND o.order_id < ${idParam}))`,
    );
  }

  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(input.limit ?? DEFAULT_QUERY_LIMIT), MAX_QUERY_LIMIT),
  );
  params.push(clampedLimit + 1);
  const limitParam = `$${params.length}`;

  const sql = `
SELECT
  o.order_id,
  o.order_date::TEXT AS order_date,
  o.status,
  cu.customer_id,
  cu.name AS customer_name,
  cu.city AS customer_city,
  COUNT(oi.line_number)::INTEGER AS line_count,
  COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::DOUBLE PRECISION AS order_total
FROM public.orders AS o
INNER JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
LEFT JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE ${conditions.join("\n  AND ")}
GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT ${limitParam}::INTEGER;
`.trim();

  return { sql, params, clampedLimit, hasFilters };
}

/**
 * Lists orders for the verified caller's company using keyset cursor pagination
 * and optional date/customer/product/status filters.
 */
export async function listOrders(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  input: ListOrdersInput = {},
): Promise<ListOrdersResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const { sql, params, clampedLimit, hasFilters } = buildListOrdersQuery(
    verifiedOrgId,
    input,
  );
  const rawRows = await db.query(sql, params);
  const hasMore = rawRows.length > clampedLimit;
  const pageRows = hasMore ? rawRows.slice(0, clampedLimit) : rawRows;

  const orders: OrderSummaryRow[] = pageRows.map((row) => ({
    orderId: String(row.order_id),
    orderDate:
      row.order_date instanceof Date
        ? row.order_date.toISOString().slice(0, 10)
        : String(row.order_date).slice(0, 10),
    status: String(row.status),
    customerId: String(row.customer_id),
    customerName: String(row.customer_name),
    customerCity: String(row.customer_city),
    lineCount: Number(row.line_count ?? 0),
    orderTotal: Number(row.order_total ?? 0),
  }));

  const last = orders.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeOrderCursor({ orderDate: last.orderDate, orderId: last.orderId })
      : null;

  let note: string | undefined;
  if (orders.length === 0 && !input.cursor) {
    note = hasFilters
      ? "No orders matched the provided filters for your company."
      : buildEmptyCompanyNote(verifiedOrgId, orgName);
  }

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    count: orders.length,
    hasMore,
    nextCursor,
    orders,
    ...(note ? { note } : {}),
  };
}

const SUMMARY_QUESTION_MAP: Record<SummaryGroupBy, BusinessQuestion> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

/**
 * Returns aggregated sales totals grouped by month, product, or customer,
 * reusing the fixed parameterized queries from `answer_business_question`.
 */
export async function getSalesSummary(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  groupBy: SummaryGroupBy,
  limit = DEFAULT_QUERY_LIMIT,
): Promise<SalesSummaryResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(limit), MAX_QUERY_LIMIT),
  );
  const question = SUMMARY_QUESTION_MAP[groupBy];
  const def = BUSINESS_QUESTION_QUERIES[question];
  const params: SqlParam[] = def.usesLimit
    ? [verifiedOrgId, clampedLimit + 1]
    : [verifiedOrgId];
  const rawRows = await db.query(def.sql, params);
  const sanitized = rawRows.map(sanitizeRow);
  const hasMore = sanitized.length > clampedLimit;
  const rows = hasMore ? sanitized.slice(0, clampedLimit) : sanitized;

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    groupBy,
    description: def.description,
    rowCount: rows.length,
    hasMore,
    rows,
    ...(rows.length === 0
      ? { note: buildEmptyCompanyNote(verifiedOrgId, orgName) }
      : {}),
  };
}

export const CREATE_ORDER_CUSTOMER_SQL = `
SELECT customer_id, name
FROM public.customers
WHERE org_id = $1 AND customer_id = $2
LIMIT 1;
`.trim();

export function buildCreateOrderProductsSql(productCount: number): string {
  const placeholders = Array.from(
    { length: productCount },
    (_, index) => `$${index + 2}`,
  ).join(", ");
  return `
SELECT product_id, name, catalog_price::DOUBLE PRECISION AS catalog_price
FROM public.products
WHERE org_id = $1 AND product_id IN (${placeholders});
`.trim();
}

export const CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL = `
SELECT order_id
FROM public.orders
WHERE org_id = $1 AND idempotency_key = $2
LIMIT 1;
`.trim();

export const CREATE_ORDER_INSERT_SQL = `
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
VALUES ($1, $2, $3, $4::DATE, $5);
`.trim();

export const CREATE_ORDER_INSERT_IDEMPOTENT_SQL = `
INSERT INTO public.orders (
  org_id, order_id, customer_id, order_date, status, idempotency_key
)
VALUES ($1, $2, $3, $4::DATE, $5, $6)
ON CONFLICT (org_id, idempotency_key)
WHERE idempotency_key IS NOT NULL
DO NOTHING
RETURNING order_id;
`.trim();

export const CREATE_ORDER_ITEM_INSERT_SQL = `
INSERT INTO public.order_items (
  org_id, order_id, line_number, product_id, quantity, unit_price
)
VALUES ($1, $2, $3, $4, $5, $6::NUMERIC(10, 2));
`.trim();

async function loadExistingOrderAsCreateResult(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  orderId: string,
): Promise<CreateOrderResult> {
  const existing = await getOrder(db, orgId, orgName, orderId);
  return {
    companyId: existing.companyId,
    companyName: existing.companyName,
    orderId: existing.orderId,
    orderDate: existing.orderDate,
    status: existing.status as CreateOrderStatus,
    customerId: existing.customerId,
    customerName: existing.customerName,
    lineCount: existing.lineCount,
    orderTotal: existing.orderTotal,
    items: existing.items,
    reused: true,
  };
}

/**
 * Creates a sales order and its atomic line items inside the active tenant
 * transaction, copying each product's current `catalog_price` into
 * `order_items.unit_price`. When `idempotencyKey` is provided, retries return
 * the previously created order (`reused: true`) instead of duplicating rows.
 * Returns identical "not found" errors whether a customer/product is absent
 * or belongs to another company (Lesson 19.10).
 */
export const EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;
export type StockroomEventType = (typeof EVENT_TYPES)[number];

export const EVENT_DELIVERY_MODES = ["poll", "push", "webhook"] as const;
export type EventDeliveryMode = (typeof EVENT_DELIVERY_MODES)[number];

export const EVENT_OUTBOX_STATUSES = ["pending", "published", "failed"] as const;
export type EventOutboxStatus = (typeof EVENT_OUTBOX_STATUSES)[number];

export interface OrderCreatedEventPayload {
  orderId: string;
  total: number;
  customerName: string;
}

export interface SalesThresholdReachedEventPayload {
  month: string;
  total: number;
  threshold: number;
}

export type DomainEventPayload =
  | OrderCreatedEventPayload
  | SalesThresholdReachedEventPayload;

export interface EventOutboxRecord {
  companyId: string;
  eventId: string;
  eventType: StockroomEventType;
  payload: DomainEventPayload;
  actorUserId: string;
  requestId: string;
  status: EventOutboxStatus;
  attempts: number;
  lastError: string | null;
  dedupKey: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export interface EventSubscriptionRecord {
  companyId: string;
  subscriptionId: string;
  subscriberUserId: string;
  deliveryMode: EventDeliveryMode;
  eventTypes: StockroomEventType[];
  webhookUrl: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateOrderEventContext {
  actorUserId?: string;
  requestId?: string;
}

export interface CreateOrderWithEventsResult {
  order: CreateOrderResult;
  outboxEvents: EventOutboxRecord[];
}

export const INSERT_EVENT_OUTBOX_SQL = `
INSERT INTO public.event_outbox (
  org_id,
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  dedup_key
)
VALUES ($1, $2, $3, $4::JSONB, $5, $6, 'pending', $7)
ON CONFLICT (org_id, dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
RETURNING
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  attempts,
  last_error,
  dedup_key,
  created_at::TEXT AS created_at,
  published_at::TEXT AS published_at;
`.trim();

export const GET_EVENT_OUTBOX_SQL = `
SELECT
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  attempts,
  last_error,
  dedup_key,
  created_at::TEXT AS created_at,
  published_at::TEXT AS published_at
FROM public.event_outbox
WHERE org_id = $1 AND event_id = $2
LIMIT 1;
`.trim();

export const MARK_EVENT_OUTBOX_PUBLISHED_SQL = `
UPDATE public.event_outbox
SET
  status = 'published',
  attempts = attempts + 1,
  last_error = NULL,
  published_at = NOW()
WHERE org_id = $1 AND event_id = $2
RETURNING
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  attempts,
  last_error,
  dedup_key,
  created_at::TEXT AS created_at,
  published_at::TEXT AS published_at;
`.trim();

export const MARK_EVENT_OUTBOX_FAILED_SQL = `
UPDATE public.event_outbox
SET
  status = 'failed',
  attempts = attempts + 1,
  last_error = $3
WHERE org_id = $1 AND event_id = $2
RETURNING
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  attempts,
  last_error,
  dedup_key,
  created_at::TEXT AS created_at,
  published_at::TEXT AS published_at;
`.trim();

export const RECORD_EVENT_OUTBOX_ATTEMPT_SQL = `
UPDATE public.event_outbox
SET
  attempts = attempts + 1,
  last_error = $3
WHERE org_id = $1 AND event_id = $2
RETURNING
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  attempts,
  last_error,
  dedup_key,
  created_at::TEXT AS created_at,
  published_at::TEXT AS published_at;
`.trim();

export const LIST_RECENT_EVENTS_SQL = `
SELECT
  event_id,
  event_type,
  payload,
  actor_user_id,
  request_id,
  status,
  attempts,
  last_error,
  dedup_key,
  created_at::TEXT AS created_at,
  published_at::TEXT AS published_at
FROM public.event_outbox
WHERE org_id = $1
  AND ($2::TEXT IS NULL OR event_type = $2)
ORDER BY created_at DESC, event_id DESC
LIMIT $3;
`.trim();

export const GET_MONTHLY_NON_CANCELLED_SALES_SQL = `
SELECT
  to_char(o.order_date, 'YYYY-MM') AS month,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::DOUBLE PRECISION AS total
FROM public.orders AS o
INNER JOIN public.order_items AS oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
  AND o.status <> 'cancelled'
  AND to_char(o.order_date, 'YYYY-MM') = $2
GROUP BY to_char(o.order_date, 'YYYY-MM');
`.trim();

export const UPSERT_EVENT_SUBSCRIPTION_SQL = `
INSERT INTO public.event_subscriptions (
  org_id,
  subscription_id,
  subscriber_user_id,
  delivery_mode,
  event_types,
  webhook_url,
  active,
  updated_at
)
VALUES ($1, $2, $3, $4, ARRAY(SELECT jsonb_array_elements_text($5::JSONB)), $6, $7, NOW())
ON CONFLICT (org_id, subscription_id) DO UPDATE SET
  delivery_mode = EXCLUDED.delivery_mode,
  event_types = EXCLUDED.event_types,
  webhook_url = EXCLUDED.webhook_url,
  active = EXCLUDED.active,
  updated_at = NOW()
RETURNING
  subscription_id,
  subscriber_user_id,
  delivery_mode,
  event_types,
  webhook_url,
  active,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const GET_EVENT_SUBSCRIPTION_SQL = `
SELECT
  subscription_id,
  subscriber_user_id,
  delivery_mode,
  event_types,
  webhook_url,
  active,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at
FROM public.event_subscriptions
WHERE org_id = $1 AND subscription_id = $2
LIMIT 1;
`.trim();

export const LIST_EVENT_SUBSCRIPTIONS_SQL = `
SELECT
  subscription_id,
  subscriber_user_id,
  delivery_mode,
  event_types,
  webhook_url,
  active,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at
FROM public.event_subscriptions
WHERE org_id = $1
  AND ($2::TEXT IS NULL OR subscriber_user_id = $2)
  AND ($3::BOOLEAN IS NULL OR active = $3)
ORDER BY updated_at DESC, subscription_id DESC
LIMIT $4;
`.trim();

export const DEACTIVATE_EVENT_SUBSCRIPTION_SQL = `
UPDATE public.event_subscriptions
SET
  active = FALSE,
  updated_at = NOW()
WHERE org_id = $1 AND subscription_id = $2
RETURNING
  subscription_id,
  subscriber_user_id,
  delivery_mode,
  event_types,
  webhook_url,
  active,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const INSERT_AUDIT_LOG_SQL = `
INSERT INTO public.audit_log (
  org_id,
  audit_id,
  user_id,
  tool_name,
  action_result,
  metadata_json
)
VALUES ($1, $2, $3, $4, $5, $6::JSONB)
RETURNING
  audit_id,
  user_id,
  tool_name,
  action_result,
  metadata_json,
  created_at::TEXT AS created_at;
`.trim();

export const LIST_AUDIT_LOG_SQL = `
SELECT
  audit_id,
  user_id,
  tool_name,
  action_result,
  metadata_json,
  created_at::TEXT AS created_at
FROM public.audit_log
WHERE org_id = $1
  AND ($2::TEXT IS NULL OR tool_name = $2)
ORDER BY created_at DESC, audit_id DESC
LIMIT $3;
`.trim();

interface RawEventOutboxRow extends Record<string, unknown> {
  event_id: string;
  event_type: string;
  payload: unknown;
  actor_user_id: string;
  request_id: string;
  status: string;
  attempts: number | string;
  last_error: string | null;
  dedup_key: string | null;
  created_at: string | Date;
  published_at: string | Date | null;
}

function normalizeOutboxRow(
  orgId: string,
  row: RawEventOutboxRow,
): EventOutboxRecord {
  const rawPayload =
    typeof row.payload === "string"
      ? (JSON.parse(row.payload) as DomainEventPayload)
      : (row.payload as DomainEventPayload);
  return {
    companyId: orgId,
    eventId: String(row.event_id),
    eventType: String(row.event_type) as StockroomEventType,
    payload: rawPayload,
    actorUserId: String(row.actor_user_id),
    requestId: String(row.request_id),
    status: String(row.status) as EventOutboxStatus,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error ? String(row.last_error) : null,
    dedupKey: row.dedup_key ? String(row.dedup_key) : null,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    publishedAt:
      row.published_at instanceof Date
        ? row.published_at.toISOString()
        : row.published_at
          ? String(row.published_at)
          : null,
  };
}

/**
 * Inserts `order.created` (and `sales.threshold_reached` if the order's month
 * crosses `company_settings.sales_threshold`) inside the caller's active
 * Postgres transaction so rolled-back orders never emit events.
 */
async function insertOrderOutboxEventsInTx(
  db: SqlExecutor,
  orgId: string,
  order: CreateOrderResult,
  eventContext?: CreateOrderEventContext,
): Promise<EventOutboxRecord[]> {
  const actorUserId = eventContext?.actorUserId?.trim() || "system";
  const requestId = eventContext?.requestId?.trim() || crypto.randomUUID();
  const outboxEvents: EventOutboxRecord[] = [];

  const orderCreatedId = `evt_${crypto.randomUUID().replace(/-/g, "")}`;
  const orderCreatedPayload: OrderCreatedEventPayload = {
    orderId: order.orderId,
    total: order.orderTotal,
    customerName: order.customerName,
  };

  const insertedOrderEventRows = await db.query<RawEventOutboxRow>(
    INSERT_EVENT_OUTBOX_SQL,
    [
      orgId,
      orderCreatedId,
      "order.created",
      JSON.stringify(orderCreatedPayload),
      actorUserId,
      requestId,
      `order.created:${order.orderId}`,
    ],
  );
  if (insertedOrderEventRows[0]) {
    outboxEvents.push(normalizeOutboxRow(orgId, insertedOrderEventRows[0]));
  }

  // CreateOrderStatus ('processing' | 'completed' | 'shipped') is always non-cancelled.
  const settingsRows = await db.query<{
    sales_threshold: number | string;
  }>(GET_COMPANY_SETTINGS_SQL, [orgId]);
  const threshold =
    settingsRows[0] !== undefined
      ? Number(settingsRows[0].sales_threshold)
      : DEFAULT_COMPANY_SETTINGS.salesThreshold;

  const month = order.orderDate.slice(0, 7);
  const monthlyRows = await db.query<{
    month: string;
    total: number | string;
  }>(GET_MONTHLY_NON_CANCELLED_SALES_SQL, [orgId, month]);
  const monthlyTotal =
    monthlyRows[0] !== undefined
      ? Number(monthlyRows[0].total)
      : order.orderTotal;

  if (
    Number.isFinite(threshold) &&
    threshold >= 0 &&
    monthlyTotal > 0 &&
    monthlyTotal >= threshold
  ) {
    const thresholdEventId = `evt_${crypto.randomUUID().replace(/-/g, "")}`;
    const roundedMonthlyTotal = Math.round(monthlyTotal * 100) / 100;
    const roundedThreshold = Math.round(threshold * 100) / 100;
    const thresholdPayload: SalesThresholdReachedEventPayload = {
      month,
      total: roundedMonthlyTotal,
      threshold: roundedThreshold,
    };
    const thresholdDedupKey = `sales.threshold_reached:${month}:${roundedThreshold.toFixed(2)}`;
    const insertedThresholdRows = await db.query<RawEventOutboxRow>(
      INSERT_EVENT_OUTBOX_SQL,
      [
        orgId,
        thresholdEventId,
        "sales.threshold_reached",
        JSON.stringify(thresholdPayload),
        actorUserId,
        requestId,
        thresholdDedupKey,
      ],
    );
    if (insertedThresholdRows[0]) {
      outboxEvents.push(
        normalizeOutboxRow(orgId, insertedThresholdRows[0]),
      );
    }
  }

  return outboxEvents;
}

export async function createOrderWithEvents(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  input: CreateOrderInput,
  eventContext?: CreateOrderEventContext,
): Promise<CreateOrderWithEventsResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  let idempotencyKey: string | undefined;
  if (input.idempotencyKey !== undefined) {
    const trimmedKey = input.idempotencyKey.trim();
    if (!trimmedKey) {
      throw new SalesValidationError("idempotencyKey cannot be empty.");
    }
    if (trimmedKey.length > 128) {
      throw new SalesValidationError(
        "idempotencyKey cannot exceed 128 characters.",
      );
    }
    idempotencyKey = trimmedKey;
  }

  const customerId = input.customerId.trim();
  if (!customerId) {
    throw new SalesValidationError("customerId is required.");
  }

  const orderDate = input.orderDate
    ? assertValidIsoDate(input.orderDate, "orderDate")
    : new Date().toISOString().slice(0, 10);
  const status: CreateOrderStatus = input.status ?? "processing";

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new SalesValidationError("At least one order item is required.");
  }

  const seenProducts = new Set<string>();
  const normalizedItems = input.items.map((item) => {
    const productId = item.productId.trim();
    if (!productId) {
      throw new SalesValidationError("Every order item must specify a productId.");
    }
    if (seenProducts.has(productId)) {
      throw new SalesValidationError(
        `Duplicate product "${productId}" in items. Combine quantities onto a single line item.`,
      );
    }
    seenProducts.add(productId);
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10_000) {
      throw new SalesValidationError(
        `Quantity for "${productId}" must be a whole number between 1 and 10000.`,
      );
    }
    return { productId, quantity: item.quantity };
  });

  if (idempotencyKey) {
    const existingRows = await db.query<{ order_id: string }>(
      CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
      [verifiedOrgId, idempotencyKey],
    );
    const existingOrderId = existingRows[0]?.order_id;
    if (existingOrderId) {
      const existingOrder = await loadExistingOrderAsCreateResult(
        db,
        verifiedOrgId,
        orgName,
        existingOrderId,
      );
      return { order: existingOrder, outboxEvents: [] };
    }
  }

  const customerRows = await db.query<{ customer_id: string; name: string }>(
    CREATE_ORDER_CUSTOMER_SQL,
    [verifiedOrgId, customerId],
  );
  const customer = customerRows[0];
  if (!customer) {
    throw new SalesValidationError(
      `Customer "${customerId}" was not found for your company.`,
    );
  }

  const productIds = normalizedItems.map((item) => item.productId);
  const productRows = await db.query<{
    product_id: string;
    name: string;
    catalog_price: number | string;
  }>(buildCreateOrderProductsSql(productIds.length), [
    verifiedOrgId,
    ...productIds,
  ]);

  const productMap = new Map<
    string,
    { productId: string; name: string; catalogPrice: number }
  >();
  for (const row of productRows) {
    productMap.set(String(row.product_id), {
      productId: String(row.product_id),
      name: String(row.name),
      catalogPrice: Number(row.catalog_price),
    });
  }

  for (const item of normalizedItems) {
    if (!productMap.has(item.productId)) {
      throw new SalesValidationError(
        `Product "${item.productId}" was not found for your company.`,
      );
    }
  }

  const orderId = `ord_${crypto.randomUUID().replace(/-/g, "")}`;
  if (idempotencyKey) {
    const inserted = await db.query<{ order_id: string }>(
      CREATE_ORDER_INSERT_IDEMPOTENT_SQL,
      [
        verifiedOrgId,
        orderId,
        customer.customer_id,
        orderDate,
        status,
        idempotencyKey,
      ],
    );
    if (inserted.length === 0) {
      const winnerRows = await db.query<{ order_id: string }>(
        CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
        [verifiedOrgId, idempotencyKey],
      );
      const winnerOrderId = winnerRows[0]?.order_id;
      if (winnerOrderId) {
        const existingOrder = await loadExistingOrderAsCreateResult(
          db,
          verifiedOrgId,
          orgName,
          winnerOrderId,
        );
        return { order: existingOrder, outboxEvents: [] };
      }
      throw new Error(
        "Order insert conflicted on idempotency key, but existing order could not be loaded.",
      );
    }
  } else {
    await db.query(CREATE_ORDER_INSERT_SQL, [
      verifiedOrgId,
      orderId,
      customer.customer_id,
      orderDate,
      status,
    ]);
  }

  const createdItems: CreatedOrderLine[] = [];
  let orderTotalCents = 0;

  for (let index = 0; index < normalizedItems.length; index += 1) {
    const item = normalizedItems[index]!;
    const product = productMap.get(item.productId)!;
    const lineNumber = index + 1;
    const unitPriceCents = Math.round(product.catalogPrice * 100);
    const lineTotalCents = unitPriceCents * item.quantity;
    orderTotalCents += lineTotalCents;

    await db.query(CREATE_ORDER_ITEM_INSERT_SQL, [
      verifiedOrgId,
      orderId,
      lineNumber,
      product.productId,
      item.quantity,
      (unitPriceCents / 100).toFixed(2),
    ]);

    createdItems.push({
      lineNumber,
      productId: product.productId,
      productName: product.name,
      quantity: item.quantity,
      unitPrice: unitPriceCents / 100,
      lineTotal: lineTotalCents / 100,
    });
  }

  const createdOrder: CreateOrderResult = {
    companyId: verifiedOrgId,
    companyName: orgName,
    orderId,
    orderDate,
    status,
    customerId: customer.customer_id,
    customerName: customer.name,
    lineCount: createdItems.length,
    orderTotal: orderTotalCents / 100,
    items: createdItems,
    ...(idempotencyKey ? { reused: false } : {}),
  };

  const outboxEvents = await insertOrderOutboxEventsInTx(
    db,
    verifiedOrgId,
    createdOrder,
    eventContext,
  );

  return {
    order: createdOrder,
    outboxEvents,
  };
}

export async function createOrder(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  input: CreateOrderInput,
  eventContext?: CreateOrderEventContext,
): Promise<CreateOrderResult> {
  const { order } = await createOrderWithEvents(
    db,
    orgId,
    orgName,
    input,
    eventContext,
  );
  return order;
}

export interface GetOrderResult {
  companyId: string;
  companyName: string;
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  orderTotal: number;
  items: CreatedOrderLine[];
}

export const GET_ORDER_HEADER_SQL = `
SELECT
  o.order_id,
  o.order_date::TEXT AS order_date,
  o.status,
  cu.customer_id,
  cu.name AS customer_name,
  cu.city AS customer_city
FROM public.orders AS o
INNER JOIN public.customers AS cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE o.org_id = $1 AND o.order_id = $2
LIMIT 1;
`.trim();

export const GET_ORDER_ITEMS_SQL = `
SELECT
  oi.line_number,
  oi.product_id,
  p.name AS product_name,
  oi.quantity,
  oi.unit_price::DOUBLE PRECISION AS unit_price
FROM public.order_items AS oi
INNER JOIN public.products AS p
  ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = $1 AND oi.order_id = $2
ORDER BY oi.line_number ASC;
`.trim();

/**
 * Fetches one sales order and its line items scoped strictly to `orgId`.
 * Returns an identical "not found" error whether the order is missing or
 * belongs to another company.
 */
export async function getOrder(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  orderId: string,
): Promise<GetOrderResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const cleanOrderId = orderId.trim();
  if (!cleanOrderId) {
    throw new SalesValidationError("orderId is required.");
  }

  const headerRows = await db.query<{
    order_id: string;
    order_date: string | Date;
    status: string;
    customer_id: string;
    customer_name: string;
    customer_city: string;
  }>(GET_ORDER_HEADER_SQL, [verifiedOrgId, cleanOrderId]);

  const header = headerRows[0];
  if (!header) {
    throw new SalesValidationError(
      `Order "${cleanOrderId}" was not found for your company.`,
    );
  }

  const itemRows = await db.query<{
    line_number: number;
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price: number | string;
  }>(GET_ORDER_ITEMS_SQL, [verifiedOrgId, cleanOrderId]);

  let orderTotalCents = 0;
  const items: CreatedOrderLine[] = itemRows.map((row) => {
    const quantity = Number(row.quantity);
    const unitPriceCents = Math.round(Number(row.unit_price) * 100);
    const lineTotalCents = unitPriceCents * quantity;
    orderTotalCents += lineTotalCents;
    return {
      lineNumber: Number(row.line_number),
      productId: String(row.product_id),
      productName: String(row.product_name),
      quantity,
      unitPrice: unitPriceCents / 100,
      lineTotal: lineTotalCents / 100,
    };
  });

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    orderId: String(header.order_id),
    orderDate:
      header.order_date instanceof Date
        ? header.order_date.toISOString().slice(0, 10)
        : String(header.order_date).slice(0, 10),
    status: String(header.status),
    customerId: String(header.customer_id),
    customerName: String(header.customer_name),
    customerCity: String(header.customer_city),
    lineCount: items.length,
    orderTotal: orderTotalCents / 100,
    items,
  };
}

export const BULK_IMPORT_STATUSES = [
  "queued",
  "processing",
  "completed",
  "refused",
] as const;
export type BulkImportStatus = (typeof BULK_IMPORT_STATUSES)[number];

export interface BulkImportRecord {
  companyId: string;
  importId: string;
  initiatedByUserId: string;
  status: BulkImportStatus;
  totalRows: number;
  processedRows: number;
  failedRows: number;
  refusalReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BulkImportErrorRecord {
  rowNumber: number;
  reason: string;
  rawPreview: string;
}

export const INSERT_BULK_IMPORT_SQL = `
INSERT INTO public.bulk_imports (
  org_id,
  import_id,
  initiated_by_user_id,
  status,
  total_rows
)
VALUES ($1, $2, $3, 'queued', $4);
`.trim();

export const GET_BULK_IMPORT_SQL = `
SELECT
  import_id,
  initiated_by_user_id,
  status,
  total_rows,
  processed_rows,
  failed_rows,
  refusal_reason,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at
FROM public.bulk_imports
WHERE org_id = $1 AND import_id = $2
LIMIT 1;
`.trim();

export const LIST_BULK_IMPORT_ERRORS_SQL = `
SELECT
  row_number,
  reason,
  raw_preview
FROM public.bulk_import_errors
WHERE org_id = $1 AND import_id = $2
ORDER BY row_number ASC
LIMIT $3;
`.trim();

export const INSERT_BULK_IMPORT_ERROR_SQL = `
INSERT INTO public.bulk_import_errors (
  org_id,
  import_id,
  row_number,
  reason,
  raw_preview
)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
`.trim();

export const COUNT_BULK_IMPORT_PROCESSED_SQL = `
SELECT COUNT(*)::INTEGER AS processed_count
FROM public.orders
WHERE org_id = $1 AND starts_with(idempotency_key, $2);
`.trim();

export const COUNT_BULK_IMPORT_ERRORS_SQL = `
SELECT COUNT(*)::INTEGER AS failed_count
FROM public.bulk_import_errors
WHERE org_id = $1 AND import_id = $2;
`.trim();

export const UPDATE_BULK_IMPORT_PROGRESS_SQL = `
UPDATE public.bulk_imports
SET processed_rows = $3,
    failed_rows = $4,
    status = $5,
    updated_at = NOW()
WHERE org_id = $1 AND import_id = $2 AND status <> 'refused'
RETURNING
  import_id,
  initiated_by_user_id,
  status,
  total_rows,
  processed_rows,
  failed_rows,
  refusal_reason,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const REFUSE_BULK_IMPORT_SQL = `
UPDATE public.bulk_imports
SET status = 'refused',
    refusal_reason = COALESCE(refusal_reason, $3),
    updated_at = NOW()
WHERE org_id = $1 AND import_id = $2
RETURNING
  import_id,
  initiated_by_user_id,
  status,
  total_rows,
  processed_rows,
  failed_rows,
  refusal_reason,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const SALES_REPORT_STATUSES = [
  "queued",
  "running",
  "input_required",
  "awaiting_approval",
  "published",
  "refused",
  "cancelled",
  "failed",
] as const;
export type SalesReportStatus = (typeof SALES_REPORT_STATUSES)[number];

export const INSERT_SALES_REPORT_SQL = `
INSERT INTO public.sales_reports (
  org_id,
  report_id,
  initiated_by_user_id,
  status,
  current_step,
  period_start,
  period_end
)
VALUES ($1, $2, $3, 'queued', 'queued', $4::DATE, $5::DATE)
ON CONFLICT (org_id, report_id) DO NOTHING;
`.trim();

export const INSERT_SALES_REPORT_TASK_SQL = `
INSERT INTO public.sales_reports (
  org_id,
  report_id,
  initiated_by_user_id,
  status,
  current_step,
  period_start,
  period_end,
  task_progress_message,
  confirmation_required,
  confirmation_reason
)
VALUES (
  $1,
  $2,
  $3,
  CASE WHEN $6::BOOLEAN THEN 'input_required' ELSE 'queued' END,
  CASE WHEN $6::BOOLEAN THEN 'wait-for-range-confirmation' ELSE 'queued' END,
  $4::DATE,
  $5::DATE,
  $7,
  $6::BOOLEAN,
  $8
)
ON CONFLICT (org_id, report_id) DO NOTHING;
`.trim();

export const GET_SALES_REPORT_SQL = `
SELECT
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at
FROM public.sales_reports
WHERE org_id = $1 AND report_id = $2
LIMIT 1;
`.trim();

export const LIST_REPORT_ORDER_HEADERS_PAGE_SQL = `
SELECT
  o.order_id,
  o.order_date::TEXT AS order_date,
  o.customer_id,
  c.name AS customer_name
FROM public.orders AS o
INNER JOIN public.customers AS c
  ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = $1
  AND o.status <> 'cancelled'
  AND o.order_date >= $2::DATE
  AND o.order_date <= $3::DATE
  AND ($4::DATE IS NULL OR (o.order_date, o.order_id) > ($4::DATE, $5))
ORDER BY o.order_date ASC, o.order_id ASC
LIMIT $6;
`.trim();

export const LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL = `
SELECT
  oi.order_id,
  oi.product_id,
  p.sku,
  p.name AS product_name,
  oi.quantity::INTEGER AS quantity,
  oi.unit_price::DOUBLE PRECISION AS unit_price
FROM public.order_items AS oi
INNER JOIN public.products AS p
  ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = $1
  AND oi.order_id IN (SELECT jsonb_array_elements_text($2::JSONB))
ORDER BY oi.order_id ASC, oi.line_number ASC;
`.trim();

export const UPDATE_SALES_REPORT_STEP_SQL = `
UPDATE public.sales_reports
SET status = $3,
    current_step = $4,
    error_message = $5,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('published', 'refused', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const UPDATE_SALES_REPORT_PROGRESS_SQL = `
UPDATE public.sales_reports
SET status = $3,
    current_step = $4,
    task_progress_message = $5,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('published', 'refused', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const REQUEST_SALES_REPORT_CONFIRMATION_SQL = `
UPDATE public.sales_reports
SET status = 'input_required',
    current_step = 'wait-for-range-confirmation',
    confirmation_required = TRUE,
    confirmation_reason = $3,
    task_progress_message = $4,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('published', 'refused', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const CONFIRM_SALES_REPORT_RANGE_SQL = `
UPDATE public.sales_reports
SET status = 'running',
    current_step = 'load-orders-summary',
    confirmed_by = $3,
    confirmed_at = COALESCE(confirmed_at, NOW()),
    task_progress_message = $4,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status IN ('input_required', 'queued', 'running')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const COMPLETE_SALES_REPORT_TASK_SQL = `
UPDATE public.sales_reports
SET status = 'published',
    current_step = 'completed',
    summary = $3::JSONB,
    task_progress_message = $4,
    published_at = COALESCE(published_at, NOW()),
    error_message = NULL,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('refused', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const CANCEL_SALES_REPORT_SQL = `
UPDATE public.sales_reports
SET status = 'cancelled',
    current_step = 'cancelled',
    cancelled_by = COALESCE(cancelled_by, $3),
    cancelled_at = COALESCE(cancelled_at, NOW()),
    error_message = COALESCE($4, error_message),
    task_progress_message = COALESCE($4, 'Task cancelled.'),
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('published', 'refused', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const UPSERT_SALES_REPORT_DRAFT_SQL = `
INSERT INTO public.sales_reports (
  org_id,
  report_id,
  initiated_by_user_id,
  status,
  current_step,
  period_start,
  period_end,
  summary,
  error_message,
  updated_at
)
VALUES ($1, $2, $3, 'awaiting_approval', 'wait-for-approval', $4::DATE, $5::DATE, $6::JSONB, NULL, NOW())
ON CONFLICT (org_id, report_id) DO UPDATE SET
  status = CASE
    WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled')
      THEN public.sales_reports.status
    ELSE 'awaiting_approval'
  END,
  current_step = CASE
    WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled')
      THEN public.sales_reports.current_step
    ELSE 'wait-for-approval'
  END,
  summary = CASE
    WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled')
      THEN public.sales_reports.summary
    ELSE EXCLUDED.summary
  END,
  error_message = CASE
    WHEN public.sales_reports.status IN ('published', 'refused', 'cancelled')
      THEN public.sales_reports.error_message
    ELSE NULL
  END,
  updated_at = NOW()
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const RECORD_SALES_REPORT_APPROVAL_SQL = `
UPDATE public.sales_reports
SET approved_by_user_id = $3,
    approved_at = COALESCE(approved_at, NOW()),
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status = 'awaiting_approval'
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const PUBLISH_SALES_REPORT_SQL = `
UPDATE public.sales_reports
SET status = 'published',
    current_step = 'published',
    approved_by_user_id = $3,
    approved_at = COALESCE(approved_at, NOW()),
    published_at = COALESCE(published_at, NOW()),
    error_message = NULL,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status IN ('awaiting_approval', 'published')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const REFUSE_SALES_REPORT_SQL = `
UPDATE public.sales_reports
SET status = 'refused',
    current_step = 'refused',
    approved_by_user_id = COALESCE($3, approved_by_user_id),
    error_message = COALESCE(error_message, $4),
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('published', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const FAIL_SALES_REPORT_SQL = `
UPDATE public.sales_reports
SET status = 'failed',
    current_step = $3,
    error_message = $4,
    updated_at = NOW()
WHERE org_id = $1
  AND report_id = $2
  AND status NOT IN ('published', 'refused', 'cancelled')
RETURNING
  report_id,
  initiated_by_user_id,
  approved_by_user_id,
  status,
  current_step,
  period_start::TEXT AS period_start,
  period_end::TEXT AS period_end,
  summary,
  error_message,
  task_progress_message,
  confirmation_required,
  confirmation_reason,
  confirmed_by,
  confirmed_at::TEXT AS confirmed_at,
  cancelled_by,
  cancelled_at::TEXT AS cancelled_at,
  approved_at::TEXT AS approved_at,
  published_at::TEXT AS published_at,
  created_at::TEXT AS created_at,
  updated_at::TEXT AS updated_at;
`.trim();

export const SUPPORTED_CURRENCIES = ["USD", "PKR", "EUR", "GBP", "AED"] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export interface CompanySettingsRecord {
  companyId: string;
  companyName: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  updatedAt: string | null;
}

export interface UpdateCompanySettingsInput {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
}

export const DEFAULT_COMPANY_SETTINGS: Omit<
  CompanySettingsRecord,
  "companyId" | "companyName" | "updatedAt"
> = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 1000,
};

export const GET_COMPANY_SETTINGS_SQL = `
SELECT
  currency,
  fiscal_year_start_month,
  sales_threshold::DOUBLE PRECISION AS sales_threshold,
  updated_at::TEXT AS updated_at
FROM public.company_settings
WHERE org_id = $1
LIMIT 1;
`.trim();

export const UPSERT_COMPANY_SETTINGS_SQL = `
INSERT INTO public.company_settings (
  org_id,
  currency,
  fiscal_year_start_month,
  sales_threshold,
  updated_at
)
VALUES ($1, $2, $3, $4::NUMERIC(12, 2), NOW())
ON CONFLICT (org_id) DO UPDATE SET
  currency = EXCLUDED.currency,
  fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
  sales_threshold = EXCLUDED.sales_threshold,
  updated_at = NOW()
RETURNING
  currency,
  fiscal_year_start_month,
  sales_threshold::DOUBLE PRECISION AS sales_threshold,
  updated_at::TEXT AS updated_at;
`.trim();

export async function getCompanySettings(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
): Promise<CompanySettingsRecord> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const rows = await db.query<{
    currency: string;
    fiscal_year_start_month: number;
    sales_threshold: number | string;
    updated_at: string | Date | null;
  }>(GET_COMPANY_SETTINGS_SQL, [verifiedOrgId]);

  const row = rows[0];
  if (!row) {
    return {
      companyId: verifiedOrgId,
      companyName: orgName,
      ...DEFAULT_COMPANY_SETTINGS,
      updatedAt: null,
    };
  }

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    currency: String(row.currency),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThreshold: Number(row.sales_threshold),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : row.updated_at
          ? String(row.updated_at)
          : null,
  };
}

export async function updateCompanySettings(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  input: UpdateCompanySettingsInput,
): Promise<CompanySettingsRecord> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new SalesValidationError(
      "currency must be a 3-letter ISO currency code (e.g., USD, PKR, EUR).",
    );
  }
  if (
    !Number.isInteger(input.fiscalYearStartMonth) ||
    input.fiscalYearStartMonth < 1 ||
    input.fiscalYearStartMonth > 12
  ) {
    throw new SalesValidationError(
      "fiscalYearStartMonth must be a whole number from 1 to 12.",
    );
  }
  if (!Number.isFinite(input.salesThreshold) || input.salesThreshold < 0) {
    throw new SalesValidationError(
      "salesThreshold must be a non-negative number.",
    );
  }

  const rows = await db.query<{
    currency: string;
    fiscal_year_start_month: number;
    sales_threshold: number | string;
    updated_at: string | Date | null;
  }>(UPSERT_COMPANY_SETTINGS_SQL, [
    verifiedOrgId,
    currency,
    input.fiscalYearStartMonth,
    input.salesThreshold.toFixed(2),
  ]);

  const row = rows[0];
  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    currency: row ? String(row.currency) : currency,
    fiscalYearStartMonth: row
      ? Number(row.fiscal_year_start_month)
      : input.fiscalYearStartMonth,
    salesThreshold: row ? Number(row.sales_threshold) : input.salesThreshold,
    updatedAt:
      row?.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : row?.updated_at
          ? String(row.updated_at)
          : new Date().toISOString(),
  };
}

export const MAX_PLAYBOOK_FIELD_LENGTH = 1000;

export interface CompanyPlaybookRecord {
  companyId: string;
  companyName: string;
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
  updatedAt: string | null;
}

export interface UpsertCompanyPlaybookInput {
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
}

export const DEFAULT_COMPANY_PLAYBOOK: Omit<
  CompanyPlaybookRecord,
  "companyId" | "companyName" | "updatedAt"
> = {
  salesTargets:
    "No custom sales targets configured yet. Track monthly non-cancelled revenue and repeat-customer share against company settings.",
  productTerms:
    "Standard catalog pricing and default payment/fulfillment terms apply unless updated by a company admin.",
  signOffSteps:
    "1. Review monthly revenue and orders above salesThreshold. 2. Confirm exceptions with a company admin before finalizing.",
};

export const GET_COMPANY_PLAYBOOK_SQL = `
SELECT
  sales_targets,
  product_terms,
  sign_off_steps,
  updated_at::TEXT AS updated_at
FROM public.company_playbooks
WHERE org_id = $1
LIMIT 1;
`.trim();

export const UPSERT_COMPANY_PLAYBOOK_SQL = `
INSERT INTO public.company_playbooks (
  org_id,
  sales_targets,
  product_terms,
  sign_off_steps,
  updated_at
)
VALUES ($1, $2, $3, $4, NOW())
ON CONFLICT (org_id) DO UPDATE SET
  sales_targets = EXCLUDED.sales_targets,
  product_terms = EXCLUDED.product_terms,
  sign_off_steps = EXCLUDED.sign_off_steps,
  updated_at = NOW()
RETURNING
  sales_targets,
  product_terms,
  sign_off_steps,
  updated_at::TEXT AS updated_at;
`.trim();

function normalizePlaybookField(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SalesValidationError(`${label} is required and cannot be empty.`);
  }
  if (trimmed.length > MAX_PLAYBOOK_FIELD_LENGTH) {
    throw new SalesValidationError(
      `${label} cannot exceed ${MAX_PLAYBOOK_FIELD_LENGTH} characters.`,
    );
  }
  return trimmed;
}

/**
 * Reads the signed-in company's plain-data playbook settings from Neon
 * (`public.company_playbooks`), falling back to safe defaults if none saved yet.
 */
export async function getCompanyPlaybook(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
): Promise<CompanyPlaybookRecord> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const rows = await db.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string | Date | null;
  }>(GET_COMPANY_PLAYBOOK_SQL, [verifiedOrgId]);

  const row = rows[0];
  if (!row) {
    return {
      companyId: verifiedOrgId,
      companyName: orgName,
      ...DEFAULT_COMPANY_PLAYBOOK,
      updatedAt: null,
    };
  }

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    salesTargets: String(row.sales_targets),
    productTerms: String(row.product_terms),
    signOffSteps: String(row.sign_off_steps),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : row.updated_at
          ? String(row.updated_at)
          : null,
  };
}

/**
 * Saves the signed-in company's plain-data playbook settings in Neon
 * (`public.company_playbooks`).
 */
export async function upsertCompanyPlaybook(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  input: UpsertCompanyPlaybookInput,
): Promise<CompanyPlaybookRecord> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const salesTargets = normalizePlaybookField(input.salesTargets, "salesTargets");
  const productTerms = normalizePlaybookField(input.productTerms, "productTerms");
  const signOffSteps = normalizePlaybookField(input.signOffSteps, "signOffSteps");

  const rows = await db.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string | Date | null;
  }>(UPSERT_COMPANY_PLAYBOOK_SQL, [
    verifiedOrgId,
    salesTargets,
    productTerms,
    signOffSteps,
  ]);

  const row = rows[0];
  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    salesTargets: row ? String(row.sales_targets) : salesTargets,
    productTerms: row ? String(row.product_terms) : productTerms,
    signOffSteps: row ? String(row.sign_off_steps) : signOffSteps,
    updatedAt:
      row?.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : row?.updated_at
          ? String(row.updated_at)
          : new Date().toISOString(),
  };
}

export const DEFAULT_CUSTOMERS_LIMIT = 50;
export const MAX_CUSTOMERS_LIMIT = 100;
export const MAX_FORM_PRODUCTS_LIMIT = 100;

export interface CustomerRecord {
  customerId: string;
  name: string;
  email: string;
  city: string;
}

export interface ListCustomersResult {
  companyId: string;
  companyName: string;
  count: number;
  hasMore: boolean;
  customers: CustomerRecord[];
  note?: string;
}

export interface CatalogProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
}

export const LIST_CUSTOMERS_SQL = `
SELECT
  customer_id,
  name,
  email,
  city
FROM public.customers
WHERE org_id = $1
ORDER BY name ASC, customer_id ASC
LIMIT $2;
`.trim();

export const LIST_CATALOG_PRODUCTS_SQL = `
SELECT
  p.product_id,
  p.sku,
  p.name,
  c.name AS category_name,
  p.catalog_price::DOUBLE PRECISION AS catalog_price
FROM public.products AS p
INNER JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
ORDER BY p.name ASC, p.product_id ASC
LIMIT $2;
`.trim();

/**
 * Lists B2B customers belonging to the verified caller's company (`orgId`).
 */
export async function listCustomers(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  limit = DEFAULT_CUSTOMERS_LIMIT,
): Promise<ListCustomersResult> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(limit), MAX_CUSTOMERS_LIMIT),
  );
  const rawRows = await db.query<{
    customer_id: string;
    name: string;
    email: string;
    city: string;
  }>(LIST_CUSTOMERS_SQL, [verifiedOrgId, clampedLimit + 1]);

  const hasMore = rawRows.length > clampedLimit;
  const pageRows = hasMore ? rawRows.slice(0, clampedLimit) : rawRows;
  const customers: CustomerRecord[] = pageRows.map((row) => ({
    customerId: String(row.customer_id),
    name: String(row.name),
    email: String(row.email),
    city: String(row.city),
  }));

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    count: customers.length,
    hasMore,
    customers,
    ...(customers.length === 0
      ? { note: buildEmptyCompanyNote(verifiedOrgId, orgName) }
      : {}),
  };
}

/**
 * Lists catalog products belonging to the verified caller's company (`orgId`)
 * for populating the interactive order-entry form widget.
 */
export async function listCatalogProducts(
  db: SqlExecutor,
  orgId: string,
  limit = MAX_FORM_PRODUCTS_LIMIT,
): Promise<CatalogProductOption[]> {
  const verifiedOrgId = assertTenantOrgId(orgId);
  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(limit), MAX_FORM_PRODUCTS_LIMIT),
  );
  const rawRows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    catalog_price: number | string;
  }>(LIST_CATALOG_PRODUCTS_SQL, [verifiedOrgId, clampedLimit]);

  return rawRows.map((row) => ({
    productId: String(row.product_id),
    sku: String(row.sku),
    name: String(row.name),
    categoryName: String(row.category_name),
    catalogPrice: Number(row.catalog_price),
  }));
}

export interface NamedSqlCheckTarget {
  name: string;
  sql: string;
}

/**
 * Returns every business-table SQL statement used by Stockroom tools so tests
 * and CI (`npm run db:check-queries`) can verify explicit `org_id` tenant
 * filtering independently of Postgres RLS.
 */
export function collectBusinessSqlQueries(): NamedSqlCheckTarget[] {
  const queries: NamedSqlCheckTarget[] = [
    { name: "describe_schema.counts", sql: DESCRIBE_SCHEMA_COUNTS_SQL },
    {
      name: "list_orders.unfiltered",
      sql: buildListOrdersQuery("org_check", {}).sql,
    },
    {
      name: "list_orders.filtered",
      sql: buildListOrdersQuery("org_check", {
        startDate: "2025-01-01",
        endDate: "2025-12-31",
        customerId: "cust_001",
        productId: "prod_chai_bulk",
        status: "completed",
      }).sql,
    },
    {
      name: "list_orders.from_to_status",
      sql: buildListOrdersQuery("org_check", {
        fromDate: "2026-01-01",
        toDate: "2026-12-31",
        status: "processing",
      }).sql,
    },
    {
      name: "list_orders.paginated",
      sql: buildListOrdersQuery("org_check", {
        cursor: encodeOrderCursor({ orderDate: "2025-12-01", orderId: "ord_2025_030" }),
      }).sql,
    },
    { name: "get_order.header", sql: GET_ORDER_HEADER_SQL },
    { name: "get_order.items", sql: GET_ORDER_ITEMS_SQL },
    { name: "list_customers.select", sql: LIST_CUSTOMERS_SQL },
    { name: "open_order_form.list_products", sql: LIST_CATALOG_PRODUCTS_SQL },
    { name: "get_company_settings.select", sql: GET_COMPANY_SETTINGS_SQL },
    { name: "update_company_settings.upsert", sql: UPSERT_COMPANY_SETTINGS_SQL },
    { name: "get_company_playbook.select", sql: GET_COMPANY_PLAYBOOK_SQL },
    { name: "update_company_playbook.upsert", sql: UPSERT_COMPANY_PLAYBOOK_SQL },
    { name: "create_order.lookup_customer", sql: CREATE_ORDER_CUSTOMER_SQL },
    {
      name: "create_order.lookup_products",
      sql: buildCreateOrderProductsSql(2),
    },
    { name: "create_order.lookup_idempotency", sql: CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL },
    { name: "create_order.insert_order", sql: CREATE_ORDER_INSERT_SQL },
    { name: "create_order.insert_order_idempotent", sql: CREATE_ORDER_INSERT_IDEMPOTENT_SQL },
    { name: "create_order.insert_item", sql: CREATE_ORDER_ITEM_INSERT_SQL },
    { name: "bulk_imports.insert", sql: INSERT_BULK_IMPORT_SQL },
    { name: "bulk_imports.get", sql: GET_BULK_IMPORT_SQL },
    { name: "bulk_imports.list_errors", sql: LIST_BULK_IMPORT_ERRORS_SQL },
    { name: "bulk_imports.insert_error", sql: INSERT_BULK_IMPORT_ERROR_SQL },
    { name: "bulk_imports.count_processed", sql: COUNT_BULK_IMPORT_PROCESSED_SQL },
    { name: "bulk_imports.count_errors", sql: COUNT_BULK_IMPORT_ERRORS_SQL },
    { name: "bulk_imports.update_progress", sql: UPDATE_BULK_IMPORT_PROGRESS_SQL },
    { name: "bulk_imports.refuse", sql: REFUSE_BULK_IMPORT_SQL },
    { name: "sales_reports.insert", sql: INSERT_SALES_REPORT_SQL },
    { name: "sales_reports.insert_task", sql: INSERT_SALES_REPORT_TASK_SQL },
    { name: "sales_reports.get", sql: GET_SALES_REPORT_SQL },
    { name: "sales_reports.list_order_headers_page", sql: LIST_REPORT_ORDER_HEADERS_PAGE_SQL },
    { name: "sales_reports.list_order_items_for_orders", sql: LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL },
    { name: "sales_reports.update_step", sql: UPDATE_SALES_REPORT_STEP_SQL },
    { name: "sales_reports.update_progress", sql: UPDATE_SALES_REPORT_PROGRESS_SQL },
    { name: "sales_reports.request_confirmation", sql: REQUEST_SALES_REPORT_CONFIRMATION_SQL },
    { name: "sales_reports.confirm_range", sql: CONFIRM_SALES_REPORT_RANGE_SQL },
    { name: "sales_reports.complete_task", sql: COMPLETE_SALES_REPORT_TASK_SQL },
    { name: "sales_reports.cancel", sql: CANCEL_SALES_REPORT_SQL },
    { name: "sales_reports.upsert_draft", sql: UPSERT_SALES_REPORT_DRAFT_SQL },
    { name: "sales_reports.record_approval", sql: RECORD_SALES_REPORT_APPROVAL_SQL },
    { name: "sales_reports.publish", sql: PUBLISH_SALES_REPORT_SQL },
    { name: "sales_reports.refuse", sql: REFUSE_SALES_REPORT_SQL },
    { name: "sales_reports.fail", sql: FAIL_SALES_REPORT_SQL },
    { name: "search_sales_policy.select", sql: SEARCH_SALES_POLICY_SQL },
    { name: "find_products.hybrid", sql: FIND_PRODUCTS_HYBRID_SQL },
    { name: "add_policy_document.deactivate", sql: DEACTIVATE_POLICY_PASSAGES_SQL },
    { name: "add_policy_document.upsert_doc", sql: UPSERT_POLICY_DOCUMENT_SQL },
    { name: "add_policy_document.insert_passage", sql: INSERT_POLICY_PASSAGE_SQL },
    { name: "events.insert_outbox", sql: INSERT_EVENT_OUTBOX_SQL },
    { name: "events.get_outbox", sql: GET_EVENT_OUTBOX_SQL },
    { name: "events.mark_published", sql: MARK_EVENT_OUTBOX_PUBLISHED_SQL },
    { name: "events.mark_failed", sql: MARK_EVENT_OUTBOX_FAILED_SQL },
    { name: "events.record_attempt", sql: RECORD_EVENT_OUTBOX_ATTEMPT_SQL },
    { name: "events.list_recent", sql: LIST_RECENT_EVENTS_SQL },
    { name: "events.monthly_non_cancelled_sales", sql: GET_MONTHLY_NON_CANCELLED_SALES_SQL },
    { name: "events.upsert_subscription", sql: UPSERT_EVENT_SUBSCRIPTION_SQL },
    { name: "events.get_subscription", sql: GET_EVENT_SUBSCRIPTION_SQL },
    { name: "events.list_subscriptions", sql: LIST_EVENT_SUBSCRIPTIONS_SQL },
    { name: "events.deactivate_subscription", sql: DEACTIVATE_EVENT_SUBSCRIPTION_SQL },
    { name: "audit_log.insert", sql: INSERT_AUDIT_LOG_SQL },
    { name: "audit_log.list", sql: LIST_AUDIT_LOG_SQL },
  ];

  for (const question of BUSINESS_QUESTIONS) {
    queries.push({
      name: `answer_business_question.${question}`,
      sql: BUSINESS_QUESTION_QUERIES[question].sql,
    });
  }

  for (const scenario of COMPARE_SCENARIOS) {
    const def = COMPARE_SCENARIO_QUERIES[scenario];
    queries.push({
      name: `compare_designs.${scenario}.flat`,
      sql: def.flatSql,
    });
    queries.push({
      name: `compare_designs.${scenario}.normalized`,
      sql: def.normalizedSql,
    });
  }

  return queries;
}

const TENANT_TABLE_RE =
  /\b(public\.(customers|categories|products|orders|order_items|company_settings|company_playbooks|policy_documents|policy_passages|bulk_imports|bulk_import_errors|sales_reports|event_outbox|event_subscriptions|audit_log)|staging\.flat_sales)\b/i;

/**
 * Verifies that every SQL query (including every `UNION ALL` branch) touching
 * business tables explicitly scopes `org_id` to parameter `$1` (defence-in-depth
 * alongside forced Postgres RLS). Catches a missing `WHERE org_id = $1` bug
 * that RLS alone would mask.
 */
export function validateBusinessQueryHasOrgFilter(
  query: NamedSqlCheckTarget,
): void {
  if (!TENANT_TABLE_RE.test(query.sql)) {
    return;
  }

  if (/^\s*INSERT\b/i.test(query.sql)) {
    const isInsertWithOrgId =
      /^\s*INSERT\s+INTO\s+public\.\w+\s*\(\s*org_id\b[\s\S]*VALUES\s*\(\s*\$1\b/i.test(
        query.sql,
      );
    if (!isInsertWithOrgId) {
      throw new Error(
        `Business query "${query.name}" is missing an explicit org_id = $1 tenant binding.`,
      );
    }
    return;
  }

  const branches = query.sql.split(/\bUNION(?:\s+ALL)?\b/i);
  for (let index = 0; index < branches.length; index += 1) {
    const branch = branches[index]!;
    if (!TENANT_TABLE_RE.test(branch)) {
      continue;
    }
    const hasWhereOrgIdParam =
      /\bWHERE\b[\s\S]*\b([a-z]+\.)?org_id\s*=\s*\$1\b/i.test(branch);
    if (!hasWhereOrgIdParam) {
      throw new Error(
        `Business query "${query.name}" (branch ${index + 1}) is missing an explicit org_id = $1 tenant filter.`,
      );
    }
  }
}

export function validateAllBusinessQueriesTenantFilter(
  queries: readonly NamedSqlCheckTarget[] = collectBusinessSqlQueries(),
): void {
  for (const query of queries) {
    validateBusinessQueryHasOrgFilter(query);
  }
}
