import { AsyncLocalStorage } from "node:async_hooks";
import { getActiveTraceContext } from "./observability.ts";

export const COMPANY_ROLES = ["admin", "member"] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

export const TENANT_TIERS = ["shared", "dedicated"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export const DEFAULT_SHARED_BINDING = "HYPERDRIVE";
export const DEFAULT_ENTERPRISE_BINDING = "HYPERDRIVE_ENTERPRISE";

export const DEFAULT_COMPANY_MEMBERS_LIMIT = 50;
export const MAX_COMPANY_MEMBERS_LIMIT = 100;

/**
 * Verified tenant context for a single `/mcp` request.
 * `userId`, `orgId`, and `scopes` come exclusively from the verified OAuth 2.1 JWT;
 * `orgName`, `role`, `tier`, `databaseBinding`, `email`, and `name` are resolved live
 * from D1 (`member` + `tenants`) on every request.
 */
export interface TenantContext {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  tier: TenantTier;
  databaseBinding: string;
  email: string;
  name: string;
  scopes: readonly string[];
}

export type CallerContext = TenantContext;

export interface TenantRoutingRecord {
  orgId: string;
  tier: TenantTier;
  databaseBinding: string;
}

/**
 * Standard tenant envelope carried by background queue messages, Workflow
 * params, MCP Tasks, and Events in Steps 11–15 so handlers re-verify live
 * membership and role before touching any data.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
  traceId?: string;
}

export interface LiveMembershipRecord {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
  name: string;
}

export interface UserMembership {
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  role: string;
}

export interface CompanyMemberRecord {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

export interface ListCompanyMembersResult {
  members: CompanyMemberRecord[];
  count: number;
  hasMore: boolean;
}

// Per-request verified tenant context. Keeping this in AsyncLocalStorage lets
// createMcpHandler stay initialized once at module scope while every request
// builds an isolated McpServer bound to its own verified user, company, role,
// isolation tier, and granted OAuth scopes.
const tenantContextStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenantContext<T>(
  ctx: TenantContext,
  fn: () => Promise<T>,
): Promise<T> {
  return tenantContextStorage.run(ctx, fn);
}

export const runWithCallerContext = runWithTenantContext;

/**
 * Returns the verified tenant context for the active MCP request.
 * Throws fail-closed if invoked outside authenticateMcpRequest.
 */
export function requireTenantContext(): TenantContext {
  const ctx = tenantContextStorage.getStore();
  if (!ctx) {
    throw new Error("MCP handler invoked without a verified tenant context.");
  }
  return ctx;
}

export const requireCallerContext = requireTenantContext;

function assertSafeTenantSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required and cannot be empty.`);
  }
  if (trimmed.length > 128) {
    throw new Error(`${label} exceeds maximum length of 128 characters.`);
  }
  if (/[\s:]/.test(trimmed)) {
    throw new Error(
      `${label} must not contain whitespace or ':' delimiter characters.`,
    );
  }
  return trimmed;
}

/**
 * Builds a tenant-scoped Workers KV / cache key starting with `org:<orgId>:...`
 * so two companies can never read or overwrite each other's cached entries.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: readonly string[]
): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key segment after orgId.");
  }
  const safeParts = parts.map((part, index) =>
    assertSafeTenantSegment(part, `key part[${index}]`),
  );
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a tenant- and user-scoped Durable Object name (`org:<orgId>:user:<userId>`)
 * from the verified TenantContext, never from tool input.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  ...parts: readonly string[]
): string {
  const orgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  const userId = assertSafeTenantSegment(ctx.userId, "userId");
  if (parts.length === 0) {
    return `org:${orgId}:user:${userId}`;
  }
  const safeParts = parts.map((part, index) =>
    assertSafeTenantSegment(part, `object part[${index}]`),
  );
  return `org:${orgId}:user:${userId}:${safeParts.join(":")}`;
}

/**
 * Builds a company-wide Durable Object name (`org:<orgId>:<name>...`) from the
 * verified TenantContext.
 */
export function tenantCompanyObjectName(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: readonly string[]
): string {
  return tenantKey(ctx, ...parts);
}

/**
 * Creates a TenantEnvelope carrying verified `{ orgId, userId, requestId }`
 * for background queues, Workflows, Tasks, and Events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId = crypto.randomUUID(),
): TenantEnvelope {
  const activeTrace = getActiveTraceContext();
  return assertValidTenantEnvelope({
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
    ...(activeTrace?.traceId ? { traceId: activeTrace.traceId } : {}),
  });
}

export function assertValidTenantEnvelope(
  envelope: TenantEnvelope,
): TenantEnvelope {
  const traceId =
    typeof envelope.traceId === "string" && envelope.traceId.trim().length > 0
      ? assertSafeTenantSegment(envelope.traceId, "envelope.traceId")
      : undefined;
  return {
    orgId: assertSafeTenantSegment(envelope.orgId, "envelope.orgId"),
    userId: assertSafeTenantSegment(envelope.userId, "envelope.userId"),
    requestId: assertSafeTenantSegment(
      envelope.requestId,
      "envelope.requestId",
    ),
    ...(traceId ? { traceId } : {}),
  };
}

/**
 * Parses the OAuth `scope` claim from a verified access token into a
 * deduplicated list of non-empty scope strings.
 */
export function parseTokenScopes(scopeClaim: unknown): string[] {
  if (typeof scopeClaim === "string") {
    return [
      ...new Set(
        scopeClaim
          .split(/\s+/)
          .map((scope) => scope.trim())
          .filter(Boolean),
      ),
    ];
  }
  if (Array.isArray(scopeClaim)) {
    return [
      ...new Set(
        scopeClaim
          .filter((entry): entry is string => typeof entry === "string")
          .map((scope) => scope.trim())
          .filter(Boolean),
      ),
    ];
  }
  return [];
}

/**
 * Checks whether the verified OAuth token carries a required scope.
 */
export function hasScope(
  caller: Pick<TenantContext, "scopes">,
  requiredScope: string,
): boolean {
  return caller.scopes.includes(requiredScope);
}

/**
 * Checks whether a live organization role grants admin privileges.
 * Accepts both "admin" (our creatorRole) and "owner" (Better Auth's built-in
 * default) so organization creators always retain admin rights.
 */
export function isCompanyAdmin(role: string): boolean {
  const roles = role
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return roles.includes("admin") || roles.includes("owner");
}

/**
 * Checks whether a live organization role grants order-creation privileges.
 * Any active company `member`, `admin`, or `owner` may create orders when
 * their OAuth token also carries `sales:write`.
 */
export function canCreateCompanyOrders(role: string): boolean {
  const roles = role
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return (
    roles.includes("member") ||
    roles.includes("admin") ||
    roles.includes("owner")
  );
}

function buildPersonalCompanyName(
  name?: string | null,
  email?: string | null,
): string {
  const trimmedName = name?.trim();
  if (trimmedName) {
    return `${trimmedName}'s Company`;
  }
  const emailPrefix = email?.split("@")[0]?.trim();
  if (emailPrefix) {
    return `${emailPrefix}'s Company`;
  }
  return "Personal Company";
}

