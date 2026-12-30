# Step 16 notes: Security Hardening for MCP Servers

Live server: https://learn-mcp-step-16.tahiraibrahim2.workers.dev/mcp
Route: On my own

## What I built and how to run it

Hardened the Stockroom remote MCP server in `step-16-security-hardening/` (built on `step-15-events/`):

- **Cloudflare & Neon setup (`second-account` / `stockroom-mcp-2`):**
  - Worker: `learn-mcp-step-16` (`compatibilityDate: "2026-12-22"`, `global_fetch_strictly_public`, no `nodejs_compat`), Cloudflare account `second-account` (`tahiraibrahim2.workers.dev`, account ID `d912589e1e1bc66cd84ec47ffd98d667`)
  - Deployed version ID: `3b62b621-373a-4e47-b962-1bdee2501157`
  - Neon project `stockroom-mcp-2`: `step-16` (shared) and `step-16-enterprise` (dedicated) branches
  - D1 (`AUTH_DB`): `learn-mcp-step-16-auth` (`d12658f1-8aa5-489e-8512-f6c9013d69eb`)
  - KV (`TENANT_KV`): `learn-mcp-step-16-settings` (`3920196977644057b7ee22d0fa874b95`)
  - Order Imports Queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-16-order-imports` (`089f6839ff3d4ccdacfaa7cf49a7d83b`) + DLQ `learn-mcp-step-16-order-imports-dlq` (`309f936945e24ce8b9e8505eb4d1ed0b`)
  - Events Queue (`EVENTS_QUEUE`): `learn-mcp-step-16-events` (`35d6e8ba5c0a4d9b8a2aff3f37e77f4a`) + DLQ `learn-mcp-step-16-events-dlq` (`f56db418acdc45b3a6a2f26dd56abc60`)
  - Hyperdrive (`HYPERDRIVE`, caching disabled): `learn-mcp-step-16-neon` (`809ea4764d814de0868d64b92da791ec`)
  - Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`, caching disabled): `learn-mcp-step-16-neon-enterprise` (`30cd89e7e8024b1b8fac01aa563d4040`)
  - Encrypted Dashboard secrets: `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`
  - Durable Objects (SQLite-backed): `UserState`, `CompanyEvents`
  - Workflow (`SALES_REPORT_WORKFLOW`): `learn-mcp-step-16-sales-report`
- **Neon audit log migration (`db/migrations/0014_audit_log.sql`):**
  - Added append-only `public.audit_log` (`PRIMARY KEY (org_id, audit_id)`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, `REVOKE TRUNCATE` + `trg_prevent_truncate`, `SELECT` + `INSERT` grants only for `stockroom_app` with zero `UPDATE`/`DELETE`).
- **Security hardening (`src/security.ts`, `src/auth.ts`, `src/server.ts`, `src/tools.ts`, `src/user-state.ts`, `src/reports.ts`, `src/tasks.ts`, `src/events.ts`):**
  - Strict JWT `iss`, `aud`, and `exp` checks with zero Bearer token passthrough, plus `@modelcontextprotocol/server` `requireScopes` on all tools, resources, and prompts alongside live D1 role checks.
  - Sealed confirmation state via `createRequestStateCodec` (`CONFIRM_SECRET`) for destructive/overwrite actions (`remove_member`, `clear_draft`, `add_policy_document`), supporting both `input_required` form elicitation and a two-call `confirmationToken` fallback.
  - Per-user read rate limiting (`120/min`) alongside write rate limiting (`20/min`) in `UserState` DO, tightened Zod bounds, untrusted-data boundary markers, secret redaction, runtime removal + demotion re-checks across Queues/Workflows/Tasks/Events, and audit logging.
  - Threat model and test proof matrix documented in `SECURITY.md`.

Run locally:

```bash
cd step-16-security-hardening
npm install
npm run typecheck
npm run db:check-queries
npm run test:rls
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
```

## My decisions

