import type { SqlExecutor, SqlParam } from "./db.js";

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
  const [columnRows, constraintRows, countRows] = await Promise.all([
    db.query<RawColumnRow>(DESCRIBE_SCHEMA_COLUMNS_SQL),
    db.query<RawConstraintRow>(DESCRIBE_SCHEMA_CONSTRAINTS_SQL),
    db.query<RawCountRow>(DESCRIBE_SCHEMA_COUNTS_SQL, [verifiedOrgId]),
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
  const [flatRaw, normalizedRaw] = await Promise.all([
    db.query(def.flatSql, [verifiedOrgId]),
    db.query(def.normalizedSql, [verifiedOrgId]),
  ]);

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
