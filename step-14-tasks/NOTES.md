# Step 14 notes: Long-Running Work with Tasks

Live server: https://learn-mcp-step-14.tahiraibrahim2.workers.dev/mcp
Route: On my own

## What I built and how to run it

Exposed the durable `SalesReportWorkflow` from Step 13 through the MCP Tasks protocol (`io.modelcontextprotocol/tasks`) on `learn-mcp-step-14`, while keeping Step 13's `start_sales_report`, `get_report_status`, and `approve_report` fallback tools and Step 12's bulk import queue tools working:

- **Two-account free-tier setup:**
  - Kept Steps 01–13 live on the primary Cloudflare account (`tahiraibrahim`) so earlier steps were not disturbed at the 10-database D1 free-tier cap.
  - Provisioned and deployed Step 14 on `second-account` (`tahiraibrahim2.workers.dev`, Cloudflare account ID `d912589e1e1bc66cd84ec47ffd98d667`) using a fresh D1 database (`1/10`) and a dedicated Neon project (`stockroom-mcp-2`) for `step-14-enterprise`.
- **Provisioned Cloudflare resources & deployment (`cloudflare.config.ts`):**
  - Worker: `learn-mcp-step-14` (`compatibilityDate: "2026-12-22"`, no `nodejs_compat`)
  - Deployed Version ID: `842f40fd-5719-493f-9922-f86e052e6ca1` (`BETTER_AUTH_SECRET` configured as an encrypted Dashboard secret)
  - D1 (`AUTH_DB`): `learn-mcp-step-14-auth` (`a2a3fb2b-6d6a-41e9-acf0-63ce6d01ca55`)
  - KV (`TENANT_KV`): `learn-mcp-step-14-settings` (`767de2a51a9a4b3294ae2988c1366894`)
  - Hyperdrive (shared, caching disabled): `learn-mcp-step-14-neon` (`b31fdb8a2b294b96a31a6e95cae9d57a`)
  - Hyperdrive (enterprise, caching disabled): `learn-mcp-step-14-neon-enterprise` (`5d871eb5049f4b94a555a64d665c64f3`)
  - Main Queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-14-order-imports` (`096ee81054b648c4b71bd3de5edab294`)
  - Dead-Letter Queue: `learn-mcp-step-14-order-imports-dlq` (`4718ec0fce094e0290b9eae043f638ec`)
  - Workflow (`SALES_REPORT_WORKFLOW`): `learn-mcp-step-14-sales-report` (`SalesReportWorkflow`)
- **Neon schema & tenant-scoped SQL (`db/migrations/0012_sales_report_tasks.sql`, `src/sales.ts`):**
  - Extended `public.sales_reports` status `CHECK` constraint to allow `input_required` and `cancelled` alongside `queued`, `running`, `awaiting_approval`, `published`, `refused`, and `failed`, and added `task_progress_message`, `confirmation_required`, `confirmation_reason`, `confirmed_by`, `confirmed_at`, `cancelled_by`, and `cancelled_at`.
  - Preserved `FORCE ROW LEVEL SECURITY`, `prevent_truncate`, and `SELECT, INSERT, UPDATE` grants only for `stockroom_app` (zero `DELETE`), with all 66 business SQL queries verified for explicit `org_id = $1` scoping.
- **MCP Tasks protocol, Workflow, & `TaskStatus` widget (`src/tasks.ts`, `src/reports.ts`, `src/tools.ts`, `widgets/task-status.tsx`):**
  - Wired `io.modelcontextprotocol/tasks` extension capabilities and `tasks/get`, `tasks/update`, and `tasks/cancel` JSON-RPC handlers into `src/tasks.ts` alongside `createMcpHandler`.
  - Added `generate_sales_report` linked to `ui://stockroom/task-status` (`TaskStatus` React widget with `csp: {}` and text fallback), returning a task handle immediately with `pollInterval: 2000` and `ttl: 259200000`.
  - Ranges `> 366` days start the Workflow, transition to `input_required` with a clear range confirmation prompt, and pause at `step.waitForEvent("wait-for-range-confirmation")`.
  - `tasks/update` verifies tenant `orgId`, starter `userId` match, and live D1 membership (`getLiveMembership()`), cancelling the task if the starter user was removed while waiting.
  - `tasks/cancel` terminates the `SalesReportWorkflow` instance (`instance.terminate()`) and marks the Neon row `cancelled`; cross-company task IDs fail identically to nonexistent IDs across `tasks/get`, `tasks/update`, and `tasks/cancel`.
  - Preserved Step 13 fallback tools (`start_sales_report`, `get_report_status`, `approve_report`) and Step 12 bulk import tools (`bulk_import_orders`, `get_import_status`).

