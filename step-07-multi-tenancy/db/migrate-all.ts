import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAllTenantOwnerDatabases } from "./env-loader.ts";
import { runMigrationsOnDatabase } from "./migrate.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

/**
 * Applies the exact same numbered `db/migrations/*.sql` files across every
 * configured tenant database (the shared `step-07` database and any dedicated
 * enterprise database) so schemas never drift across isolation tiers.
 */
async function migrateAllTenants(): Promise<void> {
  const targets = loadAllTenantOwnerDatabases(STEP_ROOT);
  console.log(
    `Running migrations across ${targets.length} tenant database(s): ${targets
      .map((t) => `${t.name} [${t.binding}]`)
      .join(", ")}`,
  );

  for (const target of targets) {
    await runMigrationsOnDatabase(
      target.databaseUrl,
      `${target.name} (${target.binding})`,
    );
  }
}

migrateAllTenants().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
