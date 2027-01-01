# Release & Rollback Checklist (`RELEASE.md`)

Run this checklist for every staging promotion and production release of `learn-mcp-step-18`.

## 1. Versioning & Changelog

- Record the release tag / commit SHA, `package.json` version, Worker version ID (from `cf deploy` / `npx cf workers versions list`), and summary of changes in `NOTES.md`.
- Keep database migrations **backward-compatible** across at least one release window so an immediate rollback never breaks on newly migrated columns or tables.

### Changelog

- **`v1.0.0` (Step 18 initial release — active production version `08938f33`):** Multi-environment `cloudflare.config.ts` (`staging` and `production` modes), CI/CD staging eval gate + manual production gate (`.github/workflows/step-18-ci.yml`), `plan.md`, `REVIEW.md`, `TEST_PLAN.md`, `RELEASE.md`, and verified live cross-client + rollback proof.

## 2. Pre-Production Gate (Staging)

1. Confirm `.github/workflows/step-18-ci.yml` `verify` and `deploy-staging` jobs pass for the release commit (local equivalent verified: `typecheck`, `db:check-queries`, `check-architecture.sh`, `npm test` `68/68`, `eval:retrieval`, `verify:oracle`, `test:rls` `7/7`).
2. Confirm D1 (`npm run auth:migrate:staging`) and Neon (`step-18-staging`) migrations are up to date (verified).
3. Re-run `npm run verify:oracle` and the Level 3 browser check on **staging** (`https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev/mcp`) and update [`VERIFICATION.md`](VERIFICATION.md) with the release evidence.
4. Walk through [`REVIEW.md`](REVIEW.md); resolve all `blocking` findings before approving the `production` job.

## 3. Gradual Rollout & Production Deploy

1. Ensure production D1 (`npm run auth:migrate:prod`) and Neon (`step-18` branch) migrations are applied first, and production secrets (`BETTER_AUTH_SECRET`, `CONFIRM_SECRET`) are set on both staging and production (done via Cloudflare Dashboard).
2. Approve the `production` environment in GitHub Actions so CI runs `cf deploy --prebuilt --mode production` using the exact prebuilt artifact from the staging-verified commit (never rebuild from an unapproved newer commit).
3. If using Cloudflare gradual rollouts (`npx cf workers versions upload` / `npx cf workers deployments create`), shift traffic in stages (e.g., `10%` → `50%` → `100%`) while watching error counts and `mcp.tool.call` logs between steps.

## 4. Post-Deploy Smoke Test (Within 1 Minute)

Verified on both staging (`https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev/mcp`) and production (`https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp`):

```bash
# 1. Confirm unauthenticated /mcp returns 401 with OAuth resource metadata
curl -i -X POST https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
# Observed: HTTP 401 Unauthorized, WWW-Authenticate, Cache-Control: no-store

# 2. Confirm fake Bearer token is rejected with 401
curl -i -X POST https://learn-mcp-step-18.tahiraibrahim2.workers.dev/mcp \
  -H "Authorization: Bearer not-a-real-token" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# 3. Run work-checker live probe + one authenticated read call as a test user
python ../skills/work-checker/scripts/check.py stepcheck . --live
```

Then execute one read-only tool call (`find_products` or `list_orders`) as a signed-in test user in Claude or ChatGPT to confirm OAuth, Hyperdrive, and Neon end-to-end.

## 5. What to Watch in Logs & Traces After Release

```bash
# Stream live production logs during and right after rollout
npx cf observability tail --worker learn-mcp-step-18

# Query recent structured tool calls and span errors
npx cf o11y telemetry query --worker learn-mcp-step-18 --limit 50
npx cf o11y telemetry query --worker learn-mcp-step-18 --search "neon.transaction"
```

Watch specifically for:
- Unexpected spikes in `result: "error"` (Worker/DB/Hyperdrive faults) vs. expected `tool_error` (business refusals).
- Missing or failing `neon.transaction` spans (cold branch, bad Hyperdrive config, or unapplied Neon migration).
- Queue backlog or DLQ deliveries (`learn-mcp-step-18-order-imports-dlq`, `learn-mcp-step-18-events-dlq`) via `npx cf queues metrics get <queue-id>`.
- Auth `401` spikes caused by `BETTER_AUTH_URL` mismatch or rotated secrets.

## 6. Rollback Procedure & Practice Rollback Log

If error rate spikes, OAuth breaks, or a regression reaches production:

1. **Rollback immediately to the previous known-good version (do not wait for a hotfix PR):**
   ```bash
   # List recent Worker versions and deployments
   npx cf workers versions list --worker learn-mcp-step-18
   npx cf workers deployments list --worker learn-mcp-step-18

   # Roll back to the previous known-good version ID
   npx cf workers deployments rollback --worker learn-mcp-step-18 --version-id <PREVIOUS_VERSION_ID>
   ```
   *(If your installed `cf` subcommand differs, run `npx cf cli search "rollback"` to confirm the exact flag syntax before executing.)*
2. **Re-run the Step 4 smoke test** (`curl` `401` + `WWW-Authenticate` + authenticated read call) and check `npx cf observability tail --worker learn-mcp-step-18`.
3. **Do NOT roll back Neon data destructively** if orders were written since release; keep additive migrations backward-compatible and repair/reconcile affected rows afterward.
4. **Communicate & record:** Notify Stockroom stakeholders, create a fix PR through staging, and record the practice rollback version IDs and verification output in `NOTES.md`.

### Executed Production Rollout & Practice Rollback Record (`2027-01-01`)

| Stage | Version ID | Outcome / Verification |
| --- | --- | --- |
| Initial CLI deploy | `7e7193f1-12e7-4b81-9085-3899634ddb02` | Deployed `learn-mcp-step-18` to `tahiraibrahim2.workers.dev` |
| Secret addition (`BETTER_AUTH_SECRET`) | `b647c88e` | Dashboard secret binding rollout |
| Secret addition (`CONFIRM_SECRET`) | `08938f33` | Active production version (`0%` error rate, `29.22 ms` median CPU) |
| Practice rollback | `08938f33` → `b647c88e` | Verified live `curl -i` returned `401 Unauthorized` + `WWW-Authenticate` + `Cache-Control: no-store` |
| Re-promotion to active | `b647c88e` → `08938f33` | Promoted `08938f33` back to `100%` active traffic; verified `166` Success / `3` intentional `ord_foreign_999999` Errors in Cloudflare Observability |
