import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Budget-safe shared-only × 2 environments plan (`second-account` / `stockroom-mcp-2`):
// Staging and production each provision their own D1 auth DB, KV namespace,
// SQLite Durable Objects, Queues + DLQs, Workflow, and a shared-tier Hyperdrive
// config (`HYPERDRIVE`, query caching OFF) pointing to a dedicated Neon branch.
// Live `HYPERDRIVE_ENTERPRISE` configs are omitted here so Step 18 stays within
// `second-account`'s 10 Hyperdrive cap (8 -> 10/10) and `stockroom-mcp-2`'s 10
// Neon branch cap (7 -> 9/10) without deleting ungraded steps; `HYPERDRIVE_ENTERPRISE`
// remains optional in `src/db.ts` and covered by unit/isolation tests.

interface EnvironmentSpec {
  workerName: string;
  betterAuthUrl: string;
  d1Id: string;
  d1Name: string;
  kvId: string;
  hyperdriveId: string;
  orderImportsQueue: string;
  orderImportsDlq: string;
  eventsQueue: string;
  eventsDlq: string;
  workflowName: string;
}

const STAGING_ENV: EnvironmentSpec = {
  workerName: "learn-mcp-step-18-staging",
  betterAuthUrl: "https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev",
  d1Id: "edabbea4-7818-452b-b213-960537346ba6",
  d1Name: "learn-mcp-step-18-staging-auth",
  kvId: "e367f6ac06fd4fabad8dd7cb1219a4d1",
  hyperdriveId: "e88a8510308b477c98c27ab972cf9040",
  orderImportsQueue: "learn-mcp-step-18-staging-order-imports",
  orderImportsDlq: "learn-mcp-step-18-staging-order-imports-dlq",
  eventsQueue: "learn-mcp-step-18-staging-events",
  eventsDlq: "learn-mcp-step-18-staging-events-dlq",
  workflowName: "learn-mcp-step-18-staging-sales-report",
};

const PRODUCTION_ENV: EnvironmentSpec = {
  workerName: "learn-mcp-step-18",
  betterAuthUrl: "https://learn-mcp-step-18.tahiraibrahim2.workers.dev",
  d1Id: "bbbeb962-b03d-4f9f-b348-cc17db736bd4",
  d1Name: "learn-mcp-step-18-auth",
  kvId: "51c64090b5f44b8f86c4170fd73b8e8d",
  hyperdriveId: "98f99c3101e84a44a0465233c3d4f9bc",
  orderImportsQueue: "learn-mcp-step-18-order-imports",
  orderImportsDlq: "learn-mcp-step-18-order-imports-dlq",
  eventsQueue: "learn-mcp-step-18-events",
  eventsDlq: "learn-mcp-step-18-events-dlq",
  workflowName: "learn-mcp-step-18-sales-report",
};

function buildWorkerConfig(spec: EnvironmentSpec) {
  return {
    name: spec.workerName,
    // The installed workerd/miniflare binary supports compatibility dates up to 2026-12-22.
    compatibilityDate: "2026-12-22" as const,
    // global_fetch_strictly_public blocks outbound fetch() to private/loopback
    // IPs when resolving Client ID Metadata Documents (CIMD) and outbound webhooks.
    // Node.js APIs are enabled by default since compatibilityDate 2026-08-04.
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint,
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      CompanyEvents: exports.durableObject({ storage: "sqlite" }),
      SalesReportWorkflow: exports.workflow({
        name: spec.workflowName,
      }),
    },
    triggers: [
      triggers.queue({
        name: spec.orderImportsQueue,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        deadLetterQueue: spec.orderImportsDlq,
      }),
      triggers.queue({
        name: spec.orderImportsDlq,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
      }),
      triggers.queue({
        name: spec.eventsQueue,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 5,
        deadLetterQueue: spec.eventsDlq,
      }),
      triggers.queue({
        name: spec.eventsDlq,
        maxBatchSize: 10,
        maxBatchTimeout: 5,
      }),
    ],
    observability: {
      enabled: true,
    },
    env: {
      // Worker origin for Better Auth & CIMD metadata. Override locally in .dev.vars if needed.
      BETTER_AUTH_URL: bindings.text(spec.betterAuthUrl),
      // Workers AI binding used for 1,024-dimensional @cf/baai/bge-m3 embeddings.
      AI: bindings.ai(),
      // Cloudflare D1 used for Better Auth and tenant routing metadata (`tenants` table) only.
      AUTH_DB: bindings.d1({
        id: spec.d1Id,
        name: spec.d1Name,
      }),
      // Workers KV caches per-company settings under tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: spec.kvId,
      }),
      // Per-user strongly consistent state (draft orders, write rate limits).
      USER_STATE: bindings.durableObject({
        worker: spec.workerName,
        exportName: "UserState",
      }),
      // Per-company strongly consistent state (event subscriptions, monthly sales threshold crossings).
      COMPANY_EVENTS: bindings.durableObject({
        worker: spec.workerName,
        exportName: "CompanyEvents",
      }),
      // Cloudflare Queue producer for background bulk CSV order imports.
      ORDER_IMPORTS_QUEUE: bindings.queue({
        name: spec.orderImportsQueue,
      }),
      // Cloudflare Queue producer for asynchronous domain event fan-out & webhook delivery.
      EVENTS_QUEUE: bindings.queue({
        name: spec.eventsQueue,
      }),
      // Cloudflare Workflow for durable multi-step sales report generation & MCP Tasks.
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: spec.workflowName,
        worker: spec.workerName,
        exportName: "SalesReportWorkflow",
      }),
      // Cloudflare Hyperdrive pools connections to Neon Serverless Postgres using
      // least-privilege `stockroom_app` (NOBYPASSRLS, query caching OFF).
      HYPERDRIVE: bindings.hyperdrive({
        id: spec.hyperdriveId,
      }),
    },
  };
}

export default defineConfig(({ mode }) => {
  switch (mode) {
    case "staging":
      return {
        worker: buildWorkerConfig(STAGING_ENV),
      };
    case "production":
      return {
        worker: buildWorkerConfig(PRODUCTION_ENV),
      };
    default:
      // Covers local `cf dev` ("development"), Vitest ("test"), and `cf workers types` (undefined).
      return {
        worker: buildWorkerConfig({
          ...PRODUCTION_ENV,
          betterAuthUrl: "http://localhost:8787",
        }),
      };
  }
});
