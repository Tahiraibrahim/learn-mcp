# Step 11 notes: Per-User State with Durable Objects

Live server: https://learn-mcp-step-11.tahiraibrahim.workers.dev/mcp
Route: On my own

## What I built and how to run it

Added strongly consistent per-user state to the stateless MCP server (`learn-mcp-step-11`) using a SQLite-backed Cloudflare Durable Object (`UserState`, namespace `learn-mcp-step-11_UserState`, id `8f112d64b9e0495db955805e7310c76d`, `use_sqlite: true`):

- **Durable Object configuration (`cloudflare.config.ts`, `src/index.ts`):** Declared `UserState` via `exports.durableObject({ storage: "sqlite" })` and bound `USER_STATE` in the same Worker that serves stateless `/mcp` via `createMcpHandler`. Provisioned dedicated Step 11 D1 (`learn-mcp-step-11-auth`, `0365f5b1-b095-4633-a78f-e644281fd17c`), KV (`learn-mcp-step-11-settings`, `8df55408e60f40dab4c308b7cf4b3e41`), and Hyperdrive bindings (`2f38aaffa7c94f9b83113de8de6959eb` shared `step-11`, `0cf476579e8f41ca86b657ee2dfa5b8e` dedicated `step-11-enterprise`).
- **`UserState` Durable Object (`src/user-state.ts`):** Uses SQLite storage (`this.ctx.storage.sql` inside `transactionSync`) for:
  - Multi-turn draft orders (`draft_order` table) with a 24-hour `alarm()` cleanup for untouched drafts.
  - An atomic 60-second sliding-window write rate limit (`write_events` table, max `20` write-tool calls per user per minute).
  - `getUserStateStub(workerEnv, caller)` derives the object name strictly from `tenantObjectName(caller)` (`org:<orgId>:user:<userId>`), never from tool input.
- **Idempotent order submission (`db/migrations/0009_order_idempotency.sql`, `src/sales.ts`):** Added `idempotency_key TEXT` to `public.orders` with unique partial index `idx_orders_org_idempotency_key` on `(org_id, idempotency_key) WHERE idempotency_key IS NOT NULL`, and updated `createOrder()` to return the existing order (`reused: true`) on duplicate `idempotencyKey` retries while keeping every SQL query filtered by `org_id = $1`.
- **Draft tools & global write rate limit (`src/tools.ts`):** Added `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` with `z.strictObject` schemas and accurate annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`). `submit_draft` passes `draft.draftId` as `idempotencyKey` to `createOrder()` and clears the draft only after Neon commits. Enforced the 20/min per-user write rate limit at the start of every write tool (`readOnlyHint: false`), returning a recoverable `Rate limit exceeded (429)` error with exact retry-after seconds and instructing the model not to retry immediately.

Run locally:

```bash
cd step-11-durable-objects
npm install
npm run typecheck
npm run db:check-queries
npm run test:rls
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
```

## My decisions

- Used a SQLite `write_events` table inside `this.ctx.storage.transactionSync()` for a sliding 60-second window (max 20 writes/min) rather than a fixed-minute bucket so boundary bursts cannot exceed 20 writes in 60 seconds and simultaneous `Promise.all` requests are serialized atomically.
- Kept `submit_draft` idempotent by storing `draft.draftId` as `public.orders.idempotency_key` in Neon and clearing the Durable Object draft only after the Neon transaction succeeds, so failed saves preserve the draft and post-save retries never duplicate orders.

## Verification

- **TypeScript & bundles:** `npm run typecheck` (`cf workers types && tsc && tsc -p widgets/tsconfig.json`), `npm run build:skills`, and `npm run build:widgets` passed with zero errors.
- **Static SQL tenant-filter check:** `npm run db:check-queries` passed across **42/42** business SQL queries (`org_id = $1` verified on every query, including `create_order.lookup_idempotency` and `create_order.insert_order_idempotent`).
- **Live-Neon RLS suite:** `npm run test:rls` passed **7/7** tests against Neon (`test-rls/rls.test.ts`, verifying `0009_order_idempotency.sql`, `stockroom_app` `NOBYPASSRLS`, forced RLS, and Lesson 19.12 isolation matrix).
- **Workers runtime & Durable Objects suite:** `npm test` passed **38/38** tests in Miniflare (`test/durable-objects.test.ts`: **4/4** covering cross-company `userId` isolation, eviction persistence, idempotent `submit_draft`, concurrent `Promise.all` rate limiting, and 24-hour `alarm()` cleanup; `test/tenancy/tenancy.test.ts`: **6/6**; `test/server.test.ts`: **28/28**).
- **Retrieval eval:** `EMBEDDER_MODE=deterministic npm run eval:retrieval` passed (**10/10** policy top-3, **2/2** abstentions, **3/3** hybrid SKU top-1).
- **Live Claude & ChatGPT verification:** Verified on `https://learn-mcp-step-11.tahiraibrahim.workers.dev/mcp` in both Claude (`claude.png` – `claude-3.png`: `company-1's Company`, multi-turn draft totaling `$180.00`, submitted `ord_434b800d3d934e40ba6719276e996b3a`, and draft cleared) and ChatGPT (`chatgpt.png` – `chatgpt-5 (2).png`).

## Reflection

- What I learned: I learned how to keep the `/mcp` handler completely stateless on `createMcpHandler` while delegating multi-turn draft order state and atomic per-user rate limiting to SQLite-backed `UserState` Durable Objects keyed strictly by `org:<orgId>:user:<userId>`.
- What was hard, and how I got past it: Designing `submit_draft` to survive partial failures and staying within Cloudflare Free's 10-config Hyperdrive limit both took care—I paired `0009_order_idempotency.sql` with a 24-hour cleanup `alarm()` that only clears the draft after Neon commits, and cleaned up orphaned Hyperdrive configs from earlier steps.
- What I will learn next on my own: Next, I will learn how to offload bulk CSV order imports to Cloudflare Queues with idempotent batch consumers, dead-letter queues, and runtime membership re-checks in Step 12.
