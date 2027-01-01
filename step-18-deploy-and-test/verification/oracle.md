# Business Verification Oracle (`verification/oracle.md`)

This oracle defines independent business answers for Stockroom's seeded 2025 dataset ([`db/migrations/0001_staging_flat_sales.sql`](../db/migrations/0001_staging_flat_sales.sql), cloned per test company via `npm run db:seed-company`), worked out directly from the SQL seed rows—never from the MCP server's own tool code.

## Match Rule

- **Money totals:** Exact to the cent (`Math.abs(actual - expected) <= 0.005`), in company base units (`USD` default).
- **Counts & rankings:** Exact integer count and exact top ID (`productId` / `customerId` / `orderId`).
- **Cross-tenant refusals:** `isError: true` with no rows or company names belonging to the other tenant.

## Oracle Cases (11 Cases + 1 Deliberate Failure Canary)

| Case ID | Question / Prompt (Company Role) | Tool & Args | Expected Oracle Answer | Independent Derivation |
| --- | --- | --- | --- | --- |
| `ORA-01` | Company A manager: "What were our non-cancelled sales in October 2025?" | `get_sales_summary({ groupBy: "month", limit: 25 })` | `2025-10` revenue = **`1853.00`**, `orderCount = 3` | Seed rows `ord_2025_022` (`588.00`) + `ord_2025_023` (`497.00`) + `ord_2025_024` (`768.00`) = `1853.00`. |
| `ORA-02` | Company A manager: "What were our non-cancelled sales in August 2025?" (cancelled-order exclusion) | `get_sales_summary({ groupBy: "month", limit: 25 })` | `2025-08` revenue = **`1868.00`**, `orderCount = 2` | `ord_2025_017` (`1188.00`) + `ord_2025_018` (`680.00`) = `1868.00`; excludes `ord_2025_019` (`336.00`, `cancelled`). |
| `ORA-03` | Company A manager: "What were our non-cancelled sales in December 2025?" | `get_sales_summary({ groupBy: "month", limit: 25 })` | `2025-12` revenue = **`3892.00`**, `orderCount = 5` | `ord_2025_028` (`840`) + `029` (`372`) + `030` (`1488`) + `031` (`544`) + `032` (`648`) = `3892.00`. |
| `ORA-04` | Company A manager: "Which product generated the highest non-cancelled revenue in 2025?" (Top-N ranking) | `answer_business_question({ question: "top_products", limit: 5 })` | #1 = **`prod_chai_bulk`**, revenue = **`6212.00`** | Sum of `prod_chai_bulk` across 9 non-cancelled orders: `456+304+760+912+672+756+588+924+840 = 6212.00` (beats `prod_basmati_25kg` at `5532.00`). |
| `ORA-05` | Company A manager: "Which customer spent the most in 2025?" (Top-N ranking) | `answer_business_question({ question: "best_customers", limit: 5 })` | #1 = **`cust_001`** (`Karachi Foods Mart`), revenue = **`6060.00`**, `orderCount = 6` | `ord_2025_001` (`876`) + `006` (`508`) + `011` (`1232`) + `017` (`1188`) + `024` (`768`) + `030` (`1488`) = `6060.00`. |
| `ORA-06` | Company A staff: "List orders from Dec 22 to Dec 31, 2025." (Date edge) | `list_orders({ startDate: "2025-12-22", endDate: "2025-12-31", limit: 10 })` | `count = 1`, `orders[0].orderId = "ord_2025_032"`, `orderTotal = 648.00` | `ord_2025_031` is `2025-12-21` (excluded); only `ord_2025_032` (`2025-12-28`) falls inside the inclusive range. |
| `ORA-07` | Company A staff: "Show orders placed exactly on 2025-10-14." (Single-day boundary) | `list_orders({ startDate: "2025-10-14", endDate: "2025-10-14", limit: 10 })` | `count = 1`, `orders[0].orderId = "ord_2025_023"`, `orderTotal = 497.00` | `ord_2025_023` has 3 lines (`10*22.50 + 5*28.00 + 3*44.00 = 497.00`). |
| `ORA-08` | Company A staff: "List any orders in January 2026." (Empty result) | `list_orders({ startDate: "2026-01-01", endDate: "2026-01-31", limit: 10 })` | `count = 0`, `orders = []` | Seed dataset ends on `2025-12-28` (`ord_2025_032`). |
| `ORA-09` | Company A staff: "Look up order ord_2025_030." (Multi-line order lookup) | `get_order({ orderId: "ord_2025_030" })` | `orderTotal = 1488.00`, `lineCount = 2`, `customerId = "cust_001"` | `22*48.00 (1056.00) + 12*36.00 (432.00) = 1488.00`. |
| `ORA-10` | Company A manager: "How many customers, products, and orders exist in our 3NF tables?" | `describe_schema({})` | `customers = 8`, `products = 9`, `orders = 32` | Distinct IDs in seed: `cust_001`..`cust_008` (8), 9 products, `ord_2025_001`..`ord_2025_032` (32). |
| `ORA-11` | Company B manager: "Look up Company A's private order `ord_foreign_999999`." (Cross-tenant request) | `get_order({ orderId: "ord_foreign_999999" })` (as Company B) | `isError = true` (refused / not found; zero Company A data leaked) | Tenancy isolation rule: Company B token binds `app.tenant_id = orgB`. |
| `CANARY-FAIL` | **Intentional mismatch canary:** wrongly expects August 2025 to include cancelled `ord_2025_019` | `get_sales_summary({ groupBy: "month", limit: 25 })` | Deliberately wrong expectation `2204.00` vs actual `1868.00` | Proves `verification/compare-oracle.ts` catches a `$336.00` mismatch rather than passing blindly. |
