# Architecture & Enforced Boundaries (`learn-mcp-step-18`)

When coding agents write most changes, nobody can review every line in isolation. This document defines the architectural boundaries that keep multi-tenancy, security, and maintainability intact—and pairs with [`scripts/check-architecture.sh`](scripts/check-architecture.sh), which CI runs on every push.

> **Governance rule:** Never change a rule in `ARCHITECTURE.md` and the code it governs in the same commit. Any relaxation of `scripts/check-architecture.sh` requires explicit human review.

## 1. Module Responsibilities

| Module / Folder | Role | Allowed Dependencies |
| --- | --- | --- |
| `src/index.ts` | Worker HTTP `/mcp`, OAuth/CIMD routes, and Queue dispatch | `auth`, `auth-pages`, `db`, `events`, `imports`, `server`, `tenant` |
| `src/auth.ts`, `src/auth-pages.ts`, `src/org-service.ts` | Better Auth OAuth 2.1, D1 sign-in & live membership/role checks | `D1 (AUTH_DB)`, `tenant`, `security` |
| `src/tenant.ts` | Verified `TenantContext`, `AsyncLocalStorage`, `tenantKey`, `tenantObjectName`, `TenantEnvelope`, scope/role predicates | `observability` (trace ID propagation only) |
| `src/db.ts` | Sole Neon Postgres driver (`pg`) owner, Hyperdrive tier router, transaction + `set_config('app.tenant_id', $1, true)` boundary | `pg`, `tenant`, `observability` |
| `src/sales.ts`, `src/retrieval.ts`, `src/embeddings.ts` | Pure parameterized SQL queries, business rules, Workers AI embeddings | `SqlExecutor` type from `db.ts` (never `pg` directly) |
| `src/tools.ts`, `src/server.ts`, `src/tasks.ts`, `src/events.ts`, `src/skills.ts` | MCP tools, resources, prompts, tasks, events, skills | `TenantRouter` (`salesDb.forTenant`), `sales`, `security`, `tenant`, `widgets` |
| `src/user-state.ts`, `src/company-events.ts` | SQLite-backed Durable Objects for per-user drafts/rate limits and company events | `tenantObjectName` / `tenantCompanyObjectName` from `tenant.ts` |
| `src/imports.ts`, `src/reports.ts` | Queue consumers & `SalesReportWorkflow` with runtime D1 re-checks | `db` (`createTenantRouter`), `tenant`, `sales`, `observability` |
| `src/security.ts`, `src/observability.ts` | Secret redaction, HMAC confirmation codecs, audit logging, structured JSON logs & spans | `security`, `tenant` |
| `widgets/` | Self-contained React MCP Apps UI bundles (`ui://`) | `@modelcontextprotocol/ext-apps`, React (zero server imports, zero external URLs) |

## 2. Enforced Boundaries (Checked by `scripts/check-architecture.sh`)

1. **Rule A1 — Single Postgres Driver & Transaction Owner (`src/db.ts`):**
   Only `src/db.ts` may import `pg`, `postgres`, or `@neondatabase/serverless`, and only `src/db.ts` may execute `set_config('app.tenant_id', ...)` inside Worker source (`src/`). Tools, resources, widgets, and domain modules receive a scoped `SqlExecutor` exclusively inside `salesDb.forTenant(caller, tx => ...)`.
2. **Rule A2 — Tenant Key & Durable Object Naming (`src/tenant.ts`):**
   KV cache keys and Durable Object instance names must be constructed through `tenantKey()`, `tenantObjectName()`, or `tenantCompanyObjectName()` in `src/tenant.ts`. Direct `idFromName()` calls are restricted to `src/user-state.ts` and `src/company-events.ts`, and direct `TENANT_KV` calls are restricted to `src/tools.ts` (using `tenantKey()`).
3. **Rule A3 — No Tenant or User Identity in Tool Input Schemas:**
   MCP tool input schemas (`src/tools.ts`, `src/tasks.ts`, `src/events.ts`, `src/skills.ts`, `src/server.ts`) must never accept `orgId`, `org_id`, `companyId`, `company_id`, `tenantId`, `tenant_id`, `organizationId`, `userId`, or `user_id`. Identity always comes from the verified JWT + live D1 `TenantContext`.
4. **Rule A4 — Restricted Secret Access (`src/auth.ts`, `src/security.ts`):**
   `BETTER_AUTH_SECRET` and `CONFIRM_SECRET` may only be read in `src/auth.ts`, `src/security.ts`, and `src/env.d.ts` (type declarations). Tools, domain logic, and widgets must never touch raw signing secrets.
5. **Rule A5 — Widget Sandbox & Bundle Isolation (`widgets/`):**
   Files under `widgets/` must never import from `../src/`, reference server bindings (`AUTH_DB`, `TENANT_KV`, `HYPERDRIVE`, `BETTER_AUTH_SECRET`, `CONFIRM_SECRET`), or hardcode external `https://` / `http://` network fetches.
6. **Rule A6 — Legacy / Spec Hygiene:**
   No `McpAgent`, no `@modelcontextprotocol/sdk` (v1), and no `wrangler` config/dependency.

## 3. What Static Checks Cannot Catch

`scripts/check-architecture.sh` is a fast, deterministic grep/pattern guard—not a full compiler or runtime verifier. It cannot catch:

- **Indirect or dynamic escapes** (e.g. `env["CONFIRM_" + "SECRET"]` or re-exporting `pg` through an unallowed barrel file).
- **SQL correctness or missing `WHERE org_id = $1`** inside multi-line queries (verified instead by `npm run db:check-queries` and `npm run test:rls`).
- **Runtime authorization or mid-run demotion bugs** (verified by `test/security.test.ts`, `test/tenancy/tenancy.test.ts`, and `test/isolation-e2e.test.ts`).
- **Model tool-choice regressions or business-logic errors** (verified by `evals/` and `verification/oracle.md`).
