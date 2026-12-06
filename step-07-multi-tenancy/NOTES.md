# Step 07 Notes: Multi-Tenant MCP Servers and Databases

**Live MCP URL:** `https://learn-mcp-step-07.tahiraibrahim.workers.dev/mcp`

**Done when:** One deployed `learn-mcp-step-07` Worker routes shared-tier companies to the shared Neon `step-07` branch with forced RLS and dedicated-tier enterprise companies to their own Neon database via `TenantRouter`, caches per-company settings in KV under `org:<orgId>:settings`, enforces live D1 admin/member checks (including immediate `remove_member` revocation and verified-email `/accept-invitation`), and passes all `test/tenancy/` cross-tenant isolation tests, `db:check-queries`, and live Claude/ChatGPT verification.

---

## Architecture Summary

- **Tenant Resolution (`src/tenant.ts`, `src/auth.ts`)**: Every `/mcp` request verifies the OAuth 2.1 Bearer JWT (`sub`, `org_id`, `scope`), re-checks live membership and role in D1 (`member`), and resolves the company's isolation tier and Hyperdrive binding from D1 `tenants` (`0002_tenants.sql`).
- **Tenant Helpers (`src/tenant.ts`)**: `tenantKey(ctx, ...parts)` (`org:<orgId>:...`), `tenantObjectName(ctx, ...parts)` (`org:<orgId>:user:<userId>`), and `TenantEnvelope` (`{ orgId, userId, requestId }`) provide uniform tenant scoping for KV now and Durable Objects, Queues, Workflows, Tasks, and Events in Steps 11–15.
- **Tenant Router (`src/db.ts`, `db/migrate-all.ts`)**: Routes `shared` companies through `HYPERDRIVE` and `dedicated` companies through `HYPERDRIVE_ENTERPRISE` (both with query caching OFF and transaction-local `set_config('app.tenant_id', $1, true)`). Tools never inspect `caller.tier`, and `npm run db:migrate:all` applies identical numbered migrations across all tenant databases.
- **Company Settings, Resources & Lifecycle (`src/tools.ts`, `src/server.ts`, `src/org-service.ts`, `src/auth-pages.ts`)**: Exposes 13 strict-schema tools (plus `stockroom://company/settings`, `stockroom://orders/{orderId}`, and `sales_briefing`), caches settings under `org:<orgId>:settings` in `TENANT_KV` backed by `public.company_settings` (`0006_company_settings.sql` with forced RLS), enforces admin checks live from D1, and limits `/accept-invitation` to signed-in users with matching verified emails.
- **Enterprise SSO Readiness**: See [TENANCY.md](./TENANCY.md) for how dedicated-tier companies pair with `@better-auth/sso` (OIDC/SAML mapped to `organization`) without changing MCP tool contracts.

## Live & Automated Verification

- **Deployed Worker (`https://learn-mcp-step-07.tahiraibrahim.workers.dev/mcp`):**
  - **Claude (Company 1 — `Alpha Distributors's Company`):** Verified live with `PKR` company settings and seeded sales orders on the shared `HYPERDRIVE` binding ([claude.png](./claude.png)).
  - **ChatGPT (Company 2 — `Beta Retail's Company`):** Verified live with isolated `USD` company settings, isolated `TENANT_KV` cache, empty order list, and cross-tenant `get_order` refusal ([chatgpt.png](./chatgpt.png)).
- **Local Automated Checks:** `npm run typecheck`, `npm run db:check-queries`, and `npm test` pass (`21/21` across [test/tenancy/tenancy.test.ts](./test/tenancy/tenancy.test.ts) and [test/server.test.ts](./test/server.test.ts)); see [TENANCY.md](./TENANCY.md#5-cross-tenant-test-results) for detailed coverage.

---

## Reflection

- **What I learned:** Resolving one `TenantContext` from the verified token plus live D1 membership and `tenants` routing let me support both shared forced-RLS tenancy (`HYPERDRIVE`) and dedicated enterprise databases (`HYPERDRIVE_ENTERPRISE`) behind `TenantRouter` without changing a single tool handler.
- **What was hard and how I got past it:** Getting pooled Postgres and caching safe meant configuring `stockroom_app` (`NOBYPASSRLS`) with query caching disabled on both Hyperdrive bindings, binding `app.tenant_id` transaction-locally, and proving end-to-end isolation live between `Alpha Distributors's Company` in Claude (`PKR`, seeded orders) and `Beta Retail's Company` in ChatGPT (`USD`, empty orders, cross-tenant `get_order` refused).
- **What I will learn next:** Next, I will learn how to extend this multi-tenant `TenantRouter`, KV namespace pattern, and `TenantEnvelope` contract to pgvector semantic search, Durable Objects, Queues, and enterprise OIDC SSO in Steps 08–15.
