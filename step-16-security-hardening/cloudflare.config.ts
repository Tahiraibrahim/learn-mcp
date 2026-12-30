import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-16",
    // The installed workerd/miniflare binary supports compatibility dates up to 2026-12-22.
    compatibilityDate: "2026-12-22",
    // global_fetch_strictly_public blocks outbound fetch() to private/loopback
    // IPs when resolving Client ID Metadata Documents (CIMD) and outbound webhooks.
    // Node.js APIs are enabled by default since compatibilityDate 2026-08-04.
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint,
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      CompanyEvents: exports.durableObject({ storage: "sqlite" }),
      SalesReportWorkflow: exports.workflow({
        name: "learn-mcp-step-16-sales-report",
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-16-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
      }),
      triggers.queue({
        name: "learn-mcp-step-16-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
      }),
      triggers.queue({
        name: "learn-mcp-step-16-events",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        deadLetterQueue: "learn-mcp-step-16-events-dlq",
      }),
      triggers.queue({
        name: "learn-mcp-step-16-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
      }),
    ],
    observability: {
      enabled: true,
    },
    env: {
      // Production Worker origin. For local dev, override BETTER_AUTH_URL=http://localhost:8787 in .dev.vars.
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-16.tahiraibrahim2.workers.dev",
      ),
      // Workers AI binding used for 1,024-dimensional @cf/baai/bge-m3 embeddings.
      AI: bindings.ai(),
      // Cloudflare D1 used for Better Auth and tenant routing metadata (`tenants` table) only.
      AUTH_DB: bindings.d1({
        id: "d12658f1-8aa5-489e-8512-f6c9013d69eb",
        name: "learn-mcp-step-16-auth",
      }),
      // Workers KV caches per-company settings under tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "3920196977644057b7ee22d0fa874b95",
      }),
      // Per-user strongly consistent state (draft orders, write rate limits).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-16",
        exportName: "UserState",
      }),
      // Per-company strongly consistent state (event subscriptions, monthly sales threshold crossings).
      COMPANY_EVENTS: bindings.durableObject({
        worker: "learn-mcp-step-16",
        exportName: "CompanyEvents",
      }),
      // Cloudflare Queue producer for background bulk CSV order imports.
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-16-order-imports",
      }),
      // Cloudflare Queue producer for asynchronous domain event fan-out & webhook delivery.
      EVENTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-16-events",
      }),
      // Cloudflare Workflow for durable multi-step sales report generation & MCP Tasks.
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-16-sales-report",
        worker: "learn-mcp-step-16",
        exportName: "SalesReportWorkflow",
      }),
      // Cloudflare Hyperdrive pools connections to Neon Serverless Postgres using
      // least-privilege `stockroom_app` (NOBYPASSRLS, query caching OFF):
      // - HYPERDRIVE: shared-tier `step-16` Neon branch (`learn-mcp-step-16-neon`)
      // - HYPERDRIVE_ENTERPRISE: dedicated enterprise Neon database (`step-16-enterprise`, `learn-mcp-step-16-neon-enterprise`)
      HYPERDRIVE: bindings.hyperdrive({
        id: "809ea4764d814de0868d64b92da791ec",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "30cd89e7e8024b1b8fac01aa563d4040",
      }),
    },
  },
});
