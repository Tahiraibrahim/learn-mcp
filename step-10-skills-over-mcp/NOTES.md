# Step 10 Notes: Skills over MCP

**Live MCP URL:** `https://learn-mcp-step-10.tahiraibrahim.workers.dev/mcp`

**Milestone 3 Defence Video:** https://youtu.be/XeMSl7ts-6s

---

## What Was Built

- **Skills over MCP (`@modelcontextprotocol/server/ext/skills`):** Attached `SkillsExtension` in `src/server.ts` (`src/skills.ts`) exposing `skills/list`, `skills/get`, and `skill://` `resources/read` with `cacheHint: { ttlMs: 0, cacheScope: "private" }` and `strict: true`.
- **Shared `monthly-sales-review` skill (`skills/monthly-sales-review/SKILL.md`):** Bundled at build time via `scripts/build-skills.mjs` (`src/skills/generated/shared-skills.ts`) with zero company data, guiding the model to inspect company reporting context (`get_company_settings`), query `get_sales_summary` (Sales Chart widget) and `list_orders` (Orders Table widget), and produce a narrative summary with recommendations.
- **Per-company `company-playbook` skill & Neon persistence (`db/migrations/0008_company_playbooks.sql`):** Stores per-tenant `sales_targets`, `product_terms`, and `sign_off_steps` in `public.company_playbooks` with `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK` on `app.tenant_id`), `trg_prevent_truncate`, and least-privilege `stockroom_app` grants (`NOBYPASSRLS`, `SELECT, INSERT, UPDATE`, zero `DELETE`).
- **Admin-only `update_company_playbook` tool (`src/tools.ts`):** Validates inputs with `z.strictObject` (`1..1000` chars per field), checks `sales:write` and live `isCompanyAdmin(caller.role)` from D1, and persists plain data to Neon for `caller.orgId`.
- **Prompt-injection & cache-isolation boundaries:** `renderCompanyPlaybookSkill` renders admin-supplied fields strictly inside Markdown blockquotes (`formatQuotedPlaybookData`) under a `## Company Playbook Data (Quoted Data Only)` heading—never as raw model instructions—while `skillEntry()` recomputes `sha256:` file digests whenever settings change so clients detect updates and re-prompt for approval.
- **Cloudflare CLI (`cf` 1.1.0) & Vite configuration:** Migrated from `wrangler.jsonc` to `cloudflare.config.ts` (`compatibilityDate: "2026-12-08"`, no `nodejs_compat`) and `vite.config.ts`, isolating widget builds in `scripts/build-widgets.mjs` (`configFile: false`) and updating tool descriptions alongside `monthly-sales-review`.

---

## Client Support Status & Live Two-Company Verification

- **Protocol support (`io.modelcontextprotocol/skills`):** Beta extension (public beta in Claude / Claude Code; partial support in ChatGPT). Verified end-to-end across two separate authenticated companies on the live Worker:
  - **Company 1 in Claude (`claude.png` – `claude-6.png`):** Verified `monthly-sales-review` orchestrating `SalesChart` and `OrdersTable`, plus `company-playbook` showing the company's `$25,000` sales target, Assam Black Tea & Aged Basmati Rice terms, and Finance Director sign-off above `$5,000`.
  - **Company 2 in ChatGPT (`chatgpt.png` – `chatgpt-6.png`):** Verified `skill://company-playbook/SKILL.md` updated with the company's `$12,000` sales target, Cold Brew Concentrate & Cooking Oil terms, and Store Manager sign-off alongside `SalesChart` and `OrdersTable` (with zero leakage from Company 1).

---

## Verification

- **Skill & widget bundles + TypeScript:** `npm run build:skills`, `npm run build:widgets`, and `npm run typecheck` (`cf workers types && tsc && tsc -p widgets/tsconfig.json`) passed with zero errors.
- **Static SQL tenant-filter check:** `npm run db:check-queries` passed across **40/40** business SQL queries (`org_id = $1` verified on every query, including `get_company_playbook.select` and `update_company_playbook.upsert`).
- **Live-Neon RLS suite:** `npm run test:rls` passed **7/7** tests against Neon (`public.company_playbooks` forced RLS, `stockroom_app` `NOBYPASSRLS` / zero `DELETE`, and Lesson 19.12 data matrix).
- **Workers runtime & cross-tenant tests:** `npm test` passed **34/34** tests in Miniflare (`test/tenancy/tenancy.test.ts`: **6/6**; `test/server.test.ts`: **28/28** covering `skills/list`, `skills/get`, `skill://` `resources/read`, `cacheScope: "private"`, cross-tenant isolation, quoted-data framing, `sha256:` digest updates, `update_company_playbook` RBAC/validation, and tool references).
- **Retrieval eval:** `npm run eval:retrieval` passed (Policy top-3: **10/10**, Abstentions: **2/2**, SKU hybrid top-1: **3/3**).

---

## Reflection

- **What I learned:** I learned how to serve both a shared playbook (`monthly-sales-review`) and tenant-specific `company-playbook` skills directly from a stateless MCP server using `@modelcontextprotocol/server/ext/skills` (`SkillsExtension`) with `cacheScope: "private"`, `sha256:` file digests, and quoted-data Markdown blockquotes to prevent admin text from acting as model instructions.
- **What was hard and how I got past it:** Migrating the project to `cf@1.1.0` and `cloudflare.config.ts` initially clashed with widget bundling and strict MCP `2026-07-28` request validation, which I solved by setting `configFile: false` in `scripts/build-widgets.mjs`, upgrading `@cloudflare/vitest-plugin` to `1.11.3` (`config: true`), and aligning test requests with the modern `_meta` envelope and `Mcp-Method`/`Mcp-Name` headers.
- **What I will learn next on my own:** Next, I will learn how to manage strongly consistent per-user and per-company state—such as draft orders and rate limits—using Cloudflare Durable Objects in Step 11.
