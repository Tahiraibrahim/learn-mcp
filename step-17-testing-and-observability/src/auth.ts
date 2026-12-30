import type { AuthInfo } from "@modelcontextprotocol/server";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/server";
import { cimd } from "@better-auth/cimd";
import { classifyHost, isLoopbackHost } from "@better-auth/core/utils/host";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import {
  ensurePersonalCompanyForUser,
  getActiveOrganizationIdForSession,
  getLiveMembership,
  getUserMemberships,
  parseTokenScopes,
  resolveTenantContext,
  runWithTenantContext,
  setSessionActiveOrganization,
  type TenantContext,
} from "./tenant.js";

export const RESOURCE_SCOPES = ["sales:read", "sales:write"] as const;

export const OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  ...RESOURCE_SCOPES,
] as const;

export interface ResolvedAuthConfig {
  origin: string;
  issuer: string;
  mcpResourceUrl: string;
  secret: string;
}

const CIMD_FETCH_TIMEOUT_MS = 5_000;

export interface AuthConfigEnv {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
}

/**
 * Resolves and validates canonical auth configuration from Worker bindings.
 * Failing closed on missing secrets, placeholder URLs, or non-HTTPS public
 * origins prevents Host-header spoofing and broken OAuth issuer metadata.
 */
export function resolveAuthConfig(workerEnv: AuthConfigEnv): ResolvedAuthConfig {
  const secret = workerEnv.BETTER_AUTH_SECRET?.trim() ?? "";
  if (secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET must be configured with at least 32 characters.",
    );
  }

  const rawUrl = workerEnv.BETTER_AUTH_URL?.trim() ?? "";
  if (!rawUrl || rawUrl.includes("YOUR_SUBDOMAIN")) {
    throw new Error(
      "BETTER_AUTH_URL must be configured with your real Worker URL (replace YOUR_SUBDOMAIN).",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("BETTER_AUTH_URL must be a valid absolute URL.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("BETTER_AUTH_URL must not contain credentials.");
  }

  const isSecure =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!isSecure) {
    throw new Error(
      "BETTER_AUTH_URL must use https:// (http:// is allowed only on localhost/127.0.0.1).",
    );
  }

  const origin = parsed.origin;
  return {
    origin,
    issuer: `${origin}/api/auth`,
    mcpResourceUrl: `${origin}/mcp`,
    secret,
  };
}

/**
 * Validates that a CIMD metadata URL targets a public HTTPS host using Better
 * Auth's RFC 6890 / IANA special-purpose host classifier (`classifyHost`,
 * covering IPv4, IPv6, IPv4-mapped IPv6, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`,
 * cloud-metadata hosts, and trailing DNS dots), plus local/single-label FQDN
 * checks. Paired with Cloudflare Workers' `global_fetch_strictly_public` flag
 * at the network boundary.
 */
function assertSafePublicHttpsUrl(url: URL): void {
  if (url.protocol !== "https:") {
    throw new TypeError("CIMD metadata URL must use HTTPS.");
  }
  if (url.username || url.password || url.hash) {
    throw new TypeError(
      "CIMD metadata URL must not contain credentials or fragments.",
    );
  }

  const classified = classifyHost(url.hostname);
  if (classified.kind !== "public") {
    throw new TypeError(
      `CIMD metadata URL must target a public host (rejected: ${classified.kind}).`,
    );
  }

  if (classified.literal === "fqdn") {
    const fqdn = classified.canonical;
    if (
      !fqdn.includes(".") ||
      fqdn.endsWith(".local") ||
      fqdn.endsWith(".internal")
    ) {
      throw new TypeError(
        "CIMD metadata URL must use a fully qualified public domain name.",
      );
    }
  }
}

/**
 * Edge-safe CIMD metadata fetcher for Cloudflare Workers.
 * Enforces HTTPS, GET/HEAD only, RFC 6890 host classification, a 5-second
 * timeout, and manual redirects so Better Auth rejects 3xx responses.
 */
export const workersCimdFetch: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const webRequest = new Request(input, init);
  const url = new URL(webRequest.url);
  assertSafePublicHttpsUrl(url);

  const method = webRequest.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new TypeError("CIMD metadata transport supports only GET and HEAD.");
  }

  const timeoutSignal = AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS);
  const callerSignal = init?.signal ?? webRequest.signal;
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal;

  return fetch(webRequest, { redirect: "manual", signal });
};

