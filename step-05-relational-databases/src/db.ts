import { neon } from "@neondatabase/serverless";

export type SqlParam = string | number | boolean | null;
export type SqlRow = Record<string, unknown>;

/**
 * Minimal parameterized SQL query interface used by the MCP server.
 * Keeping this abstraction narrow lets production calls run over Neon's
 * Cloudflare Workers HTTP driver while Vitest tests inject a deterministic
 * in-memory query runner without external network calls.
 */
export interface SqlExecutor {
  query<TRow extends SqlRow = SqlRow>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow[]>;
}

export interface DatabaseConfigEnv {
  DATABASE_URL?: string;
}

// Optional test-only override used inside local Vitest runs so `SELF.fetch`
// can exercise the full OAuth + MCP stack without hitting a live Neon branch.
let testSqlExecutorOverride: SqlExecutor | null = null;

export function setTestSqlExecutorOverride(executor: SqlExecutor | null): void {
  testSqlExecutorOverride = executor;
}

/**
 * Validates `DATABASE_URL` before opening a Neon query client.
 * Fails closed when unset or left as the `.dev.vars.example` placeholder.
 */
export function resolveDatabaseUrl(workerEnv: DatabaseConfigEnv): string {
  const raw = workerEnv.DATABASE_URL?.trim() ?? "";
  if (
    !raw ||
    /\s/.test(raw) ||
    raw.includes("USER:PASSWORD@HOST") ||
    raw.includes("replace-with")
  ) {
    throw new Error(
      "DATABASE_URL must be configured with a valid Neon Postgres connection string.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      "DATABASE_URL must start with postgres:// or postgresql://.",
    );
  }

  if (!parsed.hostname) {
    throw new Error("DATABASE_URL must include a database hostname.");
  }

  return raw;
}

/**
 * Creates a stateless Neon HTTP SQL executor for a single Worker request.
 * In Step 06 this boundary upgrades to Cloudflare Hyperdrive + `pg` with
 * per-transaction row-level security without changing tool code.
 */
export function createNeonSqlExecutor(workerEnv: DatabaseConfigEnv): SqlExecutor {
  if (testSqlExecutorOverride) {
    return testSqlExecutorOverride;
  }

  const connectionString = resolveDatabaseUrl(workerEnv);
  const client = neon(connectionString);

  return {
    async query<TRow extends SqlRow = SqlRow>(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<TRow[]> {
      const rows = await client.query(sql, [...params]);
      return rows as TRow[];
    },
  };
}
