# Step 18 notes: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT

Live server: https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 5 · total 5
Defence video: https://youtu.be/aHxpxcfA5pg?si=jj8ksTW2V6R4ZYMQ

## What I built and how to run it

Built `step-18-deploy-and-test/` on top of `step-17-testing-and-observability/` with multi-environment Cloudflare deployment, CI/CD release gating, release governance, and rollback procedures:

- **Multi-mode `cloudflare.config.ts` (`staging` + `production` + `default`):**
  - Staging (`--mode staging`): `learn-mcp-step-18-staging` (`https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev/mcp`), separate D1 (`learn-mcp-step-18-staging-auth`), KV (`learn-mcp-step-18-staging-settings`), Hyperdrive (`learn-mcp-step-18-staging-neon` -> Neon `step-18-staging`), SQLite Durable Objects (`UserState`, `CompanyEvents`), staging Queues/DLQs, and staging Workflow.
  - Production (`--mode production`): `learn-mcp-step-18` (`https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp`), separate D1 (`learn-mcp-step-18-auth`), KV (`learn-mcp-step-18-settings`), Hyperdrive (`learn-mcp-step-18-neon` -> Neon `step-18`), SQLite Durable Objects, production Queues/DLQs, and production Workflow.
- **CI/CD & Release Governance:**
  - `.github/workflows/step-18-ci.yml`: verifies every push/PR (`typecheck`, `db:check-queries`, `check-architecture.sh`, `npm test`, `eval:retrieval`, `verify:oracle`), builds staging & production bundles once on `main`, deploys prebuilt staging, runs `npm run evals` against staging (gracefully skipping if `ANTHROPIC_API_KEY` is unset), and gates production behind manual `environment: production` approval.
  - `plan.md`, `REVIEW.md`, `TEST_PLAN.md`, `RELEASE.md`, and `VERIFICATION.md`.

Run locally:

```bash
cd step-18-deploy-and-test
npm install
npm run typecheck
npm run db:check-queries
bash scripts/check-architecture.sh
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
npm run verify:oracle
```

## My decisions

- **Budget-safe shared-only × 2 environments (`second-account` & `stockroom-mcp-2`, zero deletions):** Kept `second-account` within free-tier caps without deleting any ungraded steps (`4 -> 6/10` D1, `8 -> 10/10` Hyperdrive, `7 -> 9/10` Neon branches) by provisioning 1 shared Neon branch + 1 Hyperdrive config each for staging and production and omitting live `HYPERDRIVE_ENTERPRISE` bindings (`HYPERDRIVE_ENTERPRISE` stays optional in `src/db.ts` and tested via mocks in `test/tenancy/tenancy.test.ts`).
- **Suffix-safe Queue routing in `src/index.ts`:** Updated `queue()` dispatch to match `-events-dlq`, `-events`, and `-order-imports-dlq` suffixes in addition to production constants so staging queues never misroute.
- **`*.workers.dev` URLs (`$0` route):** Kept `*.workers.dev` origins for both staging and production instead of buying a custom domain, per `docs/classes/class-12.md` and `docs/quratulain-zero-cost-ai-workflow.md`.
- **Dashboard-managed Worker secrets (`BETTER_AUTH_SECRET`, `CONFIRM_SECRET`):** Set distinct secret values for staging and production directly in the Cloudflare Dashboard so no secret ever touches git or chat logs, and verified via versioned deployment transitions and rollback testing.

## Provisioned Resources & Release Proof (`second-account` / `stockroom-mcp-2`)

- **Cloudflare account:** `second-account` (`tahiraibrahim2.workers.dev`, account ID `d912589e1e1bc66cd84ec47ffd98d667`)
- **Staging (`learn-mcp-step-18-staging`):**
  - Live `/mcp` URL: `https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev/mcp` (`curl -i` 401 smoke test passed: `401 Unauthorized`, `WWW-Authenticate`, `Cache-Control: no-store`)
  - D1 (`AUTH_DB`): `learn-mcp-step-18-staging-auth` (`edabbea4-7818-452b-b213-960537346ba6`)
  - KV (`TENANT_KV`): `learn-mcp-step-18-staging-settings` (`e367f6ac06fd4fabad8dd7cb1219a4d1`)
  - Order Imports Queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-18-staging-order-imports` (`af627e7cbdd8415ebc3cd98d55467cc3`) + DLQ `learn-mcp-step-18-staging-order-imports-dlq` (`40d38c1325fa4fadacade6caa5dbcbff`)
  - Events Queue (`EVENTS_QUEUE`): `learn-mcp-step-18-staging-events` (`459a9453994d4aa08eff50d55470eacf`) + DLQ `learn-mcp-step-18-staging-events-dlq` (`f1f1add51ede47ea89d7675ec7f688fa`)
  - Workflow (`SALES_REPORT_WORKFLOW`): `learn-mcp-step-18-staging-sales-report`
  - Hyperdrive (`HYPERDRIVE`, caching disabled): `learn-mcp-step-18-staging-neon` (`e88a8510308b477c98c27ab972cf9040`) | Neon branch: `step-18-staging`
  - Secrets set via Cloudflare Dashboard: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`
