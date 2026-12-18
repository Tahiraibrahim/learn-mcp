import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

function readVarFromDevVars(
  stepRoot: string,
  targetKey: string,
): string | undefined {
  const devVarsPath = path.join(stepRoot, ".dev.vars");
  if (!existsSync(devVarsPath)) {
    return undefined;
  }

  const raw = readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (key !== targetKey) {
      continue;
    }
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) {
      return value;
    }
  }
  return undefined;
}

function resolveVar(
  stepRoot: string,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const fromEnv = process.env[key]?.trim();
    if (fromEnv) {
      return fromEnv;
    }
  }
  for (const key of keys) {
    const fromFile = readVarFromDevVars(stepRoot, key);
    if (fromFile) {
      return fromFile;
    }
  }
  return undefined;
}

export interface TenantDatabaseTarget {
  name: string;
  binding: string;
  tier: "shared" | "dedicated";
  databaseUrl: string;
}

/**
 * Loads the Neon owner connection string from `process.env` or `.dev.vars`
 * (`NEON_OWNER_DATABASE_URL`, with `DATABASE_URL` fallback) for migrations
 * and company seeding.
 */
export function loadOwnerDatabaseUrl(stepRoot: string): string {
  const value = resolveVar(stepRoot, [
    "NEON_OWNER_DATABASE_URL",
    "DATABASE_URL",
  ]);
  if (!value) {
    throw new Error(
      "NEON_OWNER_DATABASE_URL is not set. Add it to .dev.vars or pass it in the environment.",
    );
  }
  return validateConnectionString(value, "NEON_OWNER_DATABASE_URL");
}

/**
 * Loads all configured tenant Neon owner URLs (shared + any dedicated enterprise
 * database) so `db:migrate:all` applies the exact same numbered migrations to every
 * tenant database without schema drift.
 */
export function loadAllTenantOwnerDatabases(
  stepRoot: string,
): TenantDatabaseTarget[] {
  const sharedUrl = loadOwnerDatabaseUrl(stepRoot);
  const targets: TenantDatabaseTarget[] = [
    {
      name: "shared (step-11)",
      binding: "HYPERDRIVE",
      tier: "shared",
      databaseUrl: sharedUrl,
    },
  ];

  const enterpriseUrl = resolveVar(stepRoot, [
    "NEON_ENTERPRISE_OWNER_DATABASE_URL",
  ]);
  if (enterpriseUrl) {
    targets.push({
      name: "dedicated enterprise (step-11-enterprise)",
      binding: "HYPERDRIVE_ENTERPRISE",
      tier: "dedicated",
      databaseUrl: validateConnectionString(
        enterpriseUrl,
        "NEON_ENTERPRISE_OWNER_DATABASE_URL",
      ),
    });
  }

  return targets;
}

/**
 * Loads the least-privilege connector (`stockroom_app`) connection string from
 * `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (or `NEON_APP_DATABASE_URL`)
 * for local dev and the real-Neon RLS test suite. Returns `null` when unset.
 */
export function loadAppDatabaseUrlOptional(stepRoot: string): string | null {
  const value = resolveVar(stepRoot, [
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
    "NEON_APP_DATABASE_URL",
  ]);
  if (!value) {
    return null;
  }
  return validateConnectionString(
    value,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  );
}

export function loadEnterpriseAppDatabaseUrlOptional(
  stepRoot: string,
): string | null {
  const value = resolveVar(stepRoot, [
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
    "NEON_ENTERPRISE_APP_DATABASE_URL",
  ]);
  if (!value) {
    return null;
  }
  return validateConnectionString(
    value,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
  );
}

export function loadOwnerDatabaseUrlOptional(stepRoot: string): string | null {
  const value = resolveVar(stepRoot, [
    "NEON_OWNER_DATABASE_URL",
    "DATABASE_URL",
  ]);
  if (!value) {
    return null;
  }
  return validateConnectionString(value, "NEON_OWNER_DATABASE_URL");
}

export function loadEnterpriseOwnerDatabaseUrlOptional(
  stepRoot: string,
): string | null {
  const value = resolveVar(stepRoot, ["NEON_ENTERPRISE_OWNER_DATABASE_URL"]);
  if (!value) {
    return null;
  }
  return validateConnectionString(
    value,
    "NEON_ENTERPRISE_OWNER_DATABASE_URL",
  );
}

export interface WorkersAiRestCredentials {
  apiToken: string;
  accountId: string;
}

/**
 * Loads `WORKERS_AI_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for local CLI
 * scripts (`npm run embed`, `npm run eval:retrieval`). Deliberately ignores
 * `CLOUDFLARE_API_TOKEN` so Cloudflare CLI deploys and script tokens stay separate.
 */
export function loadWorkersAiCredentials(
  stepRoot: string,
): WorkersAiRestCredentials {
  const apiToken = resolveVar(stepRoot, ["WORKERS_AI_API_TOKEN"]);
  const accountId = resolveVar(stepRoot, ["CLOUDFLARE_ACCOUNT_ID"]);
  if (
    !apiToken ||
    apiToken.includes("replace-with") ||
    !accountId ||
    accountId.includes("replace-with")
  ) {
    throw new Error(
      "WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set in .dev.vars or the environment (never use CLOUDFLARE_API_TOKEN here). For offline runs, set EMBEDDER_MODE=deterministic.",
    );
  }
  return { apiToken, accountId };
}

export function loadEmbedderModeOptional(stepRoot: string): string | undefined {
  return resolveVar(stepRoot, ["EMBEDDER_MODE"]);
}

function validateConnectionString(value: string, label: string): string {
  if (
    value.includes("USER:PASSWORD@HOST") ||
    value.includes("OWNER_USER:PASSWORD@HOST") ||
    value.includes("OWNER_USER:PASSWORD@ENTERPRISE_HOST") ||
    value.includes("stockroom_app:PASSWORD@HOST") ||
    value.includes("stockroom_app:PASSWORD@ENTERPRISE_HOST") ||
    value.includes("replace-with")
  ) {
    throw new Error(
      `${label} still contains placeholder values. Replace it with your Neon branch connection string.`,
    );
  }
  const parsed = new URL(value);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `${label} must start with postgres:// or postgresql://.`,
    );
  }
  return value;
}