/**
 * Computes a collision-resistant, deterministic 128-bit hex suffix from a user
 * ID using SHA-256 so distinct IDs (even with punctuation) never collapse to
 * the same personal company identifier.
 */
async function deterministicUserDigest(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(userId),
  );
  const bytes = new Uint8Array(digest).subarray(0, 16);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * Lists all companies a user currently belongs to directly from D1.
 */
export async function getUserMemberships(
  db: D1Database,
  userId: string,
): Promise<UserMembership[]> {
  const result = await db
    .prepare(
      `SELECT m."organizationId" AS organizationId,
              o."name" AS organizationName,
              o."slug" AS organizationSlug,
              m."role" AS role
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."userId" = ?
       ORDER BY m."createdAt" ASC, o."id" ASC`,
    )
    .bind(userId)
    .all<UserMembership>();

  return result.results ?? [];
}

/**
 * Ensures a user belongs to at least one company by creating a personal
 * company with the `admin` role and a default `shared` tenant row on first
 * sign-up or sign-in.
 */
export async function ensurePersonalCompanyForUser(
  db: D1Database,
  user: { id: string; name?: string | null; email?: string | null },
): Promise<UserMembership> {
  const existing = await getUserMemberships(db, user.id);
  if (existing.length > 0) {
    return existing[0]!;
  }

  const now = new Date().toISOString();
  const digest = await deterministicUserDigest(user.id);
  const organizationId = `org_personal_${digest}`;
  const memberId = `mem_personal_${digest}`;
  const organizationName = buildPersonalCompanyName(user.name, user.email);
  const organizationSlug = `personal-${digest}`;

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES (?, ?, ?, ?)`,
      )
      .bind(organizationId, organizationName, organizationSlug, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(memberId, organizationId, user.id, "admin", now),
    db
      .prepare(
        `INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "database_binding", "created_at", "updated_at")
         VALUES (?, 'shared', ?, ?, ?)`,
      )
      .bind(organizationId, DEFAULT_SHARED_BINDING, now, now),
  ]);

  const refreshed = await getUserMemberships(db, user.id);
  return (
    refreshed[0] ?? {
      organizationId,
      organizationName,
      organizationSlug,
      role: "admin",
    }
  );
}

/**
 * Looks up a user's live membership and role in a specific company from D1.
 * Called on every authenticated `/mcp` request so removals and demotions take
 * effect immediately without waiting for token expiration.
 */
export async function getLiveMembership(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<LiveMembershipRecord | null> {
  const row = await db
    .prepare(
      `SELECT m."userId" AS userId,
              m."organizationId" AS orgId,
              o."name" AS orgName,
              m."role" AS role,
              u."email" AS email,
              u."name" AS name
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<LiveMembershipRecord>();

  return row ?? null;
}

