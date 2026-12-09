import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { loadOwnerDatabaseUrl } from "./env-loader.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

export function listNumberedMigrations(
  migrationsDir = MIGRATIONS_DIR,
): string[] {
  return readdirSync(migrationsDir)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort((a, b) => a.localeCompare(b));
}

export async function runMigrationsOnDatabase(
  databaseUrl: string,
  targetLabel = "default",
  migrationsDir = MIGRATIONS_DIR,
): Promise<number> {
  const files = listNumberedMigrations(migrationsDir);
  if (files.length === 0) {
    console.log(`[${targetLabel}] No migration files found in db/migrations/.`);
    return 0;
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
        console.log(`[${targetLabel}] skip  ${file} (already applied)`);
        continue;
      }

      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`[${targetLabel}] apply ${file}...`);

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
        console.log(`[${targetLabel}] done  ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(
          `[${targetLabel}] Migration ${file} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    console.log(
      appliedCount === 0
        ? `[${targetLabel}] Database is already up to date.`
        : `[${targetLabel}] Applied ${appliedCount} migration(s) successfully.`,
    );
    return appliedCount;
  } finally {
    await client.end();
  }
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]!) === __filename;

if (isMain) {
  const databaseUrl = loadOwnerDatabaseUrl(STEP_ROOT);
  runMigrationsOnDatabase(databaseUrl, "shared (step-08)").catch(
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
