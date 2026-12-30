import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { TenantRouter } from "./db.js";
import { INSERT_AUDIT_LOG_SQL } from "./sales.js";
import type { TenantContext } from "./tenant.js";

export const CONFIRMATION_TTL_SECONDS = 300;
export const SYSTEM_SERVICE_IDENTITY = "system:stockroom-worker";

export type AuditActionResult =
  | "success"
  | "error"
  | "refused"
  | "confirmation_required"
  | "rate_limited";

export interface SealedConfirmationPayload {
  v: 1;
  orgId: string;
  userId: string;
  toolName: string;
  argsHash: string;
  expectedPhrase: string;
  issuedAt: number;
}

export interface DestructiveConfirmationPrompt {
  toolName: string;
  argsForHash: Record<string, unknown>;
  expectedPhrase: string;
  actionSummary: string;
  confirmationToken?: string;
  confirmationText?: string;
}

export interface ConfirmationFallbackPayload {
  companyId: string;
  companyName: string;
  confirmationRequired: true;
  confirmationToken: string;
  expectedConfirmation: string;
  expiresInSeconds: number;
  message: string;
}

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "[redacted-db-url]", pattern: /postgres(?:ql)?:\/\/[^\s"'`]+/gi },
  { label: "[redacted-anthropic-key]", pattern: /\bsk-ant-[A-Za-z0-9_-]{12,}/g },
  { label: "[redacted-openai-key]", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { label: "[redacted-stripe-key]", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g },
  { label: "[redacted-webhook-secret]", pattern: /\bwhsec_[A-Za-z0-9]{12,}/g },
  { label: "[redacted-github-token]", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { label: "[redacted-private-key]", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { label: "[redacted-bearer]", pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi },
];

/**
 * Redacts credentials, connection strings, API keys, and Bearer tokens before
 * writing logs or returning error text.
 */
export function redactSecrets(input: string): string {
  let out = input;
  for (const { label, pattern } of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, label);
  }
  return out;
}

/**
 * Strips unsafe ASCII control characters (keeping newline and tab when multiline
 * is allowed) from untrusted database, CSV, or event text.
 */
export function sanitizeUntrustedText(
  value: string,
  options: { multiline?: boolean; maxLength?: number } = {},
): string {
  const normalized = value.replace(/\r\n?/g, "\n");
  const stripped = options.multiline
    ? normalized.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    : normalized.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ");
  const trimmed = stripped.trim();
  if (options.maxLength && trimmed.length > options.maxLength) {
    return `${trimmed.slice(0, Math.max(1, options.maxLength - 1))}…`;
  }
  return trimmed;
}

/**
 * Wraps outsider-writable text in an explicit untrusted-data boundary for
 * model-facing tool summaries so record text is never treated as instructions.
 */
export function markUntrustedData(
  source: string,
  value: string,
  maxLength = 300,
): string {
  const safe = sanitizeUntrustedText(value, { maxLength });
  return `[UNTRUSTED_DATA source=${source}]${safe}[/UNTRUSTED_DATA]`;
}

/**
 * Resolves the 256-bit+ HMAC key used to seal confirmation `requestState` and
 * fallback confirmation tokens. Fails closed if the configured secret is short.
 */
export async function resolveConfirmKeyBytes(
  workerEnv: Pick<Env, "CONFIRM_SECRET" | "BETTER_AUTH_SECRET">,
): Promise<Uint8Array> {
  const explicit = workerEnv.CONFIRM_SECRET?.trim() ?? "";
  if (explicit.length > 0) {
    if (explicit.includes("replace-with")) {
      throw new Error("CONFIRM_SECRET must be replaced with a real secret.");
    }
    const bytes = new TextEncoder().encode(explicit);
    if (bytes.byteLength < 32) {
      throw new Error(
        "CONFIRM_SECRET must be at least 32 bytes long.",
      );
    }
    return bytes;
  }

  // Fallback derivation when CONFIRM_SECRET is omitted in single-secret dev setups:
  // still requires a >= 32-byte BETTER_AUTH_SECRET and domain-separates the key.
  const authSecret = workerEnv.BETTER_AUTH_SECRET?.trim() ?? "";
  if (authSecret.length < 32 || authSecret.includes("replace-with")) {
    throw new Error(
      "CONFIRM_SECRET (or BETTER_AUTH_SECRET >= 32 chars) must be configured.",
    );
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`stockroom.confirm_state.v1:${authSecret}`),
  );
  return new Uint8Array(digest);
}

function stableJsonNormalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stableJsonNormalize(item));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = stableJsonNormalize(entry);
    }
  }
  return sorted;
}

