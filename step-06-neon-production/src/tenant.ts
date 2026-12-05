import { AsyncLocalStorage } from "node:async_hooks";

export const COMPANY_ROLES = ["admin", "member"] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

export const DEFAULT_COMPANY_MEMBERS_LIMIT = 50;
export const MAX_COMPANY_MEMBERS_LIMIT = 100;

/**
 * Verified caller identity for a single `/mcp` request.
 * `userId`, `orgId`, and `scopes` come exclusively from the verified OAuth 2.1 JWT;
 * `orgName`, `role`, `email`, and `name` are loaded live from D1 on every request.
 */
export interface CallerContext {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
  name: string;
  scopes: readonly string[];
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

// Per-request verified caller identity. Keeping this in AsyncLocalStorage lets
// createMcpHandler stay initialized once at module scope while every request
// builds an isolated McpServer bound to its own verified user, company, role,
// and granted OAuth scopes.
const callerContextStorage = new AsyncLocalStorage<CallerContext>();

export function runWithCallerContext<T>(
  caller: CallerContext,
  fn: () => Promise<T>,
): Promise<T> {
  return callerContextStorage.run(caller, fn);
}

/**
 * Returns the verified caller context for the active MCP request.
 * Throws fail-closed if invoked outside authenticateMcpRequest.
 */
export function requireCallerContext(): CallerContext {
  const caller = callerContextStorage.getStore();
  if (!caller) {
    throw new Error("MCP handler invoked without a verified caller context.");
  }
  return caller;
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
  caller: Pick<CallerContext, "scopes">,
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
 * company with the `admin` role on their first sign-up or sign-in.
 *
 * Uses a SHA-256 deterministic key with `INSERT OR IGNORE` so concurrent calls
 * for the same brand-new user are idempotent and collision-resistant.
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
