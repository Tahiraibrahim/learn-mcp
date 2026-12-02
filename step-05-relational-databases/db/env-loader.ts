import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Loads `DATABASE_URL` from `process.env`, falling back to the local `.dev.vars`
 * file in the step folder so learners can run `npm run db:migrate` without
 * exporting secrets into shell history.
 */
export function loadDatabaseUrlFromEnvOrDevVars(stepRoot: string): string {
  const fromEnv = process.env.DATABASE_URL?.trim();
  if (fromEnv) {
    return validateConnectionString(fromEnv);
  }

  const devVarsPath = path.join(stepRoot, ".dev.vars");
  if (existsSync(devVarsPath)) {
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
      if (key !== "DATABASE_URL") {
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
        return validateConnectionString(value);
      }
    }
  }

  throw new Error(
    "DATABASE_URL is not set. Add it to .dev.vars or pass DATABASE_URL in the environment.",
  );
}

function validateConnectionString(value: string): string {
  if (
    value.includes("USER:PASSWORD@HOST") ||
    value.includes("replace-with")
  ) {
    throw new Error(
      "DATABASE_URL still contains placeholder values. Replace it with your Neon branch connection string.",
    );
  }
  const parsed = new URL(value);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      "DATABASE_URL must start with postgres:// or postgresql://.",
    );
  }
  return value;
}
