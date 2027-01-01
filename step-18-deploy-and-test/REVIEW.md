# Release Review Rules (`REVIEW.md`)

Every production release of `learn-mcp-step-18` must be reviewed against these rules **before** approving the `production` deployment gate.

## Severity Classification

- **Blocking:** Must be fixed and re-verified before production deploy. Production deployment is forbidden while any blocking finding or required check is unresolved.
- **Important:** Must be fixed or explicitly accepted with documented justification and follow-up owner before release.
- **Minor:** Non-blocking improvement logged for a future release.

## Mandatory Review Checklist

| Rule ID | Check | Severity if Failed | Evidence / How to Verify |
| --- | --- | --- | --- |
| **R1 — Approved Plan Alignment** | Changes match [`plan.md`](plan.md) with no unapproved infrastructure, bindings, or scope creep. If a departure is needed, `plan.md` was revised and approved first. | **Blocking** | `git diff` against `plan.md` |
| **R2 — Environment Isolation** | Staging and production use separate `AUTH_DB`, `TENANT_KV`, `HYPERDRIVE`, Neon branches, Durable Objects, Queue/DLQ names, Workflow names, and runtime secrets. | **Blocking** | [`cloudflare.config.ts`](cloudflare.config.ts) mode switch inspection |
| **R3 — Tenant Isolation & Auth** | `orgId` and `userId` come only from verified OAuth 2.1 JWT + live D1 membership (`getLiveMembership`), never tool input. Cross-tenant suite and RLS tests pass. | **Blocking** | `npm test`, `npm run db:check-queries`, `npm run test:rls` |
| **R4 — Secrets & Git Hygiene** | No `.dev.vars`, API tokens, DB connection strings, or private keys in git; `.dev.vars.example` uses placeholders only. | **Blocking** | `python skills/work-checker/scripts/check.py secrets step-18-deploy-and-test` |
| **R5 — Architecture Boundaries** | `ARCHITECTURE.md` rules `A1`–`A6` pass unchanged (`src/db.ts` sole `pg` owner, `tenant*` helpers, no `orgId` in inputs, restricted secret reads, isolated widgets, no `McpAgent`/v1 SDK/`wrangler`). | **Blocking** | `bash scripts/check-architecture.sh` |
| **R6 — Tool Schemas, Descriptions & Annotations** | All tool schemas use Zod 4 `z.object(...)`, clear model-facing descriptions, accurate `readOnlyHint`/`destructiveHint`/`idempotentHint` annotations, and `cacheScope: "private"` on caller-scoped reads. | **Important** (Blocking if schema/annotation breaks safety or confirmations) | Inspect `src/tools.ts`, `src/tasks.ts`, `src/events.ts`, `src/skills.ts` + eval results |
| **R7 — Verification Evidence Match** | `VERIFICATION.md` reflects the **exact commit SHA** being released, with `npm run verify:oracle` and Level 3 browser checks re-run on **staging**, plus any failures recorded honestly. | **Blocking** | [`VERIFICATION.md`](VERIFICATION.md) + CI run URL |
| **R8 — Rollback Readiness** | No destructive schema drop runs before old Worker compatibility window closes; `RELEASE.md` rollback command and smoke test are ready. | **Blocking** | [`RELEASE.md`](RELEASE.md) + `db/migrations/` review |

## Current Release Review Log

- **Target commit:** `[TODO: fill with release commit SHA before production approval]`
- **Reviewer:** `[TODO]`
- **Findings:**
  - `[TODO: list findings marked Blocking / Important / Minor; confirm 0 unresolved Blocking findings before production deploy]`
