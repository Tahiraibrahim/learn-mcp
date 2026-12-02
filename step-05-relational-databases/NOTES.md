# Step 05 Notes: Relational Databases and Normal Forms with Neon

**Live MCP URL:** `https://learn-mcp-step-05.tahiraibrahim.workers.dev/mcp`

**Tested on:** Claude web (claude.ai) and ChatGPT — I verified `describe_schema`, `answer_business_question`, and `compare_designs` live in both against my Neon `step-05` branch (screenshots: `claude.png` and `chatgpt.png`).

**Done when:** Our remote MCP server (`learn-mcp-step-05`) keeps Better Auth in Cloudflare D1, connects to a dedicated `step-05` Neon Postgres branch with clean numbered 1NF → 2NF → 3NF migrations (`db/migrations/0001`–`0004`), exposes `describe_schema`, `answer_business_question` (10 fixed parameterized queries), `compare_designs`, and admin-only `list_company_members` scoped strictly to the signed-in company (`org_id`), passes `npm run typecheck` and `npm test`, and answers schema, sales, and flat-spreadsheet anomaly questions live in Claude and ChatGPT.

---

## Architecture Summary

| Layer | Technology | Role in Step 05 |
| --- | --- | --- |
| Compute & MCP | Cloudflare Workers + `createMcpHandler` (`agents/mcp/server`) + MCP SDK v2 | Stateless Streamable HTTP MCP server at `/mcp` |
| Identity & Tenancy | Better Auth (OAuth 2.1, CIMD, DCR, Organization plugin) + Cloudflare D1 (`AUTH_DB`) | Sign-in, company selection, `sales:read` OAuth scope, live membership & admin role checks |
| Business Database | Neon Serverless Postgres (`DATABASE_URL` secret) via `@neondatabase/serverless` | System of record for normalized 3NF sales tables (`public.*`) and flat spreadsheet comparison (`staging.flat_sales`) |
| Schema Migrations | Project-local transactional runner (`npm run db:migrate`) + `db/migrations/0001..0004` | Applies numbered SQL files once in order, tracked in `public.schema_migrations` |
| Company Seed | `npm run db:seed-company -- <org_id>` (`db/seed-company.ts`) | Idempotently copies the demo company (`org_demo_stockroom`) sales history into your signed-in Better Auth company |

The Workers KV `NOTES` binding and Steps 2–4 notes tools/resources/prompts have been retired and replaced by the Neon sales schema and read-only tools.

---

## Tables, Rows, Primary Keys, and Foreign Keys

Using our Stockroom Neon schema as the concrete example:

- **Table:** One entity type with a fixed set of typed columns (for example, `public.customers` holds B2B accounts; `public.orders` holds order headers).
- **Row:** One record inside a table (for example, `('org_demo_stockroom', 'cust_001', 'Karachi Foods Mart', 'orders@karachifoods.pk', 'Karachi')`).
- **Primary key (`PK`):** The column(s) that uniquely identify a single row and enforce uniqueness + `NOT NULL`. Every Stockroom table uses a composite primary key starting with `org_id` — for example `PRIMARY KEY (org_id, order_id)` on `public.orders` and `PRIMARY KEY (org_id, order_id, line_number)` on `public.order_items`.
- **Foreign key (`FK`):** A constraint linking a child row to an existing parent row so PostgreSQL blocks dangling or cross-tenant references — for example `orders(org_id, customer_id) REFERENCES customers(org_id, customer_id)`.

---

## Normalization Walkthrough: Flat Spreadsheet to 3NF

### 0. The Starting Point: `staging.flat_sales` (`0001_staging_flat_sales.sql`)

Stockroom's customers send historical sales as a flat spreadsheet: one row per order line repeating customer name, email, and city alongside product name, category, and unit price. Even with just 12 months of 2025 sales (32 orders for `org_demo_stockroom`), the flat design suffers from four concrete anomalies:

1. **1NF violation (multi-value cells):** Orders `ord_2025_003`, `ord_2025_009`, `ord_2025_016`, and `ord_2025_023` pack multiple products, categories, quantities, and prices into semicolon-delimited text cells (for example, `'Beverages; Packaging & Supplies'`). Grouping by `category_names` creates bogus compound categories.
2. **Update anomaly:** Because `customer_city` is copied onto every order line, updating a customer's city on newer rows leaves older rows stale:
   - `Karachi Foods Mart` (`cust_001`) has **`Hyderabad`** on `ord_2025_001` and `ord_2025_006`, and **`Karachi`** on its 4 newer orders.
   - `Crescent Grocers` (`cust_004`) has **`Lahore Cantt`** on `ord_2025_004`, and **`Lahore`** on its 3 newer orders.
3. **Insert anomaly:** You cannot add a new customer, category, or product to `staging.flat_sales` without fabricating a fake order because `order_id`, `order_date`, `quantities`, and `unit_prices` are all `NOT NULL`.
4. **Delete anomaly:** `Food-Safe Nitrile Gloves (10x100)` (`prod_gloves_box`, `$62.00`) appears only on order `ord_2025_029`. Deleting that single order erases the product and its price from the entire spreadsheet.

