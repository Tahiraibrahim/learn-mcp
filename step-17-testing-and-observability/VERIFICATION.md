# Verification: `step-17-testing-and-observability`

- **Commit:** Working tree pre-commit (`step-17-done` tag applied after manual review in GitHub Desktop)
- **Date:** 2026-12-30
- **Deployed version:** `8dd0f499-671b-45a8-adc2-600eaa30b897` (`https://learn-mcp-step-17.tahiraibrahim2.workers.dev/mcp`)
- **Browser driver choice (Level 3):** Live `claude.ai` and `ChatGPT` web clients signed in manually as separate test accounts (`org_personal_089daeaab4490a3613bc398a580a32f7` and `org_personal_4ac018bea98ee27daea8754bbfb6f7eb`), because verifying both target MCP hosts directly proves real host CSP, OAuth, and widget iframe behavior at `$0` cost without sharing credentials with an agent.

## Four-Level Verification Evidence

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| **1. Source code** | `npm run typecheck`, `npm run db:check-queries`, `bash scripts/check-architecture.sh` (plus deliberate `import "pg";` negative test) | Pass (`79/79` SQL queries; `22` src + `10` widget files) | [ARCHITECTURE.md](ARCHITECTURE.md), [scripts/check-architecture.sh](scripts/check-architecture.sh), [NOTES.md](NOTES.md) |
| **2. Automated tests** | `npm test` (Vitest in Workers runtime incl. `test/isolation-e2e.test.ts` & `test/tenancy/tenancy.test.ts`), `npm run test:rls` (live Neon), `evals/retrieval.ts`, `npm run evals` | Pass (`68/68` unit/integration, `7/7` live Neon RLS in `89.65s`, `10/10` retrieval + `3/3` hybrid SKU; `npm run evals` `$0` skip without `ANTHROPIC_API_KEY`) | [evals/RESULTS.md](evals/RESULTS.md), [test/isolation-e2e.test.ts](test/isolation-e2e.test.ts) |
| **3. Browser (deployed app)** | Live `claude.ai` (`claude.png`–`claude-5.png`) and `ChatGPT` (`chatgpt.png`–`chatgpt-8.png`) | ChatGPT: ALL PASS (`Orders Table` & `TaskStatus` widgets rendered); Claude: all tool data PASS, widget iframe display hiccup reported on `claude.ai` | `claude.png`–`claude-5.png`, `chatgpt.png`–`chatgpt-8.png` |
| **4. Domain verification (oracle)** | `verification/oracle.md` (`11` cases + `CANARY-FAIL`), `npm run verify:oracle` self-test + canary, live `generate_sales_report` totals across both clients | Self-test + canary caught (`CANARY-FAIL`); live report matched across both clients (`30` orders, `471` units, `USD 23,148.00`, avg `USD 771.60`) | [verification/oracle.md](verification/oracle.md), [verification/compare-oracle.ts](verification/compare-oracle.ts) |

## What Failed and What I Changed

- **Initial `check-architecture.sh` A3 false positive:** The first version of `scripts/check-architecture.sh` matched `companyId` inside `OutputSchema` blocks in `src/tools.ts`; updated the AWK boundary parser to exit on `OutputSchema` and track brace depth so only `InputSchema`/`argsSchema`/`ParamsSchema` are checked.
- **Node 24 ESM import in `src/observability.ts`:** `node evals/retrieval.ts` initially failed resolving `./security.js` from `src/observability.ts`; replaced with inline log-redaction patterns and `.ts` relative import in `src/tenant.ts`.
- **Claude web widget iframe display hiccup:** During live `claude.ai` verification (`org_personal_089daeaab4490a3613bc398a580a32f7`), `list_orders` and `generate_sales_report` returned complete structured data, while the two widget iframes showed a content display hiccup in Claude web. The exact same deployed server rendered both `Orders Table` and `TaskStatus` widgets cleanly in ChatGPT (`org_personal_4ac018bea98ee27daea8754bbfb6f7eb`).

## What This Does Not Prove

- Automated `npm run evals` via the Claude API (`ANTHROPIC_API_KEY`) was not run (`$0` zero-cost workflow); full 30-prompt automated API scoring requires Anthropic API credits.
- `npm run verify:oracle` ran in self-test + canary mode locally (with live tool numbers cross-checked manually in Claude and ChatGPT) rather than as an automated 11-call HTTP pass with exported OAuth bearer tokens (`ORACLE_TOKEN_A` / `ORACLE_TOKEN_B`).
- Local Vitest tests (`npm test`) run with `EMBEDDER_MODE=deterministic` and an in-memory `TenantRouter` transaction override; live Neon Postgres RLS and Hyperdrive pooling are covered instead by `npm run test:rls` (`7/7`) and live deployed client calls.
- Synthetic seed data (30–32 orders per company) does not prove production-scale throughput or latency.