/**
 * Resolves a company's isolation tier and Hyperdrive binding name from D1 `tenants`.
 * Defaults to `{ tier: "shared", databaseBinding: "HYPERDRIVE" }` when no explicit
 * row exists yet.
 */
export async function getTenantRouting(
  db: D1Database,
  orgId: string,
): Promise<TenantRoutingRecord> {
  const safeOrgId = assertSafeTenantSegment(orgId, "orgId");
  const row = await db
    .prepare(
      `SELECT "org_id" AS orgId,
              "tier" AS tier,
              "database_binding" AS databaseBinding
       FROM "tenants"
       WHERE "org_id" = ?
       LIMIT 1`,
    )
    .bind(safeOrgId)
    .first<{ orgId: string; tier: string; databaseBinding: string }>();

  if (!row) {
    return {
      orgId: safeOrgId,
      tier: "shared",
      databaseBinding: DEFAULT_SHARED_BINDING,
    };
  }

  const tier = row.tier as TenantTier;
  if (!TENANT_TIERS.includes(tier)) {
    throw new Error(`Invalid tenant tier configured for company "${safeOrgId}".`);
  }

  const binding = row.databaseBinding.trim();
  if (!binding) {
    throw new Error(`Missing database binding for company "${safeOrgId}".`);
  }

  return {
    orgId: safeOrgId,
    tier,
    databaseBinding: binding,
  };
}

/**
 * Upserts a company's isolation tier and database binding in D1 `tenants`.
 */
