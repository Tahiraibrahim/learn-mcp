# Stockroom Multi-Tenancy Architecture & Decision Record

> **Client context:** Stockroom serves many small distributors on a shared plan and enterprise retailers that require dedicated database isolation and enterprise sign-in—all from one stateless Cloudflare Worker (`learn-mcp-step-07`).

---

## 1. Isolation Model Comparison

| Dimension | Shared Schema + Row-Level Security (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation strength** | Logical isolation inside one Postgres database via composite `(org_id, ...)` keys, `NOBYPASSRLS` connector role, `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK`), and transaction-local `set_config('app.tenant_id', $1, true)`. | Separate Postgres namespace (`tenant_<id>.*`) per company inside one database; queries set `search_path` per transaction. | Physical database isolation per company (separate Neon database/branch or project + dedicated Hyperdrive config). |
| **Cost** | Lowest: one shared Neon database and one Hyperdrive config serve thousands of small tenants. | Moderate: shares one compute/database, though catalog bloat (`pg_class`, `pg_attribute`) grows linearly with tenant count. | Highest: requires a dedicated database and Hyperdrive config per enterprise tenant. |
| **Migrations** | Run numbered SQL migrations once on the shared database. | Must loop migrations across every tenant schema (`N` schemas), risking partial drift if one fails. | Must run numbered SQL migrations across every tenant database (`db:migrate:all`) so schemas never drift. |
| **Noisy neighbours** | Shared compute/IOPS; mitigated with pagination, query limits, and KV caching (`org:<orgId>:...`). | Shared compute/IOPS inside the same Postgres instance; one tenant's heavy query still contends for CPU/connections. | Dedicated compute/project (when isolated per Neon project/branch) eliminates noisy-neighbour contention for enterprise customers. |
| **Backups & restore** | Point-in-time restore affects the entire shared database; per-tenant restore requires filtered export/import. | Per-schema logical dump (`pg_dump -n`) is possible, but PITR still restores the whole database. | Clean per-tenant backup, restore, retention, and offboarding (drop/archive the tenant's database without touching others). |
| **Compliance & enterprise sign-in** | Meets standard SaaS isolation; regulated retailers often ask for physical separation in contracts. | Rarely satisfies strict "dedicated database" audit clauses because data shares the same Postgres catalog and storage. | Satisfies strict contractual/compliance requirements for separate storage and pairs cleanly with per-company OIDC/SAML SSO. |

---

## 2. Stockroom's Decision: Hybrid Tiered Tenancy

Stockroom adopts a **hybrid two-tier model** behind a single `TenantRouter`:

1. **`shared` tier (default for small distributors):**
   - Stored in the shared Neon database (`step-07` branch) reached via the `HYPERDRIVE` binding (query caching **OFF**).
   - Protected by composite `(org_id, ...)` primary/foreign keys, least-privilege `stockroom_app` (`NOBYPASSRLS`, no `DELETE`/`TRUNCATE`/DDL), `FORCE ROW LEVEL SECURITY` on every business and staging table, explicit `WHERE org_id = $1` filters (verified statically by `npm run db:check-queries`), and transaction-local `set_config('app.tenant_id', $1, true)`.
2. **`dedicated` tier (enterprise tier for large retailers):**
   - Routed via D1 `tenants (org_id, tier, database_binding)` to a dedicated Neon database through its own Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`, query caching **OFF**).
   - Applies the **exact same numbered `db/migrations/*.sql`** via `npm run db:migrate:all` (including `0005_roles_and_rls.sql` and `0006_company_settings.sql`), so forced RLS remains active as defence-in-depth even inside a dedicated database.
   - Tool handlers, resources, and prompts never check `caller.tier` or choose a Hyperdrive binding—only `TenantRouter` resolves the connection.

### Supporting Enterprise SSO on the Dedicated Tier
- Better Auth's `@better-auth/sso` plugin maps an enterprise customer's OIDC or SAML identity provider (`organizationId`) directly to their Stockroom `organization`.
- When enterprise staff sign in via their company's IdP, Better Auth links them to that organization (`member` role by default), and `select-organization` / `customAccessTokenClaims` pins their OAuth access token to that `org_id`.
- Step 07 keeps `@better-auth/sso` out of the live auth routes for now; the `tenants` metadata table and `postLogin` org selection already keep the path ready without changing any tool signatures.

---

## 3. Inventory of Every Tenant Data Touchpoint

| Surface | Store / Channel | How `TenantContext` Is Applied |
| --- | --- | --- |
| **HTTP `/mcp` boundary** (`src/auth.ts`) | Better Auth JWT + D1 (`AUTH_DB`) | Verifies JWT `sub` + `org_id`, re-queries D1 `member` + `tenants` on **every** request (`getLiveMembership` + `getTenantRouting`), binds `{ orgId, userId, orgName, role, tier, databaseBinding, scopes }` via `AsyncLocalStorage`. |
| **Sales tools** (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order`) | Neon (`HYPERDRIVE` / `HYPERDRIVE_ENTERPRISE`) | Every input uses `z.strictObject` (rejects `orgId`/`userId`). Queries run exclusively through `tenantRouter.forTenant(caller, fn)` which sets `app.tenant_id` per transaction and filters `WHERE org_id = $1`. |
| **Company tools** (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `list_company_members`) | D1 (`AUTH_DB`), Neon (`company_settings`), KV (`TENANT_KV`) | `list_my_companies` reads only `caller.userId` memberships; admin tools enforce live `isCompanyAdmin(caller.role)` (returning 403-style errors for `member`). Settings cache uses `tenantKey(caller, "settings")`. |
| **MCP Resources** (`stockroom://company/settings`, `stockroom://orders/{orderId}`) | KV + Neon | Registered per-request with `caller` from `AsyncLocalStorage`; both set `cacheHint: { ttlMs: 0, cacheScope: "private" }`. `orders/{orderId}` runs inside `tenantRouter.forTenant(caller, ...)` and rejects foreign or missing IDs identically. |
| **MCP Prompts** (`sales_briefing`) | Tenant context only | Bound to `caller.orgName` / `caller.role` (`argsSchema` uses `z.strictObject`); accepts no `orgId` or `userId` arguments. |
| **Workers KV** (`TENANT_KV`) | Cloudflare KV | All keys built with `tenantKey(ctx, ...parts)` → `org:<orgId>:settings`. Never uses bare keys like `settings`. |
| **Logs & Errors** | Worker logs / MCP errors | Never log connection strings, tokens, or cross-tenant IDs. Missing vs. cross-tenant IDs return identical recoverable errors. |
| **Future Steps (8–20)** | Durable Objects, Queues, Workflows, Tasks, Events | Standardized on `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx)`, and `TenantEnvelope` (`{ orgId, userId, requestId }`). |

---

## 4. Company Lifecycle & Invitation Constraints

- **No `switch_company` tool:** A token is pinned to one `org_id` when the user connects (`select-organization` → `consent`). Users who belong to multiple companies run `list_my_companies` and reconnect their MCP client to switch companies.
- **Immediate revocation:** Because `authenticateMcpRequest()` re-reads D1 `member` on every `/mcp` call, `remove_member` or a role demotion takes effect on the **very next tool call**, without waiting for JWT expiry.
- **No-email invitation constraint:** This Worker sends no outbound email. `invite_member` (admin-only) creates the pending `invitation` record through Better Auth's adapter inside the admin's verified `TenantContext` and returns an `/accept-invitation?id=<invitationId>` URL. `/accept-invitation` requires an active signed-in browser session and accepts the invitation **only** when the signed-in user's email matches `invitation.email` **and** `user.emailVerified` is true (or verified via account sign-in/verification record—explicitly enforced before inserting `member`).

---

## 5. Cross-Tenant Test Results

### Local Phase 2 Verification (Miniflare + Static Checks)
- **`npm run typecheck`** (`wrangler types && tsc`): **PASS** (0 errors; generated types for `AUTH_DB`, `TENANT_KV`, `HYPERDRIVE`, and `HYPERDRIVE_ENTERPRISE`).
- **`npm run db:check-queries`**: **PASS** (verified explicit `org_id = $1` tenant filtering across all 30 business SQL queries, including `get_order`, `get_company_settings`, and `update_company_settings`).
- **`npm run test:rls` (Static Checks)**: **PASS** (static checks pass — verified all 30 queries filter `org_id = $1`, planted missing-`WHERE` query rejection, and `0006_company_settings.sql` inclusion in `listNumberedMigrations()`; live Neon checks remain skipped until Phase 3 provisions Neon credentials).
- **`npm test`** (`vitest run` in `@cloudflare/vitest-plugin` Miniflare Workers runtime): **PASS** (2 test files, 21/21 tests):
  - `test/server.test.ts` (17/17): OAuth 2.1 + D1 live membership/role enforcement, 13 strict-schema tools, cursor pagination, transactional `create_order` + rollback, migration invariants (`0001`–`0006`).
  - `test/tenancy/tenancy.test.ts` (4/4):
    - `tenantKey`, `tenantObjectName`, `tenantCompanyObjectName`, and `TenantEnvelope` fail-closed validation.
    - `resolveHyperdriveBindingForTenant` routes `shared` → `HYPERDRIVE` and `dedicated` → `HYPERDRIVE_ENTERPRISE` (rejects both `dedicated` on `HYPERDRIVE` and `shared` on `HYPERDRIVE_ENTERPRISE`).
    - `setTenantRouting` rejects mismatched `(tier, databaseBinding)` pairs before writing to D1 `tenants`.
    - End-to-end cross-tenant matrix with Company A (`shared`) vs. Company B (`dedicated`): every sales/org tool (`describe_schema`, `answer_business_question`, `compare_designs`, `get_sales_summary`, `list_orders`, `get_order`, `create_order`, `list_company_members`, `list_my_companies`), guessed order IDs & foreign customer IDs, cross-tenant `stockroom://orders/{orderId}` and `stockroom://company/settings` resources, `sales_briefing` prompt args, KV cache isolation + invalidation under `org:<orgId>:settings`, planted missing-`WHERE` bug detection + RLS fallback, unauthorized org switching, `orgId`/`org_id`/`userId`/`user_id` tool-input rejection, `invite_member` + cross-origin CSRF rejection + unverified/wrong-email rejection + verified-email `/accept-invitation`, live role promotion & demotion across all 4 admin tools (`update_company_settings`, `invite_member`, `remove_member`, `list_company_members`) on a reused token, and immediate 403 revocation after `remove_member`.

### Real-Neon Phase 3 Verification
- **`npm run test:rls` (Live Neon Matrix)**: _Pending Phase 3 provisioning of Neon `step-07` and `step-07-enterprise` databases._

