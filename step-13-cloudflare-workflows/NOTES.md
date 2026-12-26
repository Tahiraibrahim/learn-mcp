# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live server: https://learn-mcp-step-13.tahiraibrahim.workers.dev/mcp
Route: On my own

## What I built and how to run it

Added durable, human-approved year-end sales reporting to the stateless MCP server (`learn-mcp-step-13`) using Cloudflare Workflows inside the same Worker that serves `/mcp`:

- **Provisioned Cloudflare resources & configuration (`cloudflare.config.ts`, `src/index.ts`, `vitest.rls.config.ts`):**
  - **D1 (`AUTH_DB`):** `learn-mcp-step-13-auth` (`1ba74820-746c-4f17-96be-45f5cd8677cd`)
  - **KV (`TENANT_KV`):** `learn-mcp-step-13-settings` (`bf8003aa75274080b5645fca7fcc4700`)
  - **Hyperdrive (`HYPERDRIVE`, shared `step-13` branch):** `d4b2eca7854c4560a6625e5b97b23ccf`
  - **Hyperdrive (`HYPERDRIVE_ENTERPRISE`, dedicated `step-13-enterprise`):** `aa3c3254bb1345bcb3e17be64a5628cc`
  - **Main Queue (`ORDER_IMPORTS_QUEUE`):** `learn-mcp-step-13-order-imports` (`6cf1bd5ad75d493bb0acab3fc39a43fe`)
  - **Dead-Letter Queue:** `learn-mcp-step-13-order-imports-dlq` (`e0fb9801987b4602914f96894b91d9be`)
  - **Workflow (`SALES_REPORT_WORKFLOW`):** `learn-mcp-step-13-sales-report` (`SalesReportWorkflow`, declared via `exports.workflow()` and bound via `bindings.workflow()`)
  - **Deployed Version ID:** `d83a6f00-e83a-4c76-9231-7a68532ceb81`
  - Set `compatibilityDate: "2026-12-22"` (the maximum date supported by the installed `workerd`/Miniflare binary) and increased `vitest.rls.config.ts` timeouts (`testTimeout: 180_000`, `hookTimeout: 120_000`) for the live Neon Lesson 19.12 data matrix suite.
- **Neon schema & queries (`db/migrations/0011_sales_reports.sql`, `src/sales.ts`):**
  - Added `public.sales_reports` keyed by `(org_id, report_id)` with `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK` on `NULLIF(current_setting('app.tenant_id', true), '')`), `prevent_truncate` trigger, and least-privilege `stockroom_app` grants (`SELECT, INSERT, UPDATE`; zero `DELETE`).
  - Registered all `sales_reports` and keyset-paginated order-rollup queries in `collectBusinessSqlQueries()` and `TENANT_TABLE_RE`.
- **Cloudflare Workflow & MCP tools (`src/reports.ts`, `src/tools.ts`):**
  - `SalesReportWorkflow`: Accepts and validates `TenantEnvelope` (`{ orgId, userId, requestId }`), executes fixed-name idempotent `step.do` steps (`load-orders-summary` reading Neon orders in 50-order keyset pages, `compute-report-totals` aggregating by month/product/customer, `save-report-draft` upserting `awaiting_approval`), pauses with `step.waitForEvent("wait-for-approval", { type: "report-approval", timeout: "24 hours" })`, and re-checks live D1 `getLiveMembership()` and `isCompanyAdmin()` for both the approver and starter inside `verify-and-publish` before marking `published` or `refused`.
  - Tools: `start_sales_report` (starts Workflow instance with `TenantEnvelope` params and returns `reportId` immediately), `get_report_status` (company-scoped status, step, error, and compact summary), and `approve_report` (company admin only; sends `report-approval` event).

Run locally:

```bash
cd step-13-cloudflare-workflows
npm install
npm run typecheck
npm run db:check-queries
npm run test:rls
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
```

## My decisions

- Kept raw order scans inside Neon during `load-orders-summary` and returned only compact monthly, product, and customer rollups so Workflow step state stays small and well within Cloudflare Workflows step-size limits.
- Made `save-report-draft` idempotent with `ON CONFLICT (org_id, report_id) DO UPDATE` while preserving terminal `published` and `refused` states, so step retries never duplicate report rows or overwrite final decisions.
- Re-checked live D1 membership and roles for both the approver (`isCompanyAdmin`) and the run starter inside `verify-and-publish` right before publishing, ensuring mid-run demotions or removals refuse publication cleanly.

## Live verification

- **Claude (`claude.png`, `claude-2.png`):** Verified on `Company 1's Company` (`org_personal_1c8f813bb244d0dd4c989bab5667938f`, Admin): `start_sales_report` -> `get_report_status` (`rep_494ec477c3b64eabae5294d9753e5f6f`, `awaiting_approval`, 1 order, 12 units, `USD 648.00`) -> `approve_report` -> `get_report_status` confirmed `published`.
- **ChatGPT (`chatgpt.png` – `chatgpt-4.png`):** Verified on `company2's Company` (`org_personal_96fd2322052b9f089ee9c6eda7b14af9`, Admin): `start_sales_report` -> `get_report_status` (`rep_dbbfb21db3514e61aa9215ce110d4406`, `awaiting_approval`, 0 orders, `$0.00`) -> `approve_report` -> `get_report_status` confirmed `published` (`12:39:42 UTC`, no errors).

## Verification

- **TypeScript & bundles:** `npm run typecheck` (`cf workers types && tsc && tsc -p widgets/tsconfig.json`), `npm run build:skills`, and `npm run build:widgets` passed with zero errors.
- **Static SQL tenant-filter check:** `npm run db:check-queries` passed across **60/60** business SQL queries (`org_id = $1` verified on every query, including all `sales_reports` and paged report queries).
- **Live-Neon RLS suite:** `npm run test:rls` passed **6/7** tests against Neon (`test-rls/rls.test.ts`: `0011_sales_reports.sql`, `stockroom_app` `NOBYPASSRLS`, `FORCE ROW LEVEL SECURITY`, zero `DELETE`/`TRUNCATE`, and planted-bug checks); the Lesson 19.12 full data matrix test timed out at `180000ms` over WAN Neon connections.
- **Workers runtime & Workflows suite:** `npm test` passed **48/48** tests across 5 files in Miniflare (`test/workflows.test.ts`: **5/5**; `test/tenancy/tenancy.test.ts`: **6/6**; `test/server.test.ts`: **28/28**; `test/queues.test.ts`: **5/5**; `test/durable-objects.test.ts`: **4/4**).
- **Retrieval eval:** `EMBEDDER_MODE=deterministic npm run eval:retrieval` passed (**10/10** policy top-3, **2/2** abstentions, **3/3** hybrid SKU top-1).

## Reflection

- What I learned: I learned how to orchestrate multi-stage, human-approved jobs inside the same stateless MCP Worker using Cloudflare Workflows (`step.do` and `step.waitForEvent`), passing compact Neon summaries between steps and re-checking live D1 authority right before publishing.
- What was hard, and how I got past it: Coordinating Miniflare Workflow introspection in Vitest tests and aligning `compatibilityDate` with the local `workerd` binary took iteration—switching the test harness to wait on `waitForStepResult({ name: "save-report-draft" })` with clean `afterEach` disposal and setting `compatibilityDate: "2026-12-22"` made all 5 Workflow tests pass reliably.
- What I will learn next on my own: Next, I will learn how to expose this `SalesReportWorkflow` through the standard MCP Tasks extension (`tasks/get`, progress updates, cancellation, and `input_required` elicitation) in Step 14.
