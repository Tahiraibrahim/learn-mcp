import { Client } from "pg";
import type { CallerContext } from "./tenant.js";

export type SqlParam = string | number | boolean | null;
export type SqlRow = Record<string, unknown>;

/**
 * Minimal parameterized SQL query interface scoped to an active tenant
 * transaction. Tools receive this inside `forTenant()` / `withTenantTx()`
 * and never import `pg` or read Hyperdrive bindings directly.
 */
export interface SqlExecutor {
  query<TRow extends SqlRow = SqlRow>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow[]>;
}

export interface PgQueryable {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[] }>;
}

export interface HyperdriveConfigEnv {
  HYPERDRIVE?: Pick<Hyperdrive, "connectionString">;
}

export type TenantTxRunner = <T>(
  orgId: string,
  fn: (tx: SqlExecutor) => Promise<T>,
) => Promise<T>;

export interface TenantDb {
  forTenant<T>(
    caller: Pick<CallerContext, "orgId">,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T>;
}

// Optional test-only override used inside local Miniflare Vitest runs so
// `SELF.fetch` can verify `BEGIN` + `set_config('app.tenant_id', ...)` +
// `COMMIT`/`ROLLBACK` without opening external TCP sockets.
let testTenantTxOverride: TenantTxRunner | null = null;

export function setTestTenantTxOverride(runner: TenantTxRunner | null): void {
  testTenantTxOverride = runner;
}

export function assertVerifiedOrgId(orgId: string): string {
  const trimmed = orgId.trim();
  if (!trimmed) {
    throw new Error("Verified caller orgId is required for every tenant transaction.");
  }
  return trimmed;
}

/**
 * Validates the Cloudflare Hyperdrive binding before opening a `pg.Client`.
 * Fails closed without exposing connection strings in error messages.
 */
export function resolveHyperdriveConnectionString(
  workerEnv: HyperdriveConfigEnv,
): string {
  const raw = workerEnv.HYPERDRIVE?.connectionString?.trim() ?? "";
  if (!raw || /\s/.test(raw) || raw.includes("replace-with")) {
    throw new Error("Hyperdrive binding is not configured.");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Hyperdrive connection string is invalid.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Hyperdrive connection string must use postgresql://.");
  }

  if (!parsed.hostname) {
    throw new Error("Hyperdrive connection string is missing a host.");
  }

  return raw;
}

/**
 * Runs `fn` inside a single Postgres transaction on `client` with
 * transaction-local `app.tenant_id` set from the verified caller `orgId`.
 * Using `set_config('app.tenant_id', $1, true)` (`is_local = true`) ensures a
 * pooled Hyperdrive connection never retains a prior caller's tenant setting.
 */
export async function runTenantTransaction<T>(
  client: PgQueryable,
  orgId: string,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  const verifiedOrgId = assertVerifiedOrgId(orgId);

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      verifiedOrgId,
    ]);

    const tx: SqlExecutor = {
      async query<TRow extends SqlRow = SqlRow>(
        sql: string,
        params: readonly SqlParam[] = [],
      ): Promise<TRow[]> {
        const result = await client.query(sql, [...params]);
        return result.rows as TRow[];
      },
    };

    const output = await fn(tx);
    await client.query("COMMIT");
    return output;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Opens a short-lived `pg.Client` through Cloudflare Hyperdrive, sets
 * transaction-local `app.tenant_id` from `caller.orgId`, executes `fn`, commits
 * (or rolls back on error), and closes the Worker-side Hyperdrive socket.
 */
export async function forTenant<T>(
  workerEnv: HyperdriveConfigEnv,
  caller: Pick<CallerContext, "orgId">,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  const verifiedOrgId = assertVerifiedOrgId(caller.orgId);

  if (testTenantTxOverride) {
    return testTenantTxOverride(verifiedOrgId, fn);
  }

  const connectionString = resolveHyperdriveConnectionString(workerEnv);
  const client = new Client({ connectionString });
  await client.connect();

  try {
    return await runTenantTransaction(client, verifiedOrgId, fn);
  } finally {
    await client.end().catch(() => {});
  }
}

export const withTenantTx = forTenant;

export function createTenantDb(workerEnv: HyperdriveConfigEnv): TenantDb {
  return {
    forTenant<T>(
      caller: Pick<CallerContext, "orgId">,
      fn: (tx: SqlExecutor) => Promise<T>,
    ): Promise<T> {
      return forTenant(workerEnv, caller, fn);
    },
  };
}
