import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // @cloudflare/vitest-plugin requires a local Hyperdrive connection string at
  // pool startup when wrangler.jsonc declares a Hyperdrive binding. Tests inject
  // an in-memory tenant runner via setTestTenantTxOverride and never dial this.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
    "postgresql://test:test@localhost:5432/stockroom_test";

  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  const neonMigrationsDir = path.join(import.meta.dirname, "db", "migrations");
  const neonMigrations = readdirSync(neonMigrationsDir)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      sql: readFileSync(path.join(neonMigrationsDir, name), "utf8"),
    }));

  return {
    test: {
      include: ["test/**/*.test.ts"],
    },
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          bindings: {
            BETTER_AUTH_URL: "https://learn-mcp-step-06.example.workers.dev",
            // Ephemeral test-only secret used inside local Miniflare test runs.
            BETTER_AUTH_SECRET:
              "test-only-ephemeral-secret-not-for-production-0123456789",
            TEST_MIGRATIONS: migrations,
            NEON_MIGRATIONS: neonMigrations,
          },
        },
      }),
    ],
  };
});
