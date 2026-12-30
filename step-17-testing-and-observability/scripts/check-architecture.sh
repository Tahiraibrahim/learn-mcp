#!/usr/bin/env bash
# Architecture boundary check for learn-mcp-step-17 (enforces ARCHITECTURE.md).
#
# What this static check CANNOT catch:
# 1. Dynamic or obfuscated property access (e.g. env["CONFIRM_" + "SECRET"]).
# 2. Semantic SQL bugs, missing WHERE org_id = $1 clauses, or RLS policy gaps
#    (checked separately by `npm run db:check-queries` and `npm run test:rls`).
# 3. Runtime auth/scope bypasses, stale D1 membership bugs, or race conditions
#    (checked by `npm test`, including cross-tenant and security suites).
# 4. Model tool-selection regressions or wrong business totals
#    (checked by `evals/` and `verification/compare-oracle.ts`).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STEP_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${STEP_ROOT}"

FAILURES=0

fail_rule() {
  local rule="$1"
  local file="$2"
  local line="$3"
  local detail="$4"
  echo "ARCHITECTURE VIOLATION [${rule}] ${file}:${line} -> ${detail}" >&2
  FAILURES=$((FAILURES + 1))
}

# Fail explicitly if any required directory or baseline file is missing.
for req_dir in src widgets db db/migrations test; do
  if [[ ! -d "${req_dir}" ]]; then
    echo "ARCHITECTURE CHECK ERROR: Required directory '${req_dir}' is missing." >&2
    exit 2
  fi
done

for req_file in ARCHITECTURE.md src/db.ts src/tenant.ts src/tools.ts cloudflare.config.ts package.json; do
  if [[ ! -f "${req_file}" ]]; then
    echo "ARCHITECTURE CHECK ERROR: Required file '${req_file}' is missing." >&2
    exit 2
  fi
done

# Sanity check: ensure positive anchor invariants exist so empty searches cannot pass silently.
if ! grep -q "set_config('app.tenant_id'" src/db.ts; then
  echo "ARCHITECTURE CHECK ERROR: Expected set_config('app.tenant_id', ...) anchor missing from src/db.ts." >&2
  exit 2
fi
if ! grep -q "export function tenantKey" src/tenant.ts; then
  echo "ARCHITECTURE CHECK ERROR: Expected tenantKey helper anchor missing from src/tenant.ts." >&2
  exit 2
fi