/**
 * Builds the Better Auth instance for the current Worker request, backed by
 * Cloudflare D1 (`AUTH_DB`), with OAuth 2.1 for MCP (`@better-auth/mcp`),
 * Client ID Metadata Documents (`@better-auth/cimd`), public DCR fallback,
 * JWT signing (`jwt`), and multi-tenant companies/roles (`organization`).
 */
export function createAuth(workerEnv: Env) {
  const config = resolveAuthConfig(workerEnv);

  return betterAuth({
    // Cloudflare D1 is supported natively by Better Auth 1.7+.
    database: workerEnv.AUTH_DB,
    secret: config.secret,
    baseURL: config.origin,
    basePath: "/api/auth",
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensurePersonalCompanyForUser(workerEnv.AUTH_DB, user);
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (session.activeOrganizationId) {
              return;
            }
            const userRow = await workerEnv.AUTH_DB.prepare(
              `SELECT "id", "name", "email" FROM "user" WHERE "id" = ? LIMIT 1`,
            )
              .bind(session.userId)
              .first<{ id: string; name: string | null; email: string | null }>();

            const membership = await ensurePersonalCompanyForUser(
              workerEnv.AUTH_DB,
              userRow ?? { id: session.userId },
            );

            return {
              data: {
                ...session,
                activeOrganizationId: membership.organizationId,
              },
            };
          },
        },
      },
    },
    plugins: [
      // Issues asymmetric JWKS keys so access tokens are verified in-process
      // and publishable at /api/auth/jwks.
      jwt(),

      // Models companies (tenants) and roles. New company creators get "admin".
      organization({
        creatorRole: "admin",
      }),

      // Turns this Worker into an MCP OAuth 2.1 Authorization Server + RFC 9728
      // Protected Resource Metadata provider.
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: config.mcpResourceUrl,
        scopes: [...OAUTH_SCOPES],
        // Keep public DCR enabled as the spec-allowed fallback for MCP clients
        // that have not yet migrated to CIMD.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Allows native clients (e.g. local MCP Inspector on http://localhost)
        // that omit application_type while keeping strict web redirect rules.
        clientRegistrationDefaultApplicationType: "infer",
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            let memberships = await getUserMemberships(
              workerEnv.AUTH_DB,
              user.id,
            );
            if (memberships.length === 0) {
              memberships = [
                await ensurePersonalCompanyForUser(workerEnv.AUTH_DB, user),
              ];
            }

            const activeOrgId = await getActiveOrganizationIdForSession(
              workerEnv.AUTH_DB,
              session.id,
              session.activeOrganizationId,
            );
            const hasValidActiveOrg = memberships.some(
              (membership) => membership.organizationId === activeOrgId,
            );

            if (memberships.length === 1) {
              const onlyOrg = memberships[0]!;
              if (activeOrgId !== onlyOrg.organizationId) {
                await setSessionActiveOrganization(
                  workerEnv.AUTH_DB,
                  session.id,
                  onlyOrg.organizationId,
                );
              }
              return false;
            }

            // Multi-company user: require an explicit company choice on connect
            // so the issued token is pinned to the chosen company.
            return !isContinuation || !hasValidActiveOrg;
          },
          consentReferenceId: async ({ user, session }) => {
            let memberships = await getUserMemberships(
              workerEnv.AUTH_DB,
              user.id,
            );
            if (memberships.length === 0) {
              memberships = [
                await ensurePersonalCompanyForUser(workerEnv.AUTH_DB, user),
              ];
            }

            const activeOrgId = await getActiveOrganizationIdForSession(
              workerEnv.AUTH_DB,
              session.id,
              session.activeOrganizationId,
            );
            const selected =
              memberships.find(
                (membership) => membership.organizationId === activeOrgId,
              ) ?? (memberships.length === 1 ? memberships[0] : undefined);

            if (!selected) {
              throw new Error(
                "A valid company must be selected before granting MCP access.",
              );
            }

            return selected.organizationId;
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user?.id || !referenceId) {
            return {};
          }
          // Verify the user belongs to referenceId at token issuance time, and
          // bind only org_id into the JWT. Live role and membership are still
          // re-checked in D1 on every /mcp call.
          const live = await getLiveMembership(
            workerEnv.AUTH_DB,
            referenceId,
            user.id,
          );
          if (!live) {
            return {};
          }
          return {
            org_id: live.orgId,
          };
        },
      }),

      // Preferred MCP 2026-07-28 client registration via Client ID Metadata Documents.
      cimd({
        fetchClientMetadataResource: workersCimdFetch,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;

function jsonRpcErrorResponse(
  status: number,
  message: string,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message,
      },
      id: null,
    }),
    { status, headers },
  );
}