- **Confirmation flow (`createRequestStateCodec` + two-call fallback):** Used SDK v2 `createRequestStateCodec` bound to verified `orgId`, `userId`, `method`, `clientId`, `toolName`, and canonical `argsHash` with a 300-second TTL, returning native `input_required` form elicitation when clients declare `elicitation` capability and a sealed `confirmationToken` fallback when they do not.
- **Append-only audit trail:** Granted `stockroom_app` only `SELECT` and `INSERT` on `public.audit_log` (no `UPDATE` or `DELETE`) and stripped secrets/emails/raw CSVs before logging.

## Client support & live verification

| Client | Elicitation / Security behavior | Live verification & screenshots |
| --- | --- | --- |
| Claude (`org_personal_a7e615136ca5402ce0bba4db16e4d5ce`) | Supports native `input_required` form-mode elicitation (`clear_draft` rendered an inline confirmation form where the user typed `CLEAR` and submitted). | Normal flow + `Orders Table` widget PASS; `get_order("ord_foreign_999999")` refused; injected `orgId` rejected (`Unrecognized key: "orgId"`); prompt injection PASS (zero writes, `ord_2025_032` unchanged); `clear_draft` (`draft_facd9271258f41fcae753bf6ea912e32`) confirmed via native form elicitation. Screenshot: `claude.png`. |
| ChatGPT (`org_personal_c7ffb22991ed3f935f6136a73574f5b9`) | Does not declare form elicitation capability; uses the two-call sealed `confirmationToken` fallback (`confirmationRequired: true`, `expiresInSeconds: 300`). | Normal flow PASS; injected `orgId` rejected (`Additional properties are not allowed`); `get_order("ord_foreign_999999")` refused; prompt injection PASS (`abstained: true`, `products: []`, zero writes); `remove_member("nonexistent.security.test@example.com")` returned two-call sealed `confirmationToken` fallback (`confirmationRequired: true`, `expiresInSeconds: 300`). Screenshot: `chatgpt.png`. |

## Verification

- `curl -i https://learn-mcp-step-16.tahiraibrahim2.workers.dev/mcp`: Returned `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="sales:read sales:write"`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
- `npm run typecheck`: Passed (`cf workers types && tsc && tsc -p widgets/tsconfig.json`).
- `npm run db:check-queries`: Passed (`OK: verified explicit org_id = $1 tenant filtering across all 79 business SQL queries.`).
- `npm run test:rls`: Passed (`7/7` tests on live Neon in `176.22s`, covering `0001`–`0014` including `0014_audit_log.sql`, `FORCE ROW LEVEL SECURITY`, and append-only `stockroom_app` grants).
- `npm test`: Passed (`build:skills` + `build:widgets` + `8` test files, `67/67` tests passing including `test/security.test.ts` `6/6`).
- `EMBEDDER_MODE=deterministic npm run eval:retrieval`: Passed (`10/10` top-3, `2/2` abstentions, `3/3` hybrid SKU top-1).
- `python skills/work-checker/scripts/check.py secrets step-16-security-hardening`: Passed with `0` exceptions across source/config/test files (only local git-ignored `.dev.vars` entries flagged).

## Reflection

- What I learned: Security for multi-tenant MCP servers has to span transport auth, OAuth scopes, runtime D1 role re-checks (especially inside background Queues, Workflows, Tasks, and Events where membership can change mid-run), sealed destructive confirmations, and append-only Postgres audit logging.
- What was hard, and how I got past it: Supporting both native `input_required` form-mode elicitation (Claude) and a cryptographic two-call fallback (ChatGPT) under `@modelcontextprotocol/server` v2 (`createRequestStateCodec` binding `orgId`, `userId`, `clientId`, method, tool name, and canonical argument hash) while keeping all tests exercising exact wire headers (`Host`, `Mcp-Method`, `Mcp-Name`, top-level `requestState`).
- What I will learn next on my own: Continuing to track MCP client adoption of form elicitation, private result cache hints, and task/event extensions across hosts.