# Collect Worker TypeScript source files (excluding generated bundles).
mapfile -t SRC_FILES < <(find src -type f \( -name '*.ts' -o -name '*.tsx' \) ! -path 'src/*/generated/*' | sort)
if [[ ${#SRC_FILES[@]} -eq 0 ]]; then
  echo "ARCHITECTURE CHECK ERROR: No TypeScript source files found under src/." >&2
  exit 2
fi

mapfile -t WIDGET_FILES < <(find widgets -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.html' \) | sort)
if [[ ${#WIDGET_FILES[@]} -eq 0 ]]; then
  echo "ARCHITECTURE CHECK ERROR: No widget files found under widgets/." >&2
  exit 2
fi

# Rule A1: Only src/db.ts may import pg / postgres / @neondatabase/serverless.
for f in "${SRC_FILES[@]}"; do
  if [[ "$f" == "src/db.ts" ]]; then
    continue
  fi
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A1-db-driver" "$f" "$ln" "Database driver import outside src/db.ts: ${text}"
  done < <(grep -nE '^[[:space:]]*import[[:space:]].*["'\''](pg|postgres|@neondatabase/serverless)["'\'']' "$f" || true)
done

# Rule A1b: Only src/db.ts may call set_config('app.tenant_id', ...) inside src/.
for f in "${SRC_FILES[@]}"; do
  if [[ "$f" == "src/db.ts" ]]; then
    continue
  fi
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A1-set-config" "$f" "$ln" "set_config() outside src/db.ts: ${text}"
  done < <(grep -nE 'set_config[[:space:]]*\(' "$f" || true)
done

# Rule A2: Direct idFromName() allowed only in src/user-state.ts and src/company-events.ts,
# and must use tenantObjectName / tenantCompanyObjectName (checked by verifying helpers are imported).
for f in "${SRC_FILES[@]}"; do
  if [[ "$f" == "src/user-state.ts" || "$f" == "src/company-events.ts" ]]; then
    if ! grep -qE 'tenant(Company)?ObjectName' "$f"; then
      fail_rule "A2-do-helper" "$f" "1" "Durable Object module must name objects via tenantObjectName/tenantCompanyObjectName."
    fi
    continue
  fi
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A2-do-naming" "$f" "$ln" "Direct idFromName() call outside DO modules: ${text}"
  done < <(grep -nE '\.idFromName[[:space:]]*\(' "$f" || true)
done

# Rule A2b: Direct TENANT_KV access allowed only in src/tools.ts (with tenantKey) and src/env.d.ts.
for f in "${SRC_FILES[@]}"; do
  if [[ "$f" == "src/tools.ts" || "$f" == "src/env.d.ts" ]]; then
    continue
  fi
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A2-kv-boundary" "$f" "$ln" "Direct TENANT_KV usage outside src/tools.ts: ${text}"
  done < <(grep -nE 'TENANT_KV\.(get|put|delete|list)' "$f" || true)
done

# Rule A3: No tool input schema may accept orgId / companyId / tenantId / userId.
for f in src/tools.ts src/tasks.ts src/events.ts src/skills.ts src/server.ts; do
  [[ ! -f "$f" ]] && continue
  if ! grep -qE 'InputSchema|argsSchema|ParamsSchema' "$f"; then
    continue
  fi
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A3-tool-input-id" "$f" "$ln" "Forbidden tenant/user identifier field in schema: ${text}"
  done < <(awk '
    /OutputSchema[[:space:]]*=/ { in_schema=0; depth=0; next }
    /(InputSchema|argsSchema|ParamsSchema)[[:space:]]*=/ {
      in_schema=1
      depth=0
    }
    in_schema {
      tmp=$0
      o=gsub(/\{/, "{", tmp)
      c=gsub(/\}/, "}", tmp)
      depth += o - c
      if ($0 ~ /^[[:space:]]*(orgId|org_id|companyId|company_id|tenantId|tenant_id|organizationId|userId|user_id)[[:space:]]*:/) {
        print NR ":" $0
      }
      if (depth <= 0 && $0 ~ /\}/) {
        in_schema=0
        depth=0
      }
    }
  ' "$f")
done

# Rule A4: Secrets (BETTER_AUTH_SECRET, CONFIRM_SECRET) may only be read in src/auth.ts, src/security.ts, src/env.d.ts.
for f in "${SRC_FILES[@]}"; do
  if [[ "$f" == "src/auth.ts" || "$f" == "src/security.ts" || "$f" == "src/env.d.ts" ]]; then
    continue
  fi
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A4-secret-access" "$f" "$ln" "Secret env field referenced outside auth/security modules: ${text}"
  done < <(grep -nE '\b(BETTER_AUTH_SECRET|CONFIRM_SECRET)\b' "$f" || true)
done

# Rule A5: Widgets must stay isolated from server src/, bindings, secrets, and external fetches.
for f in "${WIDGET_FILES[@]}"; do
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A5-widget-isolation" "$f" "$ln" "Widget references forbidden server/secret/driver symbol: ${text}"
  done < <(grep -nE '(\.\./src/|from[[:space:]]+["'\'']pg["'\'']|AUTH_DB|TENANT_KV|HYPERDRIVE|BETTER_AUTH_SECRET|CONFIRM_SECRET|ANTHROPIC_API_KEY)' "$f" || true)
done

# Rule A6: Spec & stack hygiene (no McpAgent, no SDK v1, no wrangler).
for f in "${SRC_FILES[@]}"; do
  while IFS=: read -r ln text; do
    [[ -z "$ln" ]] && continue
    fail_rule "A6-mcp-agent" "$f" "$ln" "Deprecated McpAgent reference in source: ${text}"
  done < <(grep -nE '\bMcpAgent\b' "$f" || true)
done

if grep -q '"@modelcontextprotocol/sdk"' package.json || grep -q '"wrangler"' package.json; then
  fail_rule "A6-package-stack" "package.json" "1" "Forbidden v1 @modelcontextprotocol/sdk or wrangler dependency in package.json."
fi

if [[ ${FAILURES} -gt 0 ]]; then
  echo "Architecture check FAILED with ${FAILURES} violation(s)." >&2
  exit 1
fi

echo "OK: architecture check passed (${#SRC_FILES[@]} src file(s), ${#WIDGET_FILES[@]} widget file(s) verified)."
