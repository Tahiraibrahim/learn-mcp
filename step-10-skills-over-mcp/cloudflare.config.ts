import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-10",
    // workerd@1.20261208.1 supports compatibility dates up to 2026-12-08.
    compatibilityDate: "2026-12-08",
    // global_fetch_strictly_public blocks outbound fetch() to private/loopback
    // IPs when resolving Client ID Metadata Documents (CIMD). Node.js APIs are
    // enabled by default since compatibilityDate 2026-08-04 (no nodejs_compat needed).
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint,
    observability: {
      enabled: true,
    },
    env: {
      // Production Worker origin. For local dev, override BETTER_AUTH_URL=http://localhost:8787 in .dev.vars.
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-10.tahiraibrahim.workers.dev",
      ),
      // Workers AI binding used for 1,024-dimensional @cf/baai/bge-m3 embeddings.
      AI: bindings.ai(),
      // Cloudflare D1 used for Better Auth and tenant routing metadata (`tenants` table) only.
      AUTH_DB: bindings.d1({
        id: "3a221af7-9a3c-4cf0-842d-ce17a8879f01",
        name: "learn-mcp-step-10-auth",
      }),
      // Workers KV caches per-company settings under tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "70c3488050b04c1182c2916150c47c8e",
      }),
      // Cloudflare Hyperdrive pools connections to Neon Serverless Postgres using
      // least-privilege `stockroom_app` (NOBYPASSRLS, query caching OFF):
      // - HYPERDRIVE: shared-tier `step-10` Neon branch
      // - HYPERDRIVE_ENTERPRISE: dedicated enterprise Neon database (`step-10-enterprise`)
      HYPERDRIVE: bindings.hyperdrive({
        id: "74c3a6c7f94842cfaab4630afbce8779",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "78298b6c63a140258f68ee0daef6b932",
      }),
    },
  },
});