**SQL queries that expose these anomalies on `staging.flat_sales`:**

```sql
-- Update anomaly: one customer with two conflicting cities
SELECT customer_id, customer_name,
       COUNT(DISTINCT customer_city) AS distinct_cities,
       STRING_AGG(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities_seen
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom'
GROUP BY customer_id, customer_name
HAVING COUNT(DISTINCT customer_city) > 1;

-- Insert anomaly: adding a new product without an order fails NOT NULL constraints
-- INSERT INTO staging.flat_sales (org_id, product_codes, product_names, category_names, unit_prices)
-- VALUES ('org_demo_stockroom', 'prod_new_sku', 'New Product', 'Beverages', '25.00');
-- -> ERROR: null value in column "order_id" violates not-null constraint

-- Delete anomaly: products that vanish completely if their sole order is deleted
SELECT product_codes, product_names, COUNT(DISTINCT order_id) AS order_count, MIN(order_id) AS sole_order
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND position(';' IN product_codes) = 0
GROUP BY product_codes, product_names
HAVING COUNT(DISTINCT order_id) = 1;
```

---

### 1. First Normal Form — 1NF (`0002_1nf.sql`)

- **Rule:** Every cell holds one atomic value (no repeating groups or delimited lists), every column has a proper data type, and every row has a primary key.
- **Violating columns in `staging.flat_sales`:** `product_codes`, `product_names`, `category_names`, `quantities`, and `unit_prices` (semicolon-delimited text lists on 4 orders).
- **Fix:** `0002_1nf.sql` creates `staging.sales_1nf` with `PRIMARY KEY (org_id, order_id, line_number)` and splits the delimited cells using PostgreSQL's `LATERAL unnest(string_to_array(...)) WITH ORDINALITY`, casting `quantity` to `INTEGER` (`CHECK > 0`) and `unit_price` to `NUMERIC(10, 2)` (`CHECK >= 0`). The 45 flat rows expand into 50 atomic order lines.

---

### 2. Second Normal Form — 2NF (`0003_2nf.sql`)

- **Rule:** Must be in 1NF, and in any table with a composite primary key, every non-key column must depend on the **whole** primary key — not on only part of it (no partial dependencies).
- **Violating columns in `staging.sales_1nf`:** The primary key is `(org_id, order_id, line_number)`, yet:
  - `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_id)` — not on `line_number`.
  - `product_name`, `category_name`, and `catalog_price` depend only on `(org_id, product_id)` — not on the order line.
