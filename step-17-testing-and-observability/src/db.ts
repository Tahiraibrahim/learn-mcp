import { Client } from "pg";
import { withSpan } from "./observability.ts";
import {
  DEFAULT_ENTERPRISE_BINDING,
  DEFAULT_SHARED_BINDING,
  type TenantContext,
  type TenantTier,
} from "./tenant.ts";

export type SqlParam = string | number | boolean | null;
export type SqlRow = Record<string, unknown>;

/**
 * Minimal parameterized SQL query interface scoped to an active tenant
 * transaction. Tools receive this inside `forTenant()` and never import `pg`
 * or read Hyperdrive bindings directly.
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

export interface HyperdriveLike {
  connectionString: string;
}

export interface HyperdriveConfigEnv {
  HYPERDRIVE?: Pick<Hyperdrive, "connectionString">;
  HYPERDRIVE_ENTERPRISE?: Pick<Hyperdrive, "connectionString">;
}

export interface TenantRoutingTarget {
  orgId: string;
  tier?: TenantTier;
  databaseBinding?: string;
}

export type TenantTxRunner = <T>(
  orgId: string,
  fn: (tx: SqlExecutor) => Promise<T>,
  routing?: { tier: TenantTier; databaseBinding: string },
) => Promise<T>;

export interface TenantRouter {
  forTenant<T>(
    caller: TenantRoutingTarget,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T>;
}

export type TenantDb = TenantRouter;

const HYPERDRIVE_BINDING_NAME_RE = /^HYPERDRIVE(?:_[A-Z0-9_]+)?$/;

// Optional test-only override used inside local Miniflare Vitest runs so
// `SELF.fetch` can verify `BEGIN` + `set_config('app.tenant_id', ...)` +
// `COMMIT`/`ROLLBACK` and shared vs. dedicated routing without opening TCP sockets.
let testTenantTxOverride: TenantTxRunner | null = null;
let testAuditSqlEnabled = false;

export function setTestTenantTxOverride(runner: TenantTxRunner | null): void {
  testTenantTxOverride = runner;
}

export function setTestAuditSqlEnabled(enabled: boolean): void {
  testAuditSqlEnabled = enabled;
}

export function shouldPersistAuditSql(): boolean {
  return testTenantTxOverride === null || testAuditSqlEnabled;
}

export function assertVerifiedOrgId(orgId: string): string {
  const trimmed = orgId.trim();
  if (!trimmed) {
    throw new Error(
      "Verified caller orgId is required for every tenant transaction.",
    );
  }
  return trimmed;
}

function isHyperdriveLike(value: unknown): value is HyperdriveLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "connectionString" in value &&
    typeof (value as { connectionString?: unknown }).connectionString ===
      "string"
  );
}

/**
 * Resolves and validates the target Hyperdrive binding for a tenant's
 * isolation tier without exposing connection strings in error messages.
 */
export function resolveHyperdriveBindingForTenant(
  workerEnv: HyperdriveConfigEnv,
  caller: Pick<TenantRoutingTarget, "tier" | "databaseBinding">,
): { bindingName: string; connectionString: string } {
  const tier: TenantTier = caller.tier ?? "shared";
  const bindingName = (
    caller.databaseBinding ??
    (tier === "dedicated" ? DEFAULT_ENTERPRISE_BINDING : DEFAULT_SHARED_BINDING)
  ).trim();

  if (!HYPERDRIVE_BINDING_NAME_RE.test(bindingName)) {
    throw new Error("Invalid Hyperdrive binding configuration.");
  }

  if (tier === "shared" && bindingName !== DEFAULT_SHARED_BINDING) {
    throw new Error(
      "Shared tenant must route through the shared Hyperdrive binding.",
    );
  }

  if (tier === "dedicated" && bindingName === DEFAULT_SHARED_BINDING) {
    throw new Error(
      "Dedicated tenant cannot route through the shared Hyperdrive binding.",
    );
  }

  const envRecord: Record<string, unknown> = { ...workerEnv };
  const candidate = envRecord[bindingName];
  if (!isHyperdriveLike(candidate)) {
    throw new Error(
      `Hyperdrive binding "${bindingName}" is not configured.`,
    );
  }

  return {
    bindingName,
    connectionString: validateHyperdriveConnectionString(
      candidate.connectionString,
      bindingName,
    ),
  };
}

export function validateHyperdriveConnectionString(
  rawConnectionString: string | undefined,
  bindingName = DEFAULT_SHARED_BINDING,
): string {
  const raw = rawConnectionString?.trim() ?? "";
  if (!raw || /\s/.test(raw) || raw.includes("replace-with")) {
    throw new Error(`Hyperdrive binding "${bindingName}" is not configured.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Hyperdrive connection string for "${bindingName}" is invalid.`,
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `Hyperdrive connection string for "${bindingName}" must use postgresql://.`,
    );
  }

  if (!parsed.hostname) {
    throw new Error(
      `Hyperdrive connection string for "${bindingName}" is missing a host.`,
    );
  }

  return raw;
}

/**
 * Validates the default shared Cloudflare Hyperdrive binding before opening a
 * `pg.Client`. Preserved for compatibility with Step 06 checks.
 */
export function resolveHyperdriveConnectionString(
  workerEnv: HyperdriveConfigEnv,
  bindingName = DEFAULT_SHARED_BINDING,
): string {
  return resolveHyperdriveBindingForTenant(workerEnv, {
    tier: "shared",
    databaseBinding: bindingName,
  }).connectionString;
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
 * Routes a caller to either the shared Hyperdrive config (shared tier) or its
 * dedicated enterprise Hyperdrive config (dedicated tier), sets transaction-local
 * `app.tenant_id` from `caller.orgId`, commits or rolls back, and closes the
 * Worker-side socket. Tool code never checks which tier it uses.
 */
export async function forTenant<T>(
  workerEnv: HyperdriveConfigEnv,
  caller: TenantRoutingTarget,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  const verifiedOrgId = assertVerifiedOrgId(caller.orgId);
  const tier: TenantTier = caller.tier ?? "shared";
  const databaseBinding = (
    caller.databaseBinding ??
    (tier === "dedicated" ? DEFAULT_ENTERPRISE_BINDING : DEFAULT_SHARED_BINDING)
  ).trim();

  if (testTenantTxOverride) {
    return withSpan(
      "neon.transaction",
      { orgId: verifiedOrgId, tier, databaseBinding, mode: "test_override" },
      () => testTenantTxOverride!(verifiedOrgId, fn, { tier, databaseBinding }),
    );
  }

  return withSpan(
    "neon.transaction",
    { orgId: verifiedOrgId, tier, databaseBinding, mode: "hyperdrive" },
    async () => {
      const { connectionString } = resolveHyperdriveBindingForTenant(workerEnv, {
        tier,
        databaseBinding,
      });
      const client = new Client({ connectionString });
      await client.connect();

      try {
        return await runTenantTransaction(client, verifiedOrgId, fn);
      } finally {
        await client.end().catch(() => {});
      }
    },
  );
}

export const withTenantTx = forTenant;

export function createTenantRouter(workerEnv: HyperdriveConfigEnv): TenantRouter {
  return {
    forTenant<T>(
      caller: Pick<TenantContext, "orgId" | "tier" | "databaseBinding"> | TenantRoutingTarget,
      fn: (tx: SqlExecutor) => Promise<T>,
    ): Promise<T> {
      return forTenant(workerEnv, caller, fn);
    },
  };
}

export const createTenantDb = createTenantRouter;
