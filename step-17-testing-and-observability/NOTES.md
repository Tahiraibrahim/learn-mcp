# Step 17 notes: Testing, Evals and Observability

Live server: https://learn-mcp-step-17.tahiraibrahim2.workers.dev/mcp
Route: On my own

## What I built and how to run it

Built `step-17-testing-and-observability/` on top of the `step-16-security-hardening/` baseline:

- **Cloudflare & Neon setup (`second-account` / `stockroom-mcp-2`):**
  - Worker: `learn-mcp-step-17` (`compatibilityDate: "2026-12-22"`, `global_fetch_strictly_public`, no `nodejs_compat`, `observability: { enabled: true }`), Cloudflare account `second-account` (`tahiraibrahim2.workers.dev`, account ID `d912589e1e1bc66cd84ec47ffd98d667`)
  - Deployed version ID: `8dd0f499-671b-45a8-adc2-600eaa30b897`
  - Neon project `stockroom-mcp-2`: `step-17` (shared) and `step-17-enterprise` (dedicated) branches
  - D1 (`AUTH_DB`): `learn-mcp-step-17-auth` (`7f016433-1693-4626-8766-6d0e8e39516a`)
  - KV (`TENANT_KV`): `learn-mcp-step-17-settings` (`3290081981ae4a76bd76f8f4a21246f3`)
  - Order Imports Queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-17-order-imports` (`88349d319da14a7798c8884e0b2a05e5`) + DLQ `learn-mcp-step-17-order-imports-dlq` (`b4e35864559f4ab5bbbf4048780ff233`)
  - Events Queue (`EVENTS_QUEUE`): `learn-mcp-step-17-events` (`2b37f1c42c1544d094ac89bffe7644c7`) + DLQ `learn-mcp-step-17-events-dlq` (`d43f2efcb5854e72a2ad953f2c35d809`)
  - Hyperdrive (`HYPERDRIVE`, caching disabled): `learn-mcp-step-17-neon` (`e384f31828a14abb944e5fd61a840498`)
  - Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`, caching disabled): `learn-mcp-step-17-neon-enterprise` (`0ab08f6eff8349f08539f18745dde9f1`)
  - Encrypted Dashboard secrets: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`
  - Durable Objects (SQLite-backed): `UserState`, `CompanyEvents`
  - Workflow (`SALES_REPORT_WORKFLOW`): `learn-mcp-step-17-sales-report`
- **Observability (`src/observability.ts`, `OBSERVABILITY.md`):**
  - Structured JSON logging per MCP tool call (`mcp.tool.call`: `tool`, `userId`, `orgId`, `durationMs`, `result`, `errorType`—never secrets or PII) plus trace-linked spans (`mcp.span`: `neon.transaction`, `queue.send`, `queue.consume`, `queue.consume.message`, `workflow.create`, `workflow.run`, `workflow.status`, `workflow.signal`) propagating `traceId` across `AsyncLocalStorage` and `TenantEnvelope`.
- **Architecture Governance (`ARCHITECTURE.md`, `scripts/check-architecture.sh`):**
  - Enforces single Postgres driver/transaction owner (`src/db.ts`), `tenant*` KV/DO naming helpers, zero tenant/user IDs in tool input schemas, secret access isolation, widget sandbox isolation, and spec hygiene.
- **Evals & 4-Level Verification (`evals/`, `verification/`, `VERIFICATION.md`, `.github/workflows/step-17-ci.yml`):**
  - 30 realistic manager/staff prompts in `evals/prompts.json`, two-part `evals/run-evals.ts` (`npm run evals`, skipping cleanly when `ANTHROPIC_API_KEY` is unset for the `$0` zero-cost workflow), and `evals/RESULTS.md`.
  - 11 independent seed-data business oracle cases + 1 deliberate mismatch canary (`CANARY-FAIL`) in `verification/oracle.md` and `verification/compare-oracle.ts`.
  - Two-user MCP E2E isolation & structured-log test in `test/isolation-e2e.test.ts` and GitHub Actions CI in `.github/workflows/step-17-ci.yml`.

Run locally:

```bash
cd step-17-testing-and-observability
npm install
npm run typecheck
npm run db:check-queries
bash scripts/check-architecture.sh
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
npm run verify:oracle
```

## Deliberate Architecture Check Failure Proof

Temporarily added `import "pg";` at line 1 of `src/tools.ts`, ran `bash scripts/check-architecture.sh`, and immediately reverted the temporary import:

```text
ARCHITECTURE VIOLATION [A1-db-driver] src/tools.ts:1 -> Database driver import outside src/db.ts: import "pg";
Architecture check FAILED with 1 violation(s).
```

After removing the temporary import, `bash scripts/check-architecture.sh` exited `0`:

```text
OK: architecture check passed (22 src file(s), 10 widget file(s) verified).
```

## Client Support, Evals & Live Verification

- **Eval route (`$0` zero-cost workflow):** `npm run evals` loaded all 30 prompts from `evals/prompts.json` and skipped the paid Anthropic API run cleanly because `ANTHROPIC_API_KEY` is unset; live client testing covered core search, orders, reporting/widget, abstention, and cross-tenant refusal paths (recorded in `evals/RESULTS.md`).
- **Claude (`org_personal_089daeaab4490a3613bc398a580a32f7`, screenshots `claude.png`–`claude-5.png`):**
  - `find_products("chai tea")` PASS (`SKU-CHAI_BULK`, `$84.00`).
  - `list_orders` data PASS (`10` orders, newest first).
  - `generate_sales_report` (`2024-12-29` to `2025-12-28`) PASS (`30` orders, `471` units, `USD 23,148.00`, avg `USD 771.60`).
  - Empty product search and policy abstention PASS.
  - `get_order("ord_foreign_999999")` PASS (`not found for your company`).
  - UI note: Claude web reported a content display hiccup for the two widget iframes on that run while all underlying tool data succeeded.
- **ChatGPT (`org_personal_4ac018bea98ee27daea8754bbfb6f7eb`, screenshots `chatgpt.png`–`chatgpt-8.png`):**
  - ALL PASS: `find_products("chai tea")` (`SKU-CHAI_BULK`, `$84.00`), `Orders Table` widget rendered live, `TaskStatus` widget rendered live (`rep_a259937cecfc4a2294a94eeb49bfd721`, `30` orders, `471` units, `USD 23,148.00`, avg `USD 771.60`), empty search `"quantum flux banana"` (`abstained: true`, `0` products), and `get_order("ord_foreign_999999")` refused cleanly.

## Verification

- `curl -i https://learn-mcp-step-17.tahiraibrahim2.workers.dev/mcp`: Returned `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="sales:read sales:write"`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
- `npm run typecheck`: Passed (`cf workers types && tsc && tsc -p widgets/tsconfig.json`).
- `npm run db:check-queries`: Passed (`79/79` business SQL queries verified with explicit `org_id = $1` tenant filtering).
- `bash scripts/check-architecture.sh`: Passed (`22` `src` files, `10` widget files verified; deliberate `import "pg";` negative test failed as expected).
- `npm run evals`: Passed (`30` prompts loaded, graceful `$0` skip when `ANTHROPIC_API_KEY` is unset).
- `npm run verify:oracle`: Passed (`11` oracle cases verified + `CANARY-FAIL` mismatch caught).
- `npm run test:rls`: Passed (`7/7` tests on live Neon in `89.65s`, emitting live `mcp.span` JSON telemetry for every `neon.transaction`).
- `npm test`: Passed (`build:skills` + `build:widgets` + `9` test files, `68/68` tests passing including `test/isolation-e2e.test.ts`).
- `EMBEDDER_MODE=deterministic npm run eval:retrieval`: Passed (`10/10` top-3, `2/2` abstentions, `3/3` hybrid SKU top-1).
- `python skills/work-checker/scripts/check.py secrets step-17-testing-and-observability`: Passed with `0` exceptions in tracked/source/config/doc files (only local git-ignored `.dev.vars` entries flagged).

## Reflection

- What I learned: Combining Workers runtime tests, structured tool/span logs (`mcp.tool.call` + `mcp.span`), static architecture boundary checks (`check-architecture.sh`), and a 4-level business oracle catches regressions across code, tool selection, UI rendering, and numeric correctness.
- What was hard, and how I got past it: Keeping observability spans lightweight in Workers without heavy Node-only dependencies while propagating `traceId` across `AsyncLocalStorage`, `TenantEnvelope`, Queues, and Workflows, and recording an honest widget iframe display hiccup in Claude web alongside full tool-data and ChatGPT widget verification.
- What I will learn next on my own: Running automated multi-client staging/production release pipelines and rollback checks in Step 18.
