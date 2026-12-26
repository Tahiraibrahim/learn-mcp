import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-13",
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
        name: "learn-mcp-step-13-sales-report",
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-13-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
      }),
      triggers.queue({
        name: "learn-mcp-step-13-order-imports-dlq",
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
        "https://learn-mcp-step-13.tahiraibrahim.workers.dev",
      ),
      // Workers AI binding used for 1,024-dimensional @cf/baai/bge-m3 embeddings.
      AI: bindings.ai(),
      // Cloudflare D1 used for Better Auth and tenant routing metadata (`tenants` table) only.
      AUTH_DB: bindings.d1({
        id: "1ba74820-746c-4f17-96be-45f5cd8677cd",
        name: "learn-mcp-step-13-auth",
      }),
      // Workers KV caches per-company settings under tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "bf8003aa75274080b5645fca7fcc4700",
      }),
      // Per-user strongly consistent state (draft orders, write rate limits).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-13",
        exportName: "UserState",
      }),
      // Cloudflare Queue producer for background bulk CSV order imports.
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: "learn-mcp-step-13-order-imports",
      }),
      // Cloudflare Workflow for durable multi-step sales report generation & approval.
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-13-sales-report",
        worker: "learn-mcp-step-13",
        exportName: "SalesReportWorkflow",
      }),
      // Cloudflare Hyperdrive pools connections to Neon Serverless Postgres using
      // least-privilege `stockroom_app` (NOBYPASSRLS, query caching OFF):
      // - HYPERDRIVE: shared-tier `step-13` Neon branch
      // - HYPERDRIVE_ENTERPRISE: dedicated enterprise Neon database (`step-13-enterprise`)
      HYPERDRIVE: bindings.hyperdrive({
        id: "d4b2eca7854c4560a6625e5b97b23ccf",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "aa3c3254bb1345bcb3e17be64a5628cc",
      }),
    },
  },
});
