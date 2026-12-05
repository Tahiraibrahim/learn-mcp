# Step 06 Notes: Production Data Tools on Neon (Hyperdrive, Writes, and Row-Level Security)

**Live MCP URL:** `https://learn-mcp-step-06.tahiraibrahim.workers.dev/mcp`

**Tested on:** Claude web (`claude.ai`, screenshots: `claude.png`, `claud-2.png`) and ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`) — verified `list_orders` (cursor pagination) and `create_order` live against the deployed Worker, Hyperdrive (`4793cfc08a7e412db03a784f730d98d2`, caching off), and Neon `step-06` branch for seeded company `org_personal_32d2b35738944f009e9669e3f139ef74`, plus all 6/6 real-Postgres RLS tests (`npm run test:rls`) and 17/17 Workers tests (`npm test`).

---

## Resource Inventory

| Resource | Purpose | Status |
| --- | --- | --- |
| Cloudflare Worker | `learn-mcp-step-06` (`/mcp`, Better Auth OAuth 2.1) | Deployed (`https://learn-mcp-step-06.tahiraibrahim.workers.dev/mcp`) |
| Cloudflare D1 | `learn-mcp-step-06-auth` (Better Auth users, orgs, OAuth) | Provisioned (`database_id`: `9ab2e73c-ee07-4608-80bf-c7b882640d4c`) |
| Cloudflare Hyperdrive | Pooled Neon proxy (query caching **OFF**) | Provisioned (`id`: `4793cfc08a7e412db03a784f730d98d2`) |
| Neon Branch (`step-06`) | Production database branch (from `step-05`) | Provisioned & migrated (`0005_roles_and_rls.sql`) |
| Neon Branch (`step-06-dev`) | Development & RLS test branch (from `step-06`) | Provisioned & verified (`npm run test:rls` 6/6 passing) |
| Neon Roles | Owner role (migrations/seed) + `stockroom_app` (`NOBYPASSRLS`) | Created in SQL (`0005_roles_and_rls.sql`); `rolbypassrls = false` verified |

---

## Architecture Summary

| Layer | Technology | Role in Step 06 |
| --- | --- | --- |
| Compute & MCP | Cloudflare Workers + `createMcpHandler` + MCP SDK v2 | Stateless Streamable HTTP server exposing 7 tools (`sales:read` + `sales:write`) |
| Identity & Tenancy | Better Auth + Cloudflare D1 (`AUTH_DB`) | Verifies JWT `org_id`, `sub`, scopes (`sales:read`, `sales:write`), and live D1 membership/role |
| Pooling Proxy | Cloudflare Hyperdrive (query caching **OFF**) | Pools TCP connections close to Neon; Worker holds no real Neon connection string |
| Postgres Driver | `pg` (`Client`) inside `forTenant()` / `withTenantTx()` | Opens 1 transaction per call, sets `set_config('app.tenant_id', $1, true)`, commits or rolls back |
| Database Defense | Forced RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) + `stockroom_app` (`NOBYPASSRLS`) | Enforces `org_id = NULLIF(current_setting('app.tenant_id', true), '')` on every table and role |

### How Hyperdrive + `pg` + `forTenant()` + RLS Work Together

```
Claude / ChatGPT
  └─ Bearer JWT (sub, org_id, scopes: sales:read / sales:write)
       └─ Worker /mcp (live D1 member/role check)
            └─ forTenant(env, caller, fn)   [src/db.ts]
                 ├─ pg.Client -> env.HYPERDRIVE.connectionString (query cache OFF)
                 ├─ BEGIN
                 ├─ SELECT set_config('app.tenant_id', $1, true)  -- transaction-local
                 ├─ Tool SQL (explicit WHERE org_id = $1 + forced RLS)
                 └─ COMMIT / ROLLBACK -> client.end()
```

### Confirming Requests Route Through Hyperdrive (Once Deployed)

1. Run `npx wrangler tail` inside `step-06-neon-production/` while calling `list_orders` or `create_order` from Claude or ChatGPT — Worker invocation logs confirm no direct Neon `DATABASE_URL` secret exists (`npx wrangler secret list` shows only `BETTER_AUTH_SECRET`).
2. Check **Cloudflare Dashboard → Storage & Databases → Hyperdrive → your config → Metrics** to verify live query count and connection pooling activity, and check Neon **Monitoring / Roles** to confirm sessions originate from `stockroom_app` rather than `neondb_owner`.

### Why Hyperdrive Query Caching Must Stay Off

Hyperdrive's edge query cache keys cached results by SQL text and parameters without inspecting Postgres session/transaction settings such as `app.tenant_id`. If query caching were enabled for a multi-tenant RLS table, a query with identical SQL and parameters (or relying on `app.tenant_id`) could return Company A's cached rows to Company B. Turning query caching **off** ensures every `forTenant()` transaction reaches Postgres with its own transaction-local `app.tenant_id`.

