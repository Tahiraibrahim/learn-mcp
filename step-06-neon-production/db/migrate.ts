import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadOwnerDatabaseUrl } from "./env-loader.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

async function runMigrations(): Promise<void> {
  const databaseUrl = loadOwnerDatabaseUrl(STEP_ROOT);
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    console.log("No migration files found in db/migrations/.");
    return;
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedResult = await client.query<{ version: string }>(
      `SELECT version FROM public.schema_migrations ORDER BY version ASC;`,
    );
    const applied = new Set(appliedResult.rows.map((row) => row.version));

    let appliedCount = 0;
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip  ${file} (already applied)`);
        continue;
      }

      const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      console.log(`apply ${file}...`);

      await client.query("BEGIN");
      try {
        // Set demo company context locally in case a migration touches tenant rows
        // on a database where FORCE ROW LEVEL SECURITY is already active.
        await client.query(`SELECT set_config('app.tenant_id', $1, true);`, [
          "org_demo_stockroom",
        ]);
        await client.query(sql);
        await client.query(
          `INSERT INTO public.schema_migrations (version) VALUES ($1);`,
          [file],
        );
        await client.query("COMMIT");
        appliedCount += 1;
        console.log(`done  ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(
          `Migration ${file} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    console.log(
      appliedCount === 0
        ? "Database is already up to date."
        : `Applied ${appliedCount} migration(s) successfully.`,
    );
  } finally {
    await client.end();
  }
}

runMigrations().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