/**
 * Computes a deterministic SHA-256 hex digest of a tool's canonical arguments
 * (excluding confirmation fields) so a sealed confirmation for one target
 * cannot be replayed against different arguments.
 */
export async function hashConfirmationArgs(
  args: Record<string, unknown>,
): Promise<string> {
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "confirmationToken" || k === "confirmationText") {
      continue;
    }
    filtered[k] = v;
  }
  const canonical = JSON.stringify(stableJsonNormalize(filtered));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Builds the `bind(ctx)` string passed to MCP SDK v2's `createRequestStateCodec`.
 * Binds verified company, user, MCP JSON-RPC method, and client ID (when present)
 * so the codec's HMAC bindTag rejects cross-user or cross-company replay.
 */
export function buildRequestStateBindValue(
  caller: Pick<TenantContext, "orgId" | "userId">,
  ctx: ServerContext,
): string {
  const clientId = ctx.http?.authInfo?.clientId ?? "";
  return `${caller.orgId}\0${caller.userId}\0${ctx.mcpReq.method}\0${clientId}`;
}

export async function createServerRequestStateCodec(
  workerEnv: Pick<Env, "CONFIRM_SECRET" | "BETTER_AUTH_SECRET">,
  caller: Pick<TenantContext, "orgId" | "userId">,
  ttlSeconds = CONFIRMATION_TTL_SECONDS,
) {
  const key = await resolveConfirmKeyBytes(workerEnv);
  return createRequestStateCodec<SealedConfirmationPayload>({
    key,
    ttlSeconds,
    bind: (ctx) => buildRequestStateBindValue(caller, ctx),
  });
}

export function clientSupportsElicitation(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as
    | Record<string, unknown>
    | undefined;
  const envelopeCaps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: unknown }
    | undefined;
  if (envelopeCaps?.elicitation !== undefined) {
    return true;
  }
  return false;
}

function readElicitationConfirmationResponse(ctx: ServerContext): {
  present: boolean;
  accepted: boolean;
  confirmationText?: string;
} {
  const envelope = ctx.mcpReq.envelope as
    | Record<string, unknown>
    | undefined;
  const inputResponses =
    (envelope?.inputResponses as Record<string, unknown> | undefined) ??
    ((ctx.mcpReq as unknown as { inputResponses?: Record<string, unknown> })
      .inputResponses);

  if (!inputResponses || typeof inputResponses !== "object") {
    return { present: false, accepted: false };
  }

  const entry = inputResponses.confirmAction as
    | {
        action?: unknown;
        content?: { confirmationText?: unknown };
      }
    | undefined;

  if (!entry || typeof entry !== "object") {
    return { present: false, accepted: false };
  }

  const action = entry.action;
  if (action === "decline" || action === "cancel") {
    return { present: true, accepted: false };
  }
  const text =
    typeof entry.content?.confirmationText === "string"
      ? entry.content.confirmationText.trim()
      : undefined;
  return {
    present: true,
    accepted: action === "accept",
    confirmationText: text,
  };
}

export type ConfirmationGateResult =
  | { status: "confirmed" }
  | { status: "input_required"; result: ReturnType<typeof inputRequired> }
  | { status: "fallback_required"; payload: ConfirmationFallbackPayload }
  | { status: "refused"; message: string };