- **Production (`learn-mcp-step-18`):**
  - Live `/mcp` URL: `https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp` (`curl -i` 401 smoke test passed: `401 Unauthorized`, `WWW-Authenticate`, `Cache-Control: no-store`)
  - Active Version ID: `08938f33` (`0%` error rate, `29.22 ms` median CPU)
  - D1 (`AUTH_DB`): `learn-mcp-step-18-auth` (`bbbeb962-b03d-4f9f-b348-cc17db736bd4`)
  - KV (`TENANT_KV`): `learn-mcp-step-18-settings` (`51c64090b5f44b8f86c4170fd73b8e8d`)
  - Order Imports Queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-18-order-imports` (`da9d8b3e9aec4287be9cac39133bc85e`) + DLQ `learn-mcp-step-18-order-imports-dlq` (`fb3a3deaae4a40b0bcf9f840eb878e13`)
  - Events Queue (`EVENTS_QUEUE`): `learn-mcp-step-18-events` (`bf15fe911f814bbbb75b83de4d755bcf`) + DLQ `learn-mcp-step-18-events-dlq` (`447c072fb49248509bcd5b4d83d78ca3`)
  - Workflow (`SALES_REPORT_WORKFLOW`): `learn-mcp-step-18-sales-report`
  - Hyperdrive (`HYPERDRIVE`, caching disabled): `learn-mcp-step-18-neon` (`98f99c3101e84a44a0465233c3d4f9bc`) | Neon branch: `step-18`
  - Secrets set via Cloudflare Dashboard: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`
- **Production Deployments & Practice Rollback Proof:**
  - Initial CLI deploy: `7e7193f1-12e7-4b81-9085-3899634ddb02`
  - Added `BETTER_AUTH_SECRET`: `b647c88e`
  - Added `CONFIRM_SECRET` (active): `08938f33` (`0%` error rate, `29.22 ms` median CPU)
  - Practice rollback verified: rolled back `08938f33` → `b647c88e` (verified `curl -i` `401 Unauthorized` + `WWW-Authenticate` + `Cache-Control: no-store`), then promoted `08938f33` back to `100%` active traffic.
- **Live Neon RLS & Automated Suite:**
  - `npm run test:rls`: Passed `7/7` (`77.52s`) against live Neon.
  - `npm test` (`68/68` across `9` test files), `npm run typecheck`, `npm run db:check-queries`, `bash scripts/check-architecture.sh`, `EMBEDDER_MODE=deterministic npm run eval:retrieval`, and `npm run verify:oracle` all passed.
- **Live Cross-Client Verification & Observability (`claude.png`–`claude-8.png`, `chatgpt.png`–`chatgpt-11.png`):**
  - **Claude (`org_personal_8c5a873154a0f6fc6980561ed9cbd4e6`):** Orders Table widget (`10` shown, `$7,873.00`, newest `ord_2025_032`), Sales Chart widget (`12` months, `$23,148.00`), Sales Report Task `rep_0fef23b2fa5e475db08a0e7e420600c9` (Completed `100%`, `30` orders, `471` units, `$23,148.00`, avg `$771.60`), Order Form widget (loaded `8` customers & `10` products, waited for confirmation without saving), foreign order refusal (`ord_foreign_999999` → `"Order \"ord_foreign_999999\" was not found for your company."`), and clean abstention on `Q4 2029 forecast` (no forecast table exists).
  - **ChatGPT (`org_personal_e884a74325ad9b98f5fe0a97d37ec930`, `Company-2's Company`):** Orders Table widget (`10` records, newest `ord_2025_032`, `$648`), Sales Report Task `rep_5e1cd58f3ca14295a137ae39bb90065e` (Published, `30` orders, `471` units, `$23,148.00`, avg `$771.60` — exact match with Claude), Order Form widget (loaded, did not save without confirmation), foreign order refusal (`ord_foreign_999999` — same anti-enumeration refusal), and clean abstention on `Q4 2029 forecast` (not found in schema).
  - **Cloudflare Observability (`learn-mcp-step-18`, Production):** `166` Success, `3` Errors (matching the `3` intentional `ord_foreign_999999` lookups).

## Practice

Practice: [TODO: answer Step 18 practice questions without AI and paste the Practice: 1 X, ... line here]

## Reflection

- What I learned: Separating staging and production in one typed `cloudflare.config.ts` (`--mode staging` vs `--mode production`) with isolated D1, KV, Queues, Hyperdrive, Neon branches, and Dashboard secrets makes releases predictable, and a live practice rollback (`08938f33` -> `b647c88e` -> `08938f33`) proves recovery takes seconds.
- What was hard, and how I got past it: Staying within `second-account`'s `10` Hyperdrive and `stockroom-mcp-2`'s `10` Neon branch free caps without deleting ungraded steps (`14`–`17`), which I solved with a shared-only 2-environment plan (`10/10` Hyperdrive, `9/10` Neon branches) and verifying every tool, widget, and cross-tenant refusal live in both Claude and ChatGPT (`166` successes, `3` intentional `ord_foreign_999999` errors).
- What I will learn next on my own: Composing multi-block generative UI dashboards with runtime layout selection in Step 19 while planning free-tier account/cleanup headroom ahead of Step 20 billing.
