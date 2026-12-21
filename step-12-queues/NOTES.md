# Step 12 notes: Background Work with Queues

Live server: https://learn-mcp-step-12.tahiraibrahim.workers.dev/mcp
Route: On my own

## What I built and how to run it

Added asynchronous bulk CSV order imports to the stateless MCP server (`learn-mcp-step-12`) using Cloudflare Queues in the same Worker that serves `/mcp`:

- **Provisioned Cloudflare resources (`cloudflare.config.ts`):**
  - **D1 (`AUTH_DB`):** `learn-mcp-step-12-auth` (`38b508cb-07dd-4770-be2f-baf6ca1341b5`)
  - **KV (`TENANT_KV`):** `learn-mcp-step-12-settings` (`d7b445a8bc974323b61ae556c69c0eeb`)
  - **Hyperdrive (`HYPERDRIVE`, shared `step-12` branch):** `b7b1c7743af04c7d898a1e2512a73d9d`
  - **Hyperdrive (`HYPERDRIVE_ENTERPRISE`, dedicated `step-12-enterprise`):** `9756fa3d37e54ac3990276ccf2b01302`
  - **Main Queue (`ORDER_IMPORTS_QUEUE` producer + consumer):** `learn-mcp-step-12-order-imports` (`b020004fc2ac4864bfc871d551a1201a`, `maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 3`, `retryDelay: 5`, `deadLetterQueue: "learn-mcp-step-12-order-imports-dlq"`)
  - **Dead-Letter Queue (consumer):** `learn-mcp-step-12-order-imports-dlq` (`c403f893d2894bc182869ff09d099f9e`)
- **Neon schema (`db/migrations/0010_bulk_imports.sql`, `src/sales.ts`):** Added `public.bulk_imports` and `public.bulk_import_errors` with composite `(org_id, import_id)` and `(org_id, import_id, row_number)` keys, `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK` on `app.tenant_id`), `prevent_truncate` triggers, and least-privilege `stockroom_app` grants (`SELECT, INSERT, UPDATE`; zero `DELETE`). Registered all bulk-import queries in `collectBusinessSqlQueries()`.
- **Producer & status tools (`src/imports.ts`, `src/tools.ts`):**
  - `bulk_import_orders`: Validates CSV headers (rejecting `org_id`/`company` columns) and inline limits (256 KB / 500 rows), inserts a `bulk_imports` row in Neon, splits rows into 50-row batches wrapped in `TenantEnvelope` (`{ orgId, userId, requestId }`), enqueues via `ORDER_IMPORTS_QUEUE.sendBatch()`, and returns `importId` immediately.
  - `get_import_status`: Reads `bulk_imports` and capped `bulk_import_errors` scoped strictly to `caller.orgId`.
- **Background consumer & DLQ (`src/index.ts`, `src/imports.ts`):** Exported `queue(batch, workerEnv, ctx)` alongside `fetch()`. For each message, the consumer validates `TenantEnvelope`, resolves `getTenantRouting()` and re-checks live D1 membership and role (`getLiveMembership` + `canCreateCompanyOrders`) before writing (marking the import `refused` and calling `ack()` if the user was removed or demoted), writes valid rows idempotently via `createOrder()` with `idempotencyKey: "import:<importId>:row:<rowNumber>"` inside `forTenant()`, records invalid rows in `bulk_import_errors`, and retries only transient errors (`msg.retry()`). The DLQ consumer marks exhausted batch rows failed so imports always finish.

Run locally:

```bash
cd step-12-queues
npm install
npm run typecheck
npm run db:check-queries
npm run test:rls
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
```

## My decisions

- Computed `processed_rows` and `failed_rows` in `bulk_imports` from the authoritative `public.orders` (`idempotency_key` prefix) and `public.bulk_import_errors` counts inside the tenant transaction instead of incrementing counters, so duplicate at-least-once deliveries never double-count progress.
- Added a consumer for `learn-mcp-step-12-order-imports-dlq` instead of leaving the DLQ unconsumed so exhausted batches transition `bulk_imports` to `completed` with per-row failure reasons instead of waiting until the 4-day DLQ retention limit.

## Looking ahead: file uploads

Currently `bulk_import_orders` accepts CSV text inline as a tool argument, which passes through the model's context window and is capped at 256 KB / 500 rows. Once MCP clients support the experimental File Uploads extension, `bulk_import_orders` would issue a tenant-scoped pre-signed upload URL to Cloudflare R2 under an `org:<orgId>:imports/<importId>.csv` key so clients upload large CSV files directly over HTTPS without sending raw bytes through the model, and the Worker streams rows into `ORDER_IMPORTS_QUEUE`.

## Live verification

- **Claude (`claude.png` – `claude-3.png`, `org_personal_d9b168a168ee92dcc22edce87cd6c528`):** Started import `imp_8428bcee87834ab2aa0782d108bd7524` queued to `learn-mcp-step-12-order-imports`; status transitioned to `completed` (3 total, 2 succeeded, 1 failed, 0 pending; row 3 error: `Invalid quantity "-1": must be a positive whole number`).
- **ChatGPT (`chatgpt.png` – `chatgpt-4.png`):** Verified header validation rejected unsupported CSV header `"sku"` before creating an import; corrected CSV created import `imp_8bae0e342b3348f3ba287e4bbd20fe42`, which reached `completed` (3 total, 2 succeeded, 1 failed, 0 pending; row 3 error: `Product "prod_does_not_exist" was not found for your company`).

## Verification

- **TypeScript & bundles:** `npm run typecheck` (`cf workers types && tsc && tsc -p widgets/tsconfig.json`), `npm run build:skills`, and `npm run build:widgets` passed with zero errors.
- **Static SQL tenant-filter check:** `npm run db:check-queries` passed across **50/50** business SQL queries (`org_id = $1` verified on every query, including all `bulk_imports` and `bulk_import_errors` queries).
- **Live-Neon RLS suite:** `npm run test:rls` passed **7/7** tests against Neon (`0010_bulk_imports.sql`, `stockroom_app` `NOBYPASSRLS`, forced RLS, zero `DELETE`/`TRUNCATE`, and Lesson 19.12 isolation matrix).
- **Workers runtime & Queues suite:** `npm test` passed **43/43** tests across 4 files in Miniflare (`test/queues.test.ts`: **5/5**; `test/tenancy/tenancy.test.ts`: **6/6**; `test/server.test.ts`: **28/28**; `test/durable-objects.test.ts`: **4/4**).
- **Retrieval eval:** `EMBEDDER_MODE=deterministic npm run eval:retrieval` passed (**10/10** policy top-3, **2/2** abstentions, **3/3** hybrid SKU top-1).

## Reflection

- What I learned: I learned how to offload multi-row CSV imports to Cloudflare Queues in the same Worker that serves stateless `/mcp`, using `TenantEnvelope` propagation, live D1 membership re-checks at consumption time, and `(importId, rowNumber)` idempotency keys so at-least-once retries never duplicate orders.
- What was hard, and how I got past it: Keeping import progress accurate across partial failures, retries, and DLQ exhaustion required careful coordination—I derived counts directly from committed `orders` and `bulk_import_errors` rows inside `forTenant()` and attached a DLQ consumer so exhausted batches always finalize cleanly.
- What I will learn next on my own: Next, I will learn how to orchestrate multi-step, long-running workflows with `step.sleep()` and `step.waitForEvent()` using Cloudflare Workflows in Step 13.