function audienceMatches(audClaim: unknown, expectedResource: string): boolean {
  const normalize = (val: string) => val.trim().replace(/\/+$/, "");
  const expected = normalize(expectedResource);
  if (typeof audClaim === "string") {
    return normalize(audClaim) === expected;
  }
  if (Array.isArray(audClaim)) {
    return audClaim.some(
      (entry) => typeof entry === "string" && normalize(entry) === expected,
    );
  }
  return false;
}

/**
 * Protects `/mcp`:
 * 1. Verifies the OAuth 2.1 Bearer JWT (signature via JWKS, issuer, exact
 *    RFC 8707 audience = `<origin>/mcp`, and expiry). Missing/invalid tokens
 *    receive HTTP 401 with the RFC 9728 `WWW-Authenticate` discovery challenge
 *    hinting `sales:read` and `sales:write`.
 * 2. Extracts `sub` (userId), `org_id` (company chosen at connect time), and
 *    verified OAuth `scope` claims from the token — never from tool arguments,
 *    and never passes the raw Bearer token downstream.
 * 3. Re-checks the D1 `member` and `tenants` tables on every request so user
 *    removal, role demotion, or tier routing takes effect immediately.
 */
export function authenticateMcpRequest(
  request: Request,
  workerEnv: Env,
  onAuthorized: (
    request: Request,
    caller: TenantContext,
    authInfo: AuthInfo,
  ) => Promise<Response>,
): Promise<Response> {
  const config = resolveAuthConfig(workerEnv);
  const auth = createAuth(workerEnv);
  const resourceUrl = new URL(config.mcpResourceUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);

  const protectedHandler = requireMcpAuth(
    auth,
    async (req, claims) => {
      if (
        typeof claims.iss === "string" &&
        claims.iss.trim() !== "" &&
        claims.iss.trim().replace(/\/+$/, "") !== config.issuer
      ) {
        return jsonRpcErrorResponse(
          401,
          "Access token issuer does not match this server.",
          {
            "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
          },
        );
      }

      if (claims.aud !== undefined && !audienceMatches(claims.aud, config.mcpResourceUrl)) {
        return jsonRpcErrorResponse(
          401,
          "Access token audience is not valid for this MCP server.",
          {
            "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
          },
        );
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      if (typeof claims.exp === "number" && claims.exp <= nowSeconds) {
        return jsonRpcErrorResponse(401, "Access token has expired.", {
          "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
        });
      }

      const userId = typeof claims.sub === "string" ? claims.sub.trim() : "";
      const orgId =
        typeof claims.org_id === "string" ? claims.org_id.trim() : "";

      if (!userId || !orgId) {
        return jsonRpcErrorResponse(
          403,
          "Access token is missing verified user or company binding. Reconnect and select a company.",
        );
      }

      const scopes = parseTokenScopes(claims.scope);
      const caller = await resolveTenantContext(workerEnv.AUTH_DB, {
        userId,
        orgId,
        scopes,
      });
      if (!caller) {
        return jsonRpcErrorResponse(
          403,
          "You are no longer an active member of the company authorized for this connection.",
        );
      }

      // Never pass the raw user Bearer token downstream; expose only non-secret
      // verified metadata to SDK v2's `requireScopes` challenge gate.
      const authInfo: AuthInfo = {
        token: "[verified-in-process]",
        clientId:
          typeof claims.client_id === "string" && claims.client_id.trim()
            ? claims.client_id.trim()
            : typeof claims.azp === "string" && claims.azp.trim()
              ? claims.azp.trim()
              : "mcp-client",
        scopes,
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: resourceUrl,
        resourceMetadataUrl,
      };

      return runWithTenantContext(caller, () =>
        onAuthorized(req, caller, authInfo),
      );
    },
    {
      resource: config.mcpResourceUrl,
      issuer: config.issuer,
      challengeScopes: RESOURCE_SCOPES,
    },
  );

  return protectedHandler(request);
}