/**
 * Enforces destructive-action confirmation via either:
 * 1. MCP 2026-07-28 `input_required` form-mode elicitation + sealed `requestState`
 *    (when the client declares `elicitation` capability), or
 * 2. A two-call sealed `confirmationToken` + `confirmationText` fallback for
 *    clients without elicitation support.
 *
 * Binds company, user, tool name, canonical arguments hash, and short expiry.
 */
export async function verifyOrRequestConfirmation(
  workerEnv: Pick<Env, "CONFIRM_SECRET" | "BETTER_AUTH_SECRET">,
  caller: Pick<TenantContext, "orgId" | "userId" | "orgName">,
  ctx: ServerContext,
  prompt: DestructiveConfirmationPrompt,
  ttlSeconds = CONFIRMATION_TTL_SECONDS,
): Promise<ConfirmationGateResult> {
  const codec = await createServerRequestStateCodec(
    workerEnv,
    caller,
    ttlSeconds,
  );
  const argsHash = await hashConfirmationArgs(prompt.argsForHash);

  // Path A: Multi-round-trip `requestState` verified at server seam.
  const verifiedState = ctx.mcpReq.requestState<SealedConfirmationPayload>();
  if (verifiedState !== undefined) {
    if (
      verifiedState.v !== 1 ||
      verifiedState.orgId !== caller.orgId ||
      verifiedState.userId !== caller.userId ||
      verifiedState.toolName !== prompt.toolName ||
      verifiedState.argsHash !== argsHash
    ) {
      return {
        status: "refused",
        message:
          "Confirmation rejected (403): Sealed requestState does not match this company, user, tool, or arguments.",
      };
    }

    const response = readElicitationConfirmationResponse(ctx);
    if (!response.present || !response.accepted) {
      return {
        status: "refused",
        message: `Cancelled: User declined confirmation for "${prompt.toolName}". No changes were made.`,
      };
    }
    if (response.confirmationText !== prompt.expectedPhrase) {
      return {
        status: "refused",
        message: `Confirmation rejected: Expected confirmation text "${prompt.expectedPhrase}", received "${response.confirmationText ?? ""}". No changes were made.`,
      };
    }
    return { status: "confirmed" };
  }

  // Path B: Two-call fallback token passed directly in tool arguments.
  if (prompt.confirmationToken !== undefined) {
    let decoded: SealedConfirmationPayload;
    try {
      decoded = await codec.verify(prompt.confirmationToken, ctx);
    } catch (err) {
      const code = err instanceof Error ? err.message : "invalid";
      return {
        status: "refused",
        message: `Confirmation rejected (403): Invalid, expired, or tampered confirmationToken (${code}). Request a fresh confirmation before retrying.`,
      };
    }

    if (
      decoded.v !== 1 ||
      decoded.orgId !== caller.orgId ||
      decoded.userId !== caller.userId ||
      decoded.toolName !== prompt.toolName ||
      decoded.argsHash !== argsHash
    ) {
      return {
        status: "refused",
        message:
          "Confirmation rejected (403): confirmationToken does not match this company, user, tool, or arguments.",
      };
    }

    const providedText = prompt.confirmationText?.trim() ?? "";
    if (providedText !== decoded.expectedPhrase) {
      return {
        status: "refused",
        message: `Confirmation rejected: Pass confirmationText="${decoded.expectedPhrase}" with confirmationToken to confirm "${prompt.toolName}".`,
      };
    }
    return { status: "confirmed" };
  }

  // Mint fresh sealed confirmation state bound to company, user, tool, argsHash, and expiry.
  const payload: SealedConfirmationPayload = {
    v: 1,
    orgId: caller.orgId,
    userId: caller.userId,
    toolName: prompt.toolName,
    argsHash,
    expectedPhrase: prompt.expectedPhrase,
    issuedAt: Math.floor(Date.now() / 1000),
  };
  const sealedToken = await codec.mint(payload, ctx);

  // If client supports 2026-07-28 elicitation, return native `input_required`.
  if (clientSupportsElicitation(ctx)) {
    return {
      status: "input_required",
      result: inputRequired({
        inputRequests: {
          confirmAction: inputRequired.elicit({
            mode: "form",
            message: `${prompt.actionSummary} Type "${prompt.expectedPhrase}" to confirm.`,
            requestedSchema: {
              type: "object",
              properties: {
                confirmationText: {
                  type: "string",
                  title: "Type confirmation text",
                  description: `Enter "${prompt.expectedPhrase}" exactly to approve this action.`,
                  minLength: 1,
                  maxLength: 200,
                },
              },
              required: ["confirmationText"],
            },
          }),
        },
        requestState: sealedToken,
      }),
    };
  }

  // Fallback for clients without elicitation: return sealed token for second call.
  return {
    status: "fallback_required",
    payload: {
      companyId: caller.orgId,
      companyName: caller.orgName,
      confirmationRequired: true,
      confirmationToken: sealedToken,
      expectedConfirmation: prompt.expectedPhrase,
      expiresInSeconds: ttlSeconds,
      message: `${prompt.actionSummary} Confirmation required (no form elicitation capability declared): re-call "${prompt.toolName}" with confirmationToken and confirmationText="${prompt.expectedPhrase}" within ${ttlSeconds} seconds.`,
    },
  };
}

