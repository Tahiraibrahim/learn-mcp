import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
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
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          bindings: {
            BETTER_AUTH_URL: "https://learn-mcp-step-05.example.workers.dev",
            // Ephemeral test-only secret used inside local Miniflare test runs.
            BETTER_AUTH_SECRET:
              "test-only-ephemeral-secret-not-for-production-0123456789",
            // Placeholder URL; tests override the SQL executor with an in-memory stub.
            DATABASE_URL:
              "postgresql://test:test@localhost:5432/stockroom_test",
            TEST_MIGRATIONS: migrations,
            NEON_MIGRATIONS: neonMigrations,
          },
        },
      }),
    ],
  };
});
