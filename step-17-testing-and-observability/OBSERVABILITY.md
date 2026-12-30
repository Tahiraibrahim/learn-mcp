# Observability Guide (`learn-mcp-step-17`)

This document explains how Stockroom's remote MCP server (`learn-mcp-step-17`) records structured logs, lightweight trace spans, and Cloudflare Workers metrics, plus where to look when something breaks.

## 1. Workers Telemetry Configuration

In `cloudflare.config.ts`:

```ts
observability: {
  enabled: true,
}
```

Workers Logs, traces, and analytics are enabled without storing request bodies, secrets, OAuth tokens, or customer PII.

## 2. Structured Tool Call Logs (`mcp.tool.call`)

Every MCP tool (both standard tools and MCP Apps widget tools) is wrapped once in `instrumentMcpServerTools` (`src/observability.ts`) inside `createServer()` (`src/server.ts`). Each call emits one single-line JSON log entry:

| Field | Type | Description |
| --- | --- | --- |
| `event` | `"mcp.tool.call"` | Fixed event discriminator for Workers Logs queries. |
| `timestamp` | ISO-8601 string | UTC completion time of the tool invocation. |
| `traceId` | 32-char hex string | Correlation ID shared with nested DB, Queue, and Workflow spans. |
| `tool` | string | Registered MCP tool name (e.g. `list_orders`, `create_order`). |
| `userId` | string | Verified caller user ID from Better Auth / JWT. |
| `orgId` | string | Verified company ID from JWT + live D1 membership (never from tool input). |
| `durationMs` | number | End-to-end tool callback runtime in milliseconds. |
| `result` | enum | One of `ok`, `tool_error`, `error`, `refused`, `confirmation_required`, `rate_limited`. |
| `errorType` | string (optional) | Sanitized error class or reason category (`RateLimitExceeded`, `AccessOrConfirmationRefused`, `ToolError`, or `Error.name`). |

**Privacy & secret hygiene:** Tool arguments, raw SQL parameters, customer names/emails, CSV payloads, Bearer tokens, and connection strings are **never** included in `mcp.tool.call` or `mcp.span` logs. Any dynamic error name passes through `redactSecrets()`.

## 3. Trace Spans (`mcp.span`)

`withSpan()` (`src/observability.ts`) uses `AsyncLocalStorage` to propagate `{ traceId, spanId }` across async boundaries and links background Queues and Workflows via `TenantEnvelope.traceId`:

| Span Name | Emitted From | Safe Attributes |
| --- | --- | --- |
| `neon.transaction` | `src/db.ts` (`forTenant`) | `orgId`, `tier` (`shared` \| `dedicated`), `databaseBinding`, `mode` (`hyperdrive` \| `test_override`) |
| `queue.send` | `src/imports.ts`, `src/events.ts` | `queue`, `orgId`, `importId` / `eventCount`, `batchCount`, `totalRows` |
| `queue.consume` | `src/imports.ts`, `src/events.ts` | `queue`, `messageCount` |
| `queue.consume.message` | `src/imports.ts` | `queue`, `orgId`, `importId`, `batchIndex`, `rowCount` (linked to producer `traceId`) |
| `workflow.create` | `src/reports.ts` | `workflow`, `orgId`, `reportId`, `taskMode` |
| `workflow.run` | `src/reports.ts` (`SalesReportWorkflow.run`) | `workflow`, `orgId`, `reportId`, `taskMode` (linked to starter `traceId`) |
| `workflow.status` | `src/reports.ts` (`getSalesReportStatus`) | `workflow`, `orgId`, `reportId` |
| `workflow.signal` | `src/reports.ts` (`approveSalesReport`) | `workflow`, `orgId`, `reportId`, `eventType` |

## 4. Querying Live Logs, Traces & Metrics (`cf` CLI)

Run from `step-17-testing-and-observability/`:

```bash
# Stream live structured JSON logs from deployed Worker
npx cf observability tail

# Filter live tail to errors or a specific company
npx cf observability tail --status error
npx cf observability tail --search "mcp.tool.call"

# Query stored Workers Logs / telemetry events & metrics
npx cf o11y telemetry query --worker learn-mcp-step-17 --limit 50
npx cf o11y telemetry query --worker learn-mcp-step-17 --search "neon.transaction"
```

In the Cloudflare Dashboard (**Workers & Pages → `learn-mcp-step-17` → Observability**):
- **Logs:** Filter by `$workers.logs.message.event = "mcp.tool.call"` and `$workers.logs.message.result != "ok"`.
- **Traces:** Search by `traceId` to follow a single MCP tool call through `neon.transaction`, `queue.send`, `queue.consume.message`, or `workflow.run`.
- **Metrics:** Watch error rate (`5xx` / `result = "error"`), CPU time, and Hyperdrive connection latency separately from normal business refusals (`result = "tool_error"` or `"refused"`).

## 5. Troubleshooting Runbook

| Symptom | Where to Look | Likely Cause & Next Step |
| --- | --- | --- |
| Client gets `401` on `/mcp` | `npx cf observability tail` + `curl -i <url>/mcp` | Missing/expired OAuth token, wrong `aud` (`BETTER_AUTH_URL`), or user removed from company in D1. Verify `WWW-Authenticate` `resource_metadata` points to `/mcp` metadata. |
| Tool returns `result: "refused"` | `mcp.tool.call` logs (`errorType: AccessOrConfirmationRefused`) | Caller lacks `sales:write` scope, is not `admin` for admin-only tools (`remove_member`, `invite_member`, `approve_report`), or supplied an invalid/expired confirmation token. |
| Tool returns `result: "rate_limited"` | `mcp.tool.call` logs (`UserState` DO bucket) | Per-user read (`120/min`) or write (`20/min`) limit reached in `UserState`. Check `retryAfterSeconds` in the tool response. |
| `neon.transaction` span fails (`status: "error"`) | `mcp.span` (`span: "neon.transaction"`, `databaseBinding`) | Cold/paused Neon branch, bad Hyperdrive credentials, or missing Neon migration on `step-17` / `step-17-enterprise`. Test `npm run test:rls` against Neon directly. |
| Bulk import stuck in `queued` | `queue.send` vs `queue.consume` spans + Cloudflare Queues DLQ | Check `ORDER_IMPORTS_QUEUE` consumer logs and `learn-mcp-step-17-order-imports-dlq` for `refused` (member removed mid-run) or transient Postgres failures. |
| Report stuck in `input_required` or `awaiting_approval` | `workflow.run` / `workflow.status` / `workflow.signal` spans | `>1-year` Task awaits `tasks/update` confirmation (`range-confirmation`), or non-task report awaits `approve_report` (`report-approval`, 24h timeout). |
| Semantic search returns `abstained: true` | `search_sales_policy` / `find_products` logs + `eval:retrieval` | Embeddings not generated on branch (`npm run embed`) or query below similarity threshold (expected abstention for out-of-domain questions). |