export async function setTenantRouting(
  db: D1Database,
  orgId: string,
  tier: TenantTier,
  databaseBinding = tier === "dedicated"
    ? DEFAULT_ENTERPRISE_BINDING
    : DEFAULT_SHARED_BINDING,
): Promise<void> {
  const safeOrgId = assertSafeTenantSegment(orgId, "orgId");
  if (!TENANT_TIERS.includes(tier)) {
    throw new Error(`Unsupported tenant tier "${tier}".`);
  }
  const safeBinding = databaseBinding.trim();
  if (!/^HYPERDRIVE(?:_[A-Z0-9_]+)?$/.test(safeBinding)) {
    throw new Error(`Invalid Hyperdrive binding name "${databaseBinding}".`);
  }
  if (tier === "shared" && safeBinding !== DEFAULT_SHARED_BINDING) {
    throw new Error(
      "Shared tier must use the shared HYPERDRIVE binding.",
    );
  }
  if (tier === "dedicated" && safeBinding === DEFAULT_SHARED_BINDING) {
    throw new Error(
      "Dedicated tier cannot share the HYPERDRIVE binding.",
    );
  }

  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "created_at", "updated_at")
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT ("org_id") DO UPDATE SET
         "tier" = excluded."tier",
         "database_binding" = excluded."database_binding",
         "updated_at" = excluded."updated_at"`,
    )
    .bind(safeOrgId, tier, safeBinding, now, now)
    .run();
}

/**
 * Resolves the complete verified TenantContext (`orgId`, `userId`, `role`, `tier`,
 * `databaseBinding`, `scopes`) once per `/mcp` request from verified JWT claims
 * and live D1 state.
 */
export async function resolveTenantContext(
  db: D1Database,
  params: {
    userId: string;
    orgId: string;
    scopes: readonly string[];
  },
): Promise<TenantContext | null> {
  const liveMembership = await getLiveMembership(
    db,
    params.orgId,
    params.userId,
  );
  if (!liveMembership) {
    return null;
  }

  const routing = await getTenantRouting(db, liveMembership.orgId);
  return {
    ...liveMembership,
    tier: routing.tier,
    databaseBinding: routing.databaseBinding,
    scopes: params.scopes,
  };
}

/**
 * Lists active members of a single verified company from D1, bounded to `limit`
 * rows so tool responses stay small enough for a model's context window.
 */
export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
  limit = DEFAULT_COMPANY_MEMBERS_LIMIT,
): Promise<ListCompanyMembersResult> {
  const clampedLimit = Math.max(
    1,
    Math.min(Math.trunc(limit), MAX_COMPANY_MEMBERS_LIMIT),
  );
  const result = await db
    .prepare(
      `SELECT m."userId" AS userId,
              u."name" AS name,
              u."email" AS email,
              m."role" AS role,
              m."createdAt" AS joinedAt
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ?
       ORDER BY m."createdAt" ASC, u."email" ASC
       LIMIT ?`,
    )
    .bind(orgId, clampedLimit + 1)
    .all<CompanyMemberRecord>();

  const rows = result.results ?? [];
  const hasMore = rows.length > clampedLimit;
  const members = hasMore ? rows.slice(0, clampedLimit) : rows;
  return {
    members,
    count: members.length,
    hasMore,
  };
}

export async function getActiveOrganizationIdForSession(
  db: D1Database,
  sessionId: string,
  fallbackActiveOrgId?: unknown,
): Promise<string | undefined> {
  const row = await db
    .prepare(
      `SELECT "activeOrganizationId" AS activeOrganizationId FROM "session" WHERE "id" = ? LIMIT 1`,
    )
    .bind(sessionId)
    .first<{ activeOrganizationId: string | null }>();

  if (row?.activeOrganizationId) {
    return row.activeOrganizationId;
  }

  return typeof fallbackActiveOrgId === "string" &&
    fallbackActiveOrgId.length > 0
    ? fallbackActiveOrgId
    : undefined;
}

export async function setSessionActiveOrganization(
  db: D1Database,
  sessionId: string,
  organizationId: string,
): Promise<void> {
  await db
    .prepare(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?`)
    .bind(organizationId, sessionId)
    .run();
}