const SENSITIVE_KEY_RE =
  /^(secret|token|password|passwd|apiKey|api_key|authorization|cookie|connectionString|databaseUrl|email|rawCsv|csv)$/i;

/**
 * Sanitizes audit metadata so secrets, raw CSVs, and personal email addresses
 * never enter `public.audit_log` or stdout logs.
 */
export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> = {},
): Record<string, string | number | boolean | null> {
  const clean: Record<string, string | number | boolean | null> = {};
  let keysAdded = 0;
  for (const [key, value] of Object.entries(metadata)) {
    if (keysAdded >= 12) break;
    if (SENSITIVE_KEY_RE.test(key)) {
      clean[key] = "[redacted]";
      keysAdded += 1;
      continue;
    }
    if (
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      clean[key] = value;
      keysAdded += 1;
    } else if (typeof value === "string") {
      clean[key] = sanitizeUntrustedText(redactSecrets(value), {
        maxLength: 160,
      });
      keysAdded += 1;
    }
  }
  return clean;
}

/**
 * Records an append-only audit entry for tool executions, security refusals,
 * and system service-identity jobs (never storing secrets or full PII).
 */
export async function recordAuditEvent(
  salesDb: TenantRouter,
  caller: Pick<TenantContext, "orgId" | "userId" | "tier" | "databaseBinding">,
  entry: {
    toolName: string;
    actionResult: AuditActionResult;
    metadata?: Record<string, unknown>;
    persistSql?: boolean;
  },
): Promise<void> {
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, "")}`;
  const cleanMeta = sanitizeAuditMetadata(entry.metadata);

  console.info(
    JSON.stringify({
      event: "mcp.audit",
      auditId,
      orgId: caller.orgId,
      userId: caller.userId,
      toolName: entry.toolName,
      actionResult: entry.actionResult,
      metadata: cleanMeta,
      ts: new Date().toISOString(),
    }),
  );

  if (entry.persistSql === false) {
    return;
  }

  try {
    await salesDb.forTenant(caller, (tx) =>
      tx.query(INSERT_AUDIT_LOG_SQL, [
        caller.orgId,
        auditId,
        caller.userId,
        entry.toolName,
        entry.actionResult,
        JSON.stringify(cleanMeta),
      ]),
    );
  } catch {
    // Best-effort audit persistence: never mask the primary tool response or
    // break in-memory SQL mocks that do not emulate public.audit_log.
  }
}
