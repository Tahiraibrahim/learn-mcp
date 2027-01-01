# Step 18 Production & Staging Plan (`plan.md`)

> Approved architecture and resource-budget plan for `step-18-deploy-and-test/` before cloud provisioning or deployment.

## 1. Environments & Mode Switch (`cloudflare.config.ts`)

`cloudflare.config.ts` uses `defineConfig(({ mode }) => ...)` so one typed configuration produces completely isolated **dev/test**, **staging**, and **production** environments:

| Setting / Binding | Local / Test (`default`) | Staging (`--mode staging`) | Production (`--mode production`) |
| --- | --- | --- | --- |
| **Worker name** | `learn-mcp-step-18` | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| **`BETTER_AUTH_URL`** | `http://localhost:8787` | `https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev` | `https://learn-mcp-step-18.tahiraibrahim2.workers.dev` |
| **Custom domain** | N/A | `*.workers.dev` (`$0` route) | `*.workers.dev` (`$0` route; optional `domains: [...]` if a domain is attached later) |
| **D1 (`AUTH_DB`)** | Local Miniflare D1 | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| **KV (`TENANT_KV`)** | Local Miniflare KV | `learn-mcp-step-18-staging-settings` | `learn-mcp-step-18-settings` |
| **Hyperdrive (`HYPERDRIVE`)** | Local `.dev.vars` / Miniflare mock | `learn-mcp-step-18-staging-neon` (`caching: disabled`) | `learn-mcp-step-18-neon` (`caching: disabled`) |
| **Neon branch (`stockroom-mcp-2`)** | Local test override | `step-18-staging` (forked from `step-17`) | `step-18` (forked from `step-17`) |
| **Durable Objects** | `UserState`, `CompanyEvents` (SQLite) | `UserState`, `CompanyEvents` on `learn-mcp-step-18-staging` | `UserState`, `CompanyEvents` on `learn-mcp-step-18` |
| **Order Imports Queue + DLQ** | `learn-mcp-step-18-order-imports` (+ `-dlq`) | `learn-mcp-step-18-staging-order-imports` (+ `-dlq`) | `learn-mcp-step-18-order-imports` (+ `-dlq`) |
| **Events Queue + DLQ** | `learn-mcp-step-18-events` (+ `-dlq`) | `learn-mcp-step-18-staging-events` (+ `-dlq`) | `learn-mcp-step-18-events` (+ `-dlq`) |
| **Workflow (`SALES_REPORT_WORKFLOW`)** | `learn-mcp-step-18-sales-report` | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| **Workers AI (`AI`)** | Deterministic test embedder / binding | `bindings.ai()` (`@cf/baai/bge-m3`) | `bindings.ai()` (`@cf/baai/bge-m3`) |
| **Observability** | Enabled | Enabled (`observability: { enabled: true }`) | Enabled (`observability: { enabled: true }`) |

### Custom Domain Note (`$0` Free Route)

Per [docs/classes/class-12.md](../docs/classes/class-12.md) and [docs/quratulain-zero-cost-ai-workflow.md](../docs/quratulain-zero-cost-ai-workflow.md), a purchased custom domain is optional for Step 18. Both staging and production run on `*.workers.dev` with full TLS and OAuth 2.1 metadata support; if a Cloudflare-managed domain is purchased later, add `domains: ["mcp.stockroom.example.com"]` only to the `production` config block.

## 2. Cloudflare & Neon Resource Budget Plan (Free-Tier Safe)

Baseline before Step 18 (without deleting any ungraded steps):
- Cloudflare `second-account`: **4 / 10 D1**, **8 / 10 Hyperdrive** (only **2** Hyperdrive slots remaining)
- Neon `stockroom-mcp-2`: **7 / 10 branches** (only **3** branch slots remaining)

Provisioning both shared and dedicated enterprise Hyperdrive/Neon pairs for both environments (4 branches + 4 Hyperdrive configs) would exceed both caps (`12/10` Hyperdrive, `11/10` Neon branches). Therefore Step 18 uses the **budget-safe shared-only × 2 environments** design:

1. **Staging:** 1 D1 (`learn-mcp-step-18-staging-auth`), 1 KV, 1 Neon branch (`step-18-staging`), 1 Hyperdrive (`learn-mcp-step-18-staging-neon`), dedicated DOs/Queues/Workflow.
2. **Production:** 1 D1 (`learn-mcp-step-18-auth`), 1 KV, 1 Neon branch (`step-18`), 1 Hyperdrive (`learn-mcp-step-18-neon`), dedicated DOs/Queues/Workflow.
3. **Enterprise tier handling:** Live `HYPERDRIVE_ENTERPRISE` configs are omitted from staging and production `cloudflare.config.ts` modes so Step 18 lands at **6 / 10 D1**, **10 / 10 Hyperdrive**, and **9 / 10 Neon branches**. `HYPERDRIVE_ENTERPRISE` remains optional in `src/db.ts` (`HyperdriveConfigEnv`) and dedicated-tier routing stays tested in `test/tenancy/tenancy.test.ts`.
4. **Steps 19–21 forward plan:** Since `second-account` reaches `10/10` Hyperdrive after Step 18, Steps 19–21 will either use a new free Cloudflare account + Neon project or clean up *already-graded* steps per `docs/costs-and-cleanup.md`.

## 3. Secrets & Migrations Plan

- **Secrets (never committed, set per environment via CLI):**
  - Staging: `npx cf workers secrets update BETTER_AUTH_SECRET --mode staging`, `CONFIRM_SECRET --mode staging` (and optional `WEBHOOK_SIGNING_SECRET --mode staging`).
  - Production: independent random values via `--mode production` so staging tokens/confirmations are never accepted by production.
- **Database migrations:**
  - D1 auth tables (`migrations/0001_better_auth.sql`, `0002_tenants.sql`) applied independently via `npm run auth:migrate:staging` and `npm run auth:migrate:prod`.
  - Neon business tables (`db/migrations/0001`–`0014`), `npm run embed`, and `npm run db:seed-company` applied independently to `step-18-staging` and `step-18`.

## 4. CI/CD, Verification Gate & Rollback

1. **Every push / PR (`.github/workflows/step-18-ci.yml`):** runs `npm ci`, `npm run typecheck`, `npm run db:check-queries`, `bash scripts/check-architecture.sh`, `npm test`, `EMBEDDER_MODE=deterministic npm run eval:retrieval`, and `npm run verify:oracle`.
2. **Merge to `main`:** builds once (`cf build --mode staging` and `cf build --mode production`), uploads the production build artifact, deploys staging (`cf deploy --prebuilt --mode staging`), and runs `npm run evals` against staging (gracefully skipping if `ANTHROPIC_API_KEY` is unset on the `$0` route, or failing the gate if `EVAL_MIN_PASS_RATE` drops when set).
3. **Pre-production gate:** re-run oracle comparison + browser check on staging, update `VERIFICATION.md` for the commit SHA, complete `REVIEW.md` with zero `blocking` findings, and approve the `production` GitHub environment to run `cf deploy --prebuilt --mode production`.
4. **Post-deploy & rollback:** run `/mcp` 401 + read smoke test, inspect `npx cf o11y telemetry query` / `npx cf observability tail`, and verify rollback via `RELEASE.md`.
