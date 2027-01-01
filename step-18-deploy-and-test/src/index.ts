import { env } from "cloudflare:workers";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { authenticateMcpRequest, createAuth } from "./auth.js";
import { handleAuthPageRequest } from "./auth-pages.js";
import { createTenantRouter } from "./db.js";
import {
  EVENTS_DLQ_NAME,
  EVENTS_QUEUE_NAME,
  handleEventsDlqBatch,
  handleEventsQueueBatch,
} from "./events.js";
import {
  ORDER_IMPORTS_DLQ_NAME,
  handleOrderImportBatch,
  handleOrderImportDlqBatch,
} from "./imports.js";
import { createServer } from "./server.js";
import { requireTenantContext } from "./tenant.js";
export { CompanyEvents } from "./company-events.js";
export { SalesReportWorkflow } from "./reports.js";
export { UserState } from "./user-state.js";

// The handler is created once at module startup; it invokes the factory on
// every authenticated request using the AsyncLocalStorage TenantContext bound
// by authenticateMcpRequest(). Auth + tenant routing metadata stay in D1,
// per-company settings cache uses KV under tenantKey(), and business sales data
// routes through TenantRouter to shared or dedicated Neon Postgres via Hyperdrive.
const mcpHandler: StatelessMcpHandler = createMcpHandler(
  () => {
    const caller = requireTenantContext();
    const salesDb = createTenantRouter(env);
    return createServer(salesDb, env, caller);
  },
  {
    route: "/mcp",
    // Authentication on /mcp is strictly Bearer JWT (never cookies). CORS is
    // handled explicitly at the Worker boundary so both 200 and 401 responses
    // expose WWW-Authenticate consistently to browser-based MCP clients.
    corsOptions: false,
    allowedOriginHostnames: "*",
  },
);

const PUBLIC_OAUTH_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS, HEAD",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

// Public non-cookie OAuth protocol paths that browser-based MCP clients
// (such as MCP Inspector) call cross-origin. Cookie-authenticated endpoints
// (/api/auth/sign-in/*, /sign-up/*, /oauth2/consent, /oauth2/continue,
// /organization/*) deliberately receive NO wildcard CORS headers.
const PUBLIC_OAUTH_API_PATHS = new Set([
  "/api/auth/jwks",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
  "/api/auth/oauth2/introspect",
  "/api/auth/oauth2/userinfo",
]);

function isPublicCorsPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/api/auth/.well-known/") ||
    PUBLIC_OAUTH_API_PATHS.has(pathname)
  );
}

function withHeaders(
  response: Response,
  extraHeaders: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    workerEnv: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // Answer CORS preflight for /mcp, discovery metadata, and public OAuth
    // token/registration endpoints before auth checks.
    if (request.method === "OPTIONS" && isPublicCorsPath(pathname)) {
      return new Response(null, {
        status: 204,
        headers: PUBLIC_OAUTH_CORS_HEADERS,
      });
    }

    // Browser sign-in, company selection, OAuth consent, and invitation acceptance pages.
    if (
      pathname === "/login" ||
      pathname === "/select-organization" ||
      pathname === "/consent" ||
      pathname === "/accept-invitation"
    ) {
      return handleAuthPageRequest(request, workerEnv);
    }

    // OAuth 2.1 & MCP discovery metadata endpoints:
    // - /.well-known/oauth-protected-resource (and /mcp suffix, RFC 9728)
    // - /.well-known/oauth-authorization-server (root + /api/auth path, RFC 8414)
    // - /.well-known/openid-configuration (root + /api/auth path)
    if (
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/openid-configuration"
    ) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, HEAD", ...PUBLIC_OAUTH_CORS_HEADERS },
        });
      }
      const auth = createAuth(workerEnv);
      const metadataHandler =
        pathname === "/.well-known/oauth-authorization-server"
          ? oauthProviderAuthServerMetadata(auth)
          : oauthProviderOpenIdConfigMetadata(auth);
      const response = await metadataHandler(request);
      if (request.method === "HEAD") {
        return new Response(null, {
          status: response.status,
          headers: withHeaders(response, PUBLIC_OAUTH_CORS_HEADERS).headers,
        });
      }
      return withHeaders(response, PUBLIC_OAUTH_CORS_HEADERS);
    }

    if (
      pathname.startsWith("/.well-known/oauth-protected-resource") ||
      pathname.startsWith("/.well-known/oauth-authorization-server/") ||
      pathname.startsWith("/api/auth/")
    ) {
      const auth = createAuth(workerEnv);
      const response = await auth.handler(request);
      if (isPublicCorsPath(pathname)) {
        return withHeaders(response, PUBLIC_OAUTH_CORS_HEADERS);
      }
      return response;
    }

    // Protected MCP endpoint: verify OAuth 2.1 Bearer JWT + live D1 membership
    // on every request before dispatching to the stateless MCP handler.
    if (pathname === "/mcp") {
      const response = await authenticateMcpRequest(
        request,
        workerEnv,
        (req, _caller, authInfo) => mcpHandler.fetch(req, { authInfo }),
      );
      return withHeaders(response, {
        ...PUBLIC_OAUTH_CORS_HEADERS,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(
    batch: MessageBatch<unknown>,
    workerEnv: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    if (
      batch.queue === EVENTS_DLQ_NAME ||
      batch.queue.endsWith("-events-dlq")
    ) {
      await handleEventsDlqBatch(batch, workerEnv);
      return;
    }
    if (batch.queue === EVENTS_QUEUE_NAME || batch.queue.endsWith("-events")) {
      await handleEventsQueueBatch(batch, workerEnv);
      return;
    }
    if (
      batch.queue === ORDER_IMPORTS_DLQ_NAME ||
      batch.queue.endsWith("-order-imports-dlq")
    ) {
      await handleOrderImportDlqBatch(batch, workerEnv);
      return;
    }
    await handleOrderImportBatch(batch, workerEnv);
  },
} satisfies ExportedHandler<Env>;
