# Step 15 notes: Events

Live server: https://learn-mcp-step-15.tahiraibrahim2.workers.dev/mcp
Route: On my own
Defence video: https://youtu.be/jDxZ40gUiN4

## What I built and how to run it

Added the MCP Events extension (`io.modelcontextprotocol/events`) and transactional outbox event delivery to `learn-mcp-step-15` (built on Step 14's `learn-mcp-step-14` baseline):

- **Cloudflare & Neon setup (`second-account` / `stockroom-mcp-2`):**
  - Worker: `learn-mcp-step-15` (`compatibilityDate: "2026-12-22"`, no `nodejs_compat`), Cloudflare account `second-account` (`tahiraibrahim2.workers.dev`, account ID `d912589e1e1bc66cd84ec47ffd98d667`)
  - Deployed Version ID: `e3539ea2-64f7-46a4-85f4-8c7eb985aee3`
  - Neon project `stockroom-mcp-2`: `step-15` (shared) and `step-15-enterprise` (dedicated) branches
  - D1 (`AUTH_DB`): `learn-mcp-step-15-auth` (`3d016e66-fd04-47e0-a8e1-27ea27330b78`)
  - KV (`TENANT_KV`): `learn-mcp-step-15-settings` (`adf3cedbdfeb4f4e89130803f13fcdc1`)
  - Order Imports Queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-15-order-imports` (`3c49db5c249c4ed0bd7aa6ab4f28ec29`) + DLQ `learn-mcp-step-15-order-imports-dlq` (`d85ee2468c7d4cbeabc6a33c9621a2d6`)
  - Events Queue (`EVENTS_QUEUE`): `learn-mcp-step-15-events` (`ca99bd98d721441fa3a4d16e36322c4e`) + DLQ `learn-mcp-step-15-events-dlq` (`d5c5e7ea60f648e99713c96b3d28ad13`)
  - Hyperdrive (`HYPERDRIVE`, shared, caching disabled): `learn-mcp-step-15-neon` (`e69f336568894f20a405057ec4da2b1e`)
  - Hyperdrive Enterprise (`HYPERDRIVE_ENTERPRISE`, dedicated, caching disabled): `learn-mcp-step-15-neon-enterprise` (`3f4aa42d885948a788f47e30789b5d3a`)
  - Durable Objects (SQLite-backed): `UserState`, `CompanyEvents`
  - Workflow (`SALES_REPORT_WORKFLOW`): `learn-mcp-step-15-sales-report`
- **Neon transactional outbox & subscriptions (`db/migrations/0013_events_outbox.sql`, `src/sales.ts`):**
  - Added `public.event_outbox` (composite `(org_id, event_id)` PK, partial unique `dedup_key` index per `org_id`) and `public.event_subscriptions` (composite `(org_id, subscription_id)` PK) with `ENABLE` + `FORCE ROW LEVEL SECURITY`, `REVOKE TRUNCATE` + `trg_prevent_truncate`, and `SELECT, INSERT, UPDATE` grants only for `stockroom_app` (zero `DELETE`).
  - Updated `createOrderWithEvents()` so `order.created` (`orderId`, `total`, `customerName` — no email/address PII) and `sales.threshold_reached` (`month`, `total`, `threshold`, deduplicated per month & threshold) are written inside the same database transaction as the order.
- **Queue fan-out, `CompanyEvents` Durable Object, & webhook security (`src/company-events.ts`, `src/events.ts`, `src/index.ts`):**
  - Wired `EVENTS_QUEUE` (`learn-mcp-step-15-events`) + DLQ (`learn-mcp-step-15-events-dlq`) and the SQLite-backed `CompanyEvents` Durable Object keyed by `tenantCompanyObjectName({ orgId }, "events")`.
  - Enforced delivery-time SSRF validation (`https:` only, no private/loopback/metadata/obfuscated IPs, `redirect: "manual"` rejecting 3xx responses), delivery-time `companyId` matching, live D1 `getLiveMembership()` re-checks (auto-deactivating removed subscribers), `eventId` deduplication, and optional `X-Stockroom-Signature` / `X-Stockroom-Timestamp` HMAC-SHA256 signing (`WEBHOOK_SIGNING_SECRET`).
- **MCP Events extension & fallback tools (`src/events.ts`, `src/tools.ts`):**
  - Registered `io.modelcontextprotocol/events` capabilities and `events/subscribe`, `events/unsubscribe`, `events/poll`, and `events/ack` JSON-RPC handlers.
  - Added `list_recent_events`, `subscribe_to_events`, and `list_event_subscriptions`, documenting the Events → Tasks (`generate_sales_report`) / Widgets (`SalesChart`, `OrdersTable`) follow-up flow.

Run locally:

```bash
cd step-15-events
npm install
npm run typecheck
npm run db:check-queries
npm run test:rls
npm test
EMBEDDER_MODE=deterministic npm run eval:retrieval
```

## My decisions

- **Durable Object trade-off (`CompanyEvents` DO vs per-user `UserState` DO):** Chose a dedicated per-company SQLite `CompanyEvents` Durable Object (`org:<orgId>:events`) alongside per-user `UserState` (`org:<orgId>:user:<userId>`). Keeping subscriptions, deduplicated company events, and monthly threshold crossings in `CompanyEvents` gives a single strongly consistent fan-out point for company-wide events like `sales.threshold_reached` without querying every user's DO on every order, while `UserState` stays focused on per-user draft orders and write rate limits.
- **Transactional outbox + Queue isolation:** Writing events to `public.event_outbox` inside the order transaction ensures rolled-back orders never emit events, while `EVENTS_QUEUE` keeps slow or failing webhook endpoints from blocking `create_order`.
- **Dual delivery support:** Kept `list_recent_events`, `subscribe_to_events`, and `list_event_subscriptions` alongside native `events/*` RPC handlers because web chat surfaces do not yet expose raw `events/*` protocol calls directly.

## Client support & live verification

| Client | `io.modelcontextprotocol/events` support status | Fallback behavior | Live verification & screenshots |
| --- | --- | --- | --- |
| Claude (`org_personal_8d0f2aeaaf0fe7147a6648acb58b276f`) | Raw `events/subscribe`, `events/unsubscribe`, `events/poll`, and `events/ack` not exposed on Claude web (matches MCP client support matrix) | Used `subscribe_to_events`, `list_event_subscriptions`, and `list_recent_events` | Sub `sub_b480997002774b0b9b41020a4565ad97`; order `ord_1e3fd6af95d440df957bdcbf9be1fcc3` (\$84.00) emitted `evt_d24b30dfc6b1405ba2b2d1bf0f91aa0d` (`pending` → `published`); order `ord_4ece84c596624a9a943d6f7890f0b35a` (\$1,008.00, Dec 2026 total \$1,092.00) emitted `evt_836309e1494a4a8e8afcd889d98a0d7a` (`order.created`) + `evt_491f89db8ebb4456ac58629cb2cba649` (`sales.threshold_reached`); `TaskStatus` report `rep_327c4ae94d3d46259bb37f5f3e8b97e3` (30 orders, 471 units, USD 23,148.00). Screenshots: `claude.png`, `claude-2.png`–`claude-5.png`. |
| ChatGPT (`org_personal_5cbc25f2dd4ee91e1fbf263f7f7a4faf`) | Raw `events/subscribe`, `events/unsubscribe`, `events/poll`, and `events/ack` not exposed on ChatGPT web (matches MCP client support matrix webhook-only / non-raw-RPC surface) | Used `subscribe_to_events`, `list_event_subscriptions`, and `list_recent_events` | Sub `sub_c78cbed7dc044247af497364ccf0e476`; order `ord_253f0816b7e34afeac2ec187a282f7d7` (\$1,092.00) emitted `evt_3b8b3a4c4e2d422da059b154829092d0` (`order.created`) + `evt_4e840f8391ea46e18086d082ce0533ff` (`sales.threshold_reached`); `TaskStatus` report `rep_bebad62b46e14baa9cb6940b2179b5a5` (30 orders, 471 units, USD 23,148.00). Screenshots: `chatgpt.png`, `chatgpt-2.png`–`chatgpt-12.png`. |

## Verification

- `npm run typecheck`: passed (`cf workers types`, `tsc`, and `tsc -p widgets/tsconfig.json`).
- `npm run db:check-queries`: passed (`77/77` business SQL queries verified for explicit `org_id = $1` filtering).
- `npm run test:rls`: passed (`7/7` on live Neon, `76.18s`, covering `0001`–`0013`, `stockroom_app` `NOBYPASSRLS`, `FORCE ROW LEVEL SECURITY`, and planted-bug checks).
- `npm test`: passed (`7` test files, `61/61` tests across events, server, tasks, tenancy, workflows, queues, and durable objects).
- `EMBEDDER_MODE=deterministic npm run eval:retrieval`: passed (`10/10` top-3, `2/2` abstentions, `3/3` hybrid SKU top-1).

## Reflection

- What I learned: Combining a transactional outbox in Neon with Cloudflare Queues and a per-company `CompanyEvents` SQLite Durable Object ensures rolled-back writes never emit events, slow webhooks never block `create_order`, and duplicate deliveries are safely ignored by `eventId`.
- What was hard, and how I got past it: Handling clients where native `events/*` RPCs are not exposed in the web UI while keeping SSRF/redirect and live D1 membership enforcement intact at delivery time; keeping `list_recent_events` alongside delivery-time URL and membership validation solved both cleanly.
- What I will learn next on my own: Exercising native push and webhook event subscriptions across MCP clients as host support expands, before moving into Step 16 security hardening.
