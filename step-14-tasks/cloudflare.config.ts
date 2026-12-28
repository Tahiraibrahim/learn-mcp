import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-14",
    // The installed workerd/miniflare binary supports compatibility dates up to 2026-12-22.
    compatibilityDate: "2026-12-22",
    // global_fetch_strictly_public blocks outbound fetch() to private/loopback
    // IPs when resolving Client ID Metadata Documents (CIMD). Node.js APIs are
    // enabled by default since compatibilityDate 2026-08-04.
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint,
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      SalesReportWorkflow: exports.workflow({
        name: "learn-mcp-step-14-sales-report",
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-14-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        deadLetterQueue: "learn-mcp-step-14-order-imports-dlq",
      }),
      triggers.queue({
        name: "learn-mcp-step-14-order-imports-dlq",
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
        "https://learn-mcp-step-14.tahiraibrahim2.workers.dev",
      ),
      // Workers AI binding used for 1,024-dimensional @cf/baai/bge-m3 embeddings.
      AI: bindings.ai(),
      // Cloudflare D1 used for Better Auth and tenant routing metadata (`tenants` table) only.
      AUTH_DB: bindings.d1({
        id: "a2a3fb2b-6d6a-41e9-acf0-63ce6d01ca55",
        name: "learn-mcp-step-14-auth",
      }),
      // Workers KV caches per-company settings under tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "767de2a51a9a4b3294ae2988c1366894",
      }),
      // Per-user strongly consistent state (draft orders, write rate limits).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-14",
        exportName: "UserState",
      }),
      // Cloudflare Queue producer for background bulk CSV order imports.
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-14-order-imports",
      }),
      // Cloudflare Workflow for durable multi-step sales report generation & MCP Tasks.
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-14-sales-report",
        worker: "learn-mcp-step-14",
        exportName: "SalesReportWorkflow",
      }),
      // Cloudflare Hyperdrive pools connections to Neon Serverless Postgres using
      // least-privilege `stockroom_app` (NOBYPASSRLS, query caching OFF):
      // - HYPERDRIVE: shared-tier `step-14` Neon branch
      // - HYPERDRIVE_ENTERPRISE: dedicated enterprise Neon database (`step-14-enterprise`)
      HYPERDRIVE: bindings.hyperdrive({
        id: "b31fdb8a2b294b96a31a6e95cae9d57a",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "5d871eb5049f4b94a555a64d665c64f3",
      }),
    },
  },
});
