import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-11",
    // workerd@1.20261208.1 supports compatibility dates up to 2026-12-08.
    compatibilityDate: "2026-12-08",
    // global_fetch_strictly_public blocks outbound fetch() to private/loopback
    // IPs when resolving Client ID Metadata Documents (CIMD). Node.js APIs are
    // enabled by default since compatibilityDate 2026-08-04.
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint,
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    observability: {
      enabled: true,
    },
    env: {
      // Production Worker origin. For local dev, override BETTER_AUTH_URL=http://localhost:8787 in .dev.vars.
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-11.tahiraibrahim.workers.dev",
      ),
      // Workers AI binding used for 1,024-dimensional @cf/baai/bge-m3 embeddings.
      AI: bindings.ai(),
      // Cloudflare D1 used for Better Auth and tenant routing metadata (`tenants` table) only.
      AUTH_DB: bindings.d1({
        id: "0365f5b1-b095-4633-a78f-e644281fd17c",
        name: "learn-mcp-step-11-auth",
      }),
      // Workers KV caches per-company settings under tenantKey(ctx, "settings").
      TENANT_KV: bindings.kv({
        id: "8df55408e60f40dab4c308b7cf4b3e41",
      }),
      // Per-user strongly consistent state (draft orders, write rate limits).
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-11",
        exportName: "UserState",
      }),
      // Cloudflare Hyperdrive pools connections to Neon Serverless Postgres using
      // least-privilege `stockroom_app` (NOBYPASSRLS, query caching OFF):
      // - HYPERDRIVE: shared-tier `step-11` Neon branch
      // - HYPERDRIVE_ENTERPRISE: dedicated enterprise Neon database (`step-11-enterprise`)
      HYPERDRIVE: bindings.hyperdrive({
        id: "2f38aaffa7c94f9b83113de8de6959eb",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "0cf476579e8f41ca86b657ee2dfa5b8e",
      }),
    },
  },
});