- **Fix:** `0003_2nf.sql` splits `staging.sales_1nf` into three tables:
  - `staging.orders_2nf` — `PK (org_id, order_id)`
  - `staging.products_2nf` — `PK (org_id, product_id)` (deriving `catalog_price` from each product's latest observed sale price)
  - `staging.order_items_2nf` — `PK (org_id, order_id, line_number)` with FKs to `orders_2nf` and `products_2nf`, retaining `quantity` and historical `unit_price`.

---

### 3. Third Normal Form — 3NF (`0004_3nf.sql`)

- **Rule:** Must be in 2NF, and no non-key column may depend on another non-key column (no transitive dependencies). Each fact lives in one place: the table whose key it describes.
- **Violating columns in 2NF:**
  - In `staging.orders_2nf`: `order_id -> customer_id -> (customer_name, customer_email, customer_city)`. Because customer facts were still attached to each order, `Karachi Foods Mart` still carried two conflicting cities across orders.
  - In `staging.products_2nf`: `product_id -> category_id -> (category_name, description)`. Renaming a category still required updating every product in that category.
- **Fix:** `0004_3nf.sql` extracts `public.customers` and `public.categories` and builds the final five production tables:
  - `public.customers` (`PK (org_id, customer_id)`, `UNIQUE (org_id, email)`) — canonical customer city resolved from latest order.
  - `public.categories` (`PK (org_id, category_id)`, `UNIQUE (org_id, name)`).
  - `public.products` (`PK (org_id, product_id)`, `UNIQUE (org_id, sku)`, `FK (org_id, category_id)`).
  - `public.orders` (`PK (org_id, order_id)`, `FK (org_id, customer_id)`, `CHECK` on allowed statuses).
  - `public.order_items` (`PK (org_id, order_id, line_number)`, FKs `(org_id, order_id)` and `(org_id, product_id)`).

---

### 4. Deliberate Copy on Purpose: `order_items.unit_price`

Storing `unit_price` on `public.order_items` while `public.products` also stores `catalog_price` is an **intentional, documented exception to 3NF**:

- In our 2025 dataset, three products rose in catalog price mid-year:
  - `Assam Black Tea Case`: `$76.00` (Jan–Jun) → `$84.00` (Jul–Dec)
  - `Aged Basmati Rice Sack`: `$42.00` (Jan–May) → `$48.00` (Jun–Dec)
  - `Corrugated Shipping Boxes`: `$49.00` (Jan–Apr) → `$54.00` (May–Dec)
- If `order_items` omitted `unit_price` and joined to `products.catalog_price`, every Q1/Q2 invoice would be retroactively overstated at December's catalog prices. Across our 48 non-cancelled 2025 order lines, actual historical revenue is **`$23,148.00`**, whereas naive repricing at current catalog prices would falsely report **`$23,667.00`** — an overstatement of **`+$519.00`** (`+$256.00` on Assam Black Tea, `+$228.00` on Basmati Rice, and `+$35.00` on Kraft Boxes). Keeping `unit_price` on each order line prevents this drift, and is verified by `answer_business_question(question: "price_history_drift")` and `compare_designs(scenario: "price_drift_accuracy")`.

### Before & After Row Counts (`org_demo_stockroom`)

| Stage | Migration | Tables Created | Row Counts |
| --- | --- | --- | --- |
| Flat spreadsheet | `0001_staging_flat_sales.sql` | `staging.flat_sales` | 45 rows (4 multi-product 1NF violations, 2 customers with conflicting cities) |
| 1NF (atomic rows) | `0002_1nf.sql` | `staging.sales_1nf` | 50 atomic order lines |
| 2NF (no partial deps) | `0003_2nf.sql` | `staging.orders_2nf`, `products_2nf`, `order_items_2nf` | 32 orders, 10 products, 50 order items |
| 3NF (production) | `0004_3nf.sql` | `public.customers`, `categories`, `products`, `orders`, `order_items` | 8 customers, 4 categories, 10 products, 32 orders, 50 order items |

---

### 5. Multi-Tenant Composite Keys (`org_id` in Every Key)

Following book lesson 19.7, **every business table includes `org_id` in its `PRIMARY KEY` and in every `FOREIGN KEY`**:
- `orders(org_id, customer_id) REFERENCES customers(org_id, customer_id)`
- `products(org_id, category_id) REFERENCES categories(org_id, category_id)`
- `order_items(org_id, order_id) REFERENCES orders(org_id, order_id)`
- `order_items(org_id, product_id) REFERENCES products(org_id, product_id)`

Even before Step 06 adds forced PostgreSQL row-level security (RLS), PostgreSQL itself rejects any write that attempts to link Company A's order to Company B's customer or product.

---

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
        timestamptz created_at
    }

    CATEGORIES {
        text org_id PK
        text category_id PK
        text name UK
        text description
    }

    PRODUCTS {
        text org_id PK,FK
        text product_id PK
        text category_id FK
        text sku UK
        text name
        numeric catalog_price
        timestamptz created_at
    }

    ORDERS {
        text org_id PK,FK
        text order_id PK
        text customer_id FK
        date order_date
        text status
        timestamptz created_at
    }

    ORDER_ITEMS {
        text org_id PK,FK
        text order_id PK,FK
        integer line_number PK
        text product_id FK
        integer quantity
        numeric unit_price "Copy on purpose"
    }

    CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
    CATEGORIES ||--o{ PRODUCTS : "groups (org_id, category_id)"
    ORDERS ||--|{ ORDER_ITEMS : "contains (org_id, order_id)"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as (org_id, product_id)"
```

---

## MCP Tools Summary

All four tools are strictly read-only (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`), enforce `z.strictObject` input validation (rejecting unexpected parameters like `orgId` or raw SQL), require the `sales:read` OAuth scope, and bind `org_id` exclusively from the verified JWT + live D1 membership check:

1. **`describe_schema`** — Reads `information_schema` + tenant-scoped row counts for all 5 3NF tables and returns columns, composite keys, constraints, and design notes.
2. **`answer_business_question`** — Runs one of 10 fixed parameterized SQL queries (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `price_history_drift`, `order_status_breakdown`, `recent_orders`).
3. **`compare_designs`** — Compares `staging.flat_sales` against the 3NF tables on `customer_city_conflicts`, `multi_product_cells`, `price_drift_accuracy`, or `delete_and_insert_anomalies`.
4. **`list_company_members`** *(admin-only)* — Lists active members of the caller's company from D1 after verifying live admin role.

---

## Reflection

- **What I learned:** How to normalize a messy flat sales spreadsheet through 1NF, 2NF, and 3NF in Neon Postgres using composite `(org_id, ...)` primary/foreign keys, and why `order_items.unit_price` must be copied on purpose to preserve historical revenue.
- **What was hard and how I got past it:** Wiring Neon Postgres alongside Cloudflare D1 auth and managing local `.dev.vars` + Wrangler secrets on Windows without exposing credentials; I solved it by piping secrets directly into `wrangler secret put` and seeding my signed-in company's `org_id` cleanly.
- **What I will learn next on my own:** Step 06 — hardening Neon for production with Cloudflare Hyperdrive connection pooling, Row-Level Security (RLS), and a least-privilege database role.