Run locally:

```bash
cd step-14-tasks
npm install
npm run typecheck
npm run db:check-queries
npm run test:rls
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
```

## My decisions

- **Two-account isolation for Step 14:** Deployed Step 14 to `second-account` (`tahiraibrahim2.workers.dev`) with a dedicated `stockroom-mcp-2` Neon project for `step-14-enterprise` so Steps 01–13 remained online without hitting free-tier D1/branch limits.
- **Dual support for MCP Tasks and Step 13 fallbacks:** Added `taskMode` to `SalesReportWorkflow` so `generate_sales_report` uses MCP Tasks while `start_sales_report`, `get_report_status`, and `approve_report` stay available when MCP clients do not expose raw `tasks/*` calls in the UI.
- **Runtime authority re-check and leak-free scoping:** Re-checked starter `userId` and live D1 membership (`getLiveMembership()`) on `tasks/update` and inside the Workflow, and routed all task lookups through `forTenant` + `WHERE org_id = $1 AND report_id = $2` so cross-company IDs return the exact same not-found error as nonexistent IDs.

## Client support & live verification

| Client | `io.modelcontextprotocol/tasks` UI exposure | Fallback behavior | Live verification & screenshots |
| --- | --- | --- | --- |
| Claude (`org_personal_8c9cfd0f6a119828db58371f3f612416`) | Rendered `TaskStatus` widget (`ui://stockroom/task-status`) cleanly; raw `tasks/get`, `tasks/update`, `tasks/cancel` not exposed in web surface | Used `get_report_status` fallback for polling/status checks | `rep_49396d812f4f4571baa458eec045e891` & `rep_a21421bfcd4b474cacb54db3efd7dc15` verified pre-seed; `rep_cf7fab712fda4b91a068395c38bc58fd` (`2024-12-29` to `2025-12-28`) published with 30 orders, 471 units, USD 23,148.00 (avg USD 771.60). Screenshots: `claude.png` (`claude-2.png`–`claude-7.png`). |
| ChatGPT (`org_personal_306f8e236da57abc5e8ed4d6ca432c0b`) | Raw `tasks/get`, `tasks/update`, `tasks/cancel` not exposed in client surface | Used `generate_sales_report` + `get_report_status` fallback | Completed `rep_d8228c1fe62c400286dbcbcc2ad2701f` to `published`. Screenshots: `chatgpt.png` (`chatgpt-2.png`–`chatgpt-4.png`). |

## Verification

- `npm run typecheck`: passes (`cf workers types`, `tsc`, and `tsc -p widgets/tsconfig.json`).
- `npm run db:check-queries`: passes (`66` business SQL queries verified for explicit `org_id = $1` filtering).
- `npm run test:rls`: passes (`7/7` live Neon RLS tests across `0001`–`0012`, `stockroom_app` `NOBYPASSRLS`, `FORCE ROW LEVEL SECURITY`, and planted-bug checks).
- `npm test`: passes (`6` test files, `54/54` tests covering tasks, workflows, server, tenancy, durable objects, and queues).
- `EMBEDDER_MODE=deterministic npm run eval:retrieval`: passes (`10/10` top-3, `2/2` abstentions, `3/3` hybrid SKU top-1).

## Reflection

- What I learned: MCP Tasks turn durable Cloudflare Workflows into non-blocking tool calls with explicit polling intervals, `input_required` elicitation pauses, and real cancellation wired straight to `instance.terminate()`.
- What was hard, and how I got past it: Navigating the Cloudflare D1 10-database and Neon branch caps without taking Steps 01–13 offline, plus inspecting client support where web UIs omit raw `tasks/*` RPCs; isolating Step 14 on `second-account` and keeping `get_report_status` fallback alongside the `TaskStatus` widget solved both cleanly.
- What I will learn next on my own: Replicating cross-client task polling and cancellation flows directly against upcoming MCP host releases as native `tasks/get` and `tasks/update` support rolls out.
