import path from "node:path";
import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          bindings: {
            BETTER_AUTH_URL: "https://learn-mcp-step-04.example.workers.dev",
            // Ephemeral test-only secret used inside local Miniflare test runs.
            BETTER_AUTH_SECRET:
              "test-only-ephemeral-secret-not-for-production-0123456789",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
  };
});
