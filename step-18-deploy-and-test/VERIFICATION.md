# Verification: `step-18-deploy-and-test`

- **Commit:** Pre-tag working tree (tag `step-18-done` applied manually in GitHub Desktop after reviewing `git diff`)
- **Date:** 2027-01-01
- **Staging target:** `https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev/mcp` (D1 `edabbea4-7818-452b-b213-960537346ba6`, KV `e367f6ac06fd4fabad8dd7cb1219a4d1`, Hyperdrive `e88a8510308b477c98c27ab972cf9040`)
- **Production target:** `https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp` (Active version `08938f33` — `0%` error rate, `29.22 ms` median CPU; initial deploy `7e7193f1-12e7-4b81-9085-3899634ddb02`, secret rollout `b647c88e` -> `08938f33`, practice rollback verified)
- **Browser driver choice (Level 3):** Live `claude.ai` (`org_personal_8c5a873154a0f6fc6980561ed9cbd4e6`) and `ChatGPT` (`org_personal_e884a74325ad9b98f5fe0a97d37ec930`, `Company-2's Company`) web clients signed in manually as separate test accounts, proving real host OAuth 2.1, CSP, and MCP Apps widget iframe behavior at `$0` cost without sharing credentials with an agent.

## Four-Level Verification Evidence

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| **1. Source code** | `npm run typecheck`, `npm run db:check-queries`, `bash scripts/check-architecture.sh`, `npm run build:staging`, `npm run build:prod` | Pass (`79/79` SQL queries; `22` src + `10` widget files; both builds `862` modules) | [ARCHITECTURE.md](ARCHITECTURE.md), [scripts/check-architecture.sh](scripts/check-architecture.sh), [cloudflare.config.ts](cloudflare.config.ts) |
| **2. Automated tests** | `npm test` (Workers runtime + cross-tenant suite), `npm run test:rls` (live Neon), `EMBEDDER_MODE=deterministic npm run eval:retrieval`, `npm run evals` | Pass (`68/68` unit/integration across `9` files; `7/7` live Neon RLS in `77.52s`; `10/10` retrieval + `2/2` abstentions + `3/3` hybrid SKU; `npm run evals` `$0` skip without `ANTHROPIC_API_KEY`) | [evals/RESULTS.md](evals/RESULTS.md), [test/isolation-e2e.test.ts](test/isolation-e2e.test.ts), [test-rls/rls.test.ts](test-rls/rls.test.ts) |
| **3. Browser (deployed app)** | Live `claude.ai` (`claude.png`–`claude-8.png`) and `ChatGPT` (`chatgpt.png`–`chatgpt-11.png`) plus `curl -i` 401 smoke tests on staging & production and Cloudflare Observability (`166` Success, `3` intentional `ord_foreign_999999` Errors) | ALL PASS across both clients: Orders Table, Sales Chart (Claude), Sales Report Task (`30` orders, `471` units, `$23,148.00`, avg `$771.60` identical across Claude & ChatGPT), Order Form (waited for confirmation without saving), `ord_foreign_999999` refusal, and `Q4 2029 forecast` abstention | `claude.png`–`claude-8.png`, `chatgpt.png`–`chatgpt-11.png`, [TEST_PLAN.md](TEST_PLAN.md), [RELEASE.md](RELEASE.md) |
| **4. Domain verification (oracle)** | `verification/oracle.md` (`11` cases + `CANARY-FAIL`), `npm run verify:oracle` self-test, live cross-client totals comparison | Self-test + canary caught (`CANARY-FAIL`); live Sales Report (`30` orders, `471` units, `$23,148.00`, avg `$771.60`), Orders Table newest `ord_2025_032` (`$648`), and Sales Chart 12-month `$23,148.00` matched across Claude & ChatGPT | [verification/oracle.md](verification/oracle.md), [verification/compare-oracle.ts](verification/compare-oracle.ts) |

## What Failed and What I Changed

- **Multi-mode queue routing fix (`src/index.ts`):** Updated the Worker `queue()` router to match both exact production queue constants and `-events-dlq` / `-events` / `-order-imports-dlq` suffixes so `--mode staging` queues (`learn-mcp-step-18-staging-*`) never misroute to `handleOrderImportBatch`.
- **Intentional error verification in Observability:** Triggered 3 deliberate cross-tenant `ord_foreign_999999` lookups across Claude and ChatGPT and confirmed Cloudflare Observability recorded `166` Success and `3` Errors matching those exact refusals, while active production version `08938f33` maintained `0%` unexpected error rate (`29.22 ms` median CPU).

## What This Does Not Prove

- Automated `npm run evals` via the Claude API (`ANTHROPIC_API_KEY`) was not run in paid API mode (`$0` zero-cost workflow); full 30-prompt automated API scoring requires Anthropic API credits.
- Live `HYPERDRIVE_ENTERPRISE` deployment is omitted in Step 18's budget-safe shared-only plan (`second-account` 10/10 Hyperdrive cap); dedicated-tier routing is proven in Miniflare/unit tests (`test/tenancy/tenancy.test.ts`) rather than a second live Hyperdrive config per environment.
- `npm run verify:oracle` ran in local self-test + canary mode alongside live cross-client verification in Claude and ChatGPT rather than as a separate standalone CLI pass with exported OAuth bearer tokens (`ORACLE_TOKEN_A` / `ORACLE_TOKEN_B`).