### Why `stockroom_app` Is Created in SQL

Roles created via the Neon Console or Neon API automatically inherit `neon_superuser` and receive `BYPASSRLS`, which silently skips every RLS policy. `db/migrations/0005_roles_and_rls.sql` creates `stockroom_app` in SQL with `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, grants only `SELECT, INSERT, UPDATE` on the 5 `public.*` business tables (no `DELETE`, no `TRUNCATE`, no DDL, no access to `public.schema_migrations`) and `SELECT`-only on `staging.flat_sales`.

---

## Lesson 19.10 Gaps Closed

1. **Composite keys:** Every business table keeps `org_id` in its primary key and every foreign key (`0004_3nf.sql`).
2. **Identical "not found" errors:** `create_order` returns identical `"Customer \"...\" was not found for your company."` and `"Product \"...\" was not found for your company."` errors whether the ID does not exist or belongs to another company.
3. **No `BYPASSRLS` on connector role:** Verified by `test-rls/rls.test.ts` querying `pg_roles.rolbypassrls = false` for `stockroom_app`.
4. **No `SECURITY DEFINER` functions, non-`security_invoker` views, or materialized views:** None are created, `PUBLIC` defaults are revoked, and `test-rls/rls.test.ts` asserts zero reachable `SECURITY DEFINER` functions or unsafe views/materialized views.
5. **No `TRUNCATE` for either role:** `TRUNCATE` is revoked from `PUBLIC`, `stockroom_app`, and the table owner, and a `BEFORE TRUNCATE` trigger (`public.prevent_truncate()`, `SECURITY INVOKER`) blocks `TRUNCATE` on all 10 tenant tables.
6. **Hyperdrive query caching off:** Configured when creating the Hyperdrive binding.
7. **No rows or connection strings in logs/errors:** Tool handlers catch database errors and return safe, recoverable text messages.

---

## Planted Bugs: Which Check Catches Which Bug

| Planted Bug | Caught By | Why |
| --- | --- | --- |
| **1. Policy with `WITH CHECK (true)`** | **Lesson 19.12 Data Matrix** (`test-rls/rls.test.ts`) | Acting as Company B, an `INSERT` targeting Company A's `org_id` succeeds instead of raising `42501` (`row-level security` violation), so the matrix catches it immediately. |
| **2. Tool query run outside `forTenant()`** | **Lesson 19.12 Data Matrix** (`test-rls/rls.test.ts`) | Without `set_config('app.tenant_id', $1, true)`, forced RLS fails closed (`current_setting` is null/empty) and returns 0 rows for Company B's existing data (or would leak if a pooled connection retained a stale setting). |
| **3. Tool query missing `org_id = $1` in `WHERE`** | **Static / Bypassing Query Check** (`npm run db:check-queries` & `test/server.test.ts`, NOT the RLS data matrix) | Because forced RLS still hides Company A's rows inside `forTenant()`, the RLS data matrix **passes** even with the missing `WHERE org_id = $1`! Only checking the SQL queries themselves (via `validateAllBusinessQueriesTenantFilter` / running under a bypassing role) catches the missing application-level `org_id` filter. |

---

## Tools Added in Step 06

- **`list_orders`** (`sales:read`, read-only): Filters by `startDate`, `endDate`, `customerId`, `productId`, and `status`, with opaque base64url keyset cursor pagination (`order_date DESC, order_id DESC`) capped at 25 rows/page.
- **`get_sales_summary`** (`sales:read`, read-only): Budgeted totals grouped by `month`, `product`, or `customer`, reusing the fixed queries behind `answer_business_question`.
- **`create_order`** (`sales:write`, member or admin): Strict Zod validation; inserts `public.orders` and `public.order_items` in a single `forTenant()` transaction, copying `products.catalog_price` into `order_items.unit_price`.

---

## Reflection

- **What I learned:** How Cloudflare Hyperdrive pools connections to Neon Postgres with caching disabled for transactions, how `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK`) with a `NOBYPASSRLS` role (`stockroom_app`) enforces tenant isolation inside Postgres, and how transactional `set_config('app.tenant_id', ..., true)` keeps `create_order` and `list_orders` safe.
- **What was hard and how I got past it:** Managing separate Neon branches (`step-06` and `step-06-dev`), setting branch-specific `stockroom_app` passwords for Hyperdrive without breaking `.dev.vars`, and fixing Neon non-superuser test SQL/timeouts in `test:rls`; I solved them step by step and verified all 6/6 real-Postgres RLS tests and 17/17 Worker tests pass.
- **What I will learn next:** Step 07 — formalizing multi-tenancy end-to-end across every tool, resource, and cross-tenant test suite.
