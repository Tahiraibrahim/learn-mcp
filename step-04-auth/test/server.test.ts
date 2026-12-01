import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveAuthConfig, workersCimdFetch } from "../src/auth.js";
import {
  MAX_FALLBACK_READS,
  noteKvKey,
  noteResourceUri,
  type NoteRecord,
  type NoteSummary,
} from "../src/notes.js";
import {
  ensurePersonalCompanyForUser,
  getUserMemberships,
} from "../src/tenant.js";

const ORIGIN = "https://learn-mcp-step-04.example.workers.dev";
const MCP_RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse<TResult = Record<string, unknown>> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: TResult;
  error?: JsonRpcError;
}

interface TextContent {
  type: "text";
  text: string;
}

interface ToolCallResult<TStructured = Record<string, unknown>> {
  content: TextContent[];
  structuredContent?: TStructured;
  isError?: boolean;
}

interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    additionalProperties?: boolean;
  };
  outputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface ListedResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

interface ReadResourceResult {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
  }>;
}

interface CompletionResult {
  completion: {
    values: string[];
  };
}

interface GetPromptResult {
  description?: string;
  messages: Array<{
    role: "user" | "assistant";
    content: TextContent;
  }>;
}

interface CompanyMembersStructured {
  companyId: string;
  companyName: string;
  count: number;
  hasMore: boolean;
  members: Array<{
    userId: string;
    name: string;
    email: string;
    role: string;
    joinedAt: string;
  }>;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = base64UrlEncode(bytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: base64UrlEncode(new Uint8Array(digest)),
  };
}

function extractCookieHeader(response: Response, existing = ""): string {
  const cookieMap = new Map<string, string>();
  for (const pair of existing.split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      cookieMap.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }

  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const setCookies = getSetCookie
    ? getSetCookie.call(response.headers)
    : response.headers.get("set-cookie")
      ? [response.headers.get("set-cookie")!]
      : [];

  for (const raw of setCookies) {
    const firstPart = raw.split(";")[0]?.trim() ?? "";
    const eq = firstPart.indexOf("=");
    if (eq > 0) {
      cookieMap.set(firstPart.slice(0, eq), firstPart.slice(eq + 1));
    }
  }

  return [...cookieMap.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const [, payload] = token.split(".");
  if (!payload) {
    throw new Error("Expected JWT with 3 dot-separated segments.");
  }
  const padded = payload.replace(/-/g, "+").replace(/_/g, "/");
  const json = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
  return JSON.parse(json) as Record<string, unknown>;
}

async function registerPublicOAuthClient(
  clientName = "Test MCP Client",
): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id: string };
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

interface ProvisionedUserSession {
  userId: string;
  email: string;
  name: string;
  orgId: string;
  accessToken: string;
  cookieHeader: string;
}

/**
 * Runs the real end-to-end OAuth 2.1 Authorization Code + PKCE flow against
 * the Worker: register client -> /oauth2/authorize -> /sign-up/email (or
 * /sign-in/email) -> optional /select-organization -> /oauth2/consent ->
 * /oauth2/token -> verified JWT access token bound to `/mcp` and `org_id`.
 */
async function authenticateUserViaOAuth(params: {
  name: string;
  email: string;
  password: string;
  mode: "signup" | "signin";
  clientId?: string;
  selectOrgId?: string;
  scope?: string;
}): Promise<ProvisionedUserSession> {
  const clientId = params.clientId ?? (await registerPublicOAuthClient());
  const pkce = await generatePkce();
  const state = crypto.randomUUID();

  const authorizeUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set(
    "scope",
    params.scope ?? "openid profile email notes:read notes:write",
  );
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", pkce.challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", MCP_RESOURCE);

  const authzRes = await SELF.fetch(authorizeUrl.toString(), {
    redirect: "manual",
  });
  expect(authzRes.status).toBe(302);
  const loginLocation = authzRes.headers.get("location");
  expect(loginLocation).toContain("/login?");

  const loginUrl = new URL(loginLocation!, ORIGIN);
  const loginOAuthQuery = loginUrl.search.slice(1);

  const authEndpoint =
    params.mode === "signup"
      ? `${ORIGIN}/api/auth/sign-up/email`
      : `${ORIGIN}/api/auth/sign-in/email`;
  const authBody =
    params.mode === "signup"
      ? {
          name: params.name,
          email: params.email,
          password: params.password,
          oauth_query: loginOAuthQuery,
        }
      : {
          email: params.email,
          password: params.password,
          oauth_query: loginOAuthQuery,
        };

  const signInRes = await SELF.fetch(authEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: ORIGIN,
    },
    body: JSON.stringify(authBody),
  });
  expect(signInRes.status).toBe(200);
  let cookieHeader = extractCookieHeader(signInRes);
  const signInData = (await signInRes.json()) as {
    redirect?: boolean;
    url?: string;
  };
  expect(signInData.url).toBeTruthy();

  let nextUrl = new URL(signInData.url!, ORIGIN);

  // If the user belongs to multiple companies, handle /select-organization.
  if (nextUrl.pathname === "/select-organization") {
    const selectOrgQuery = nextUrl.search.slice(1);
    const selectOrgPage = await SELF.fetch(nextUrl.toString(), {
      headers: { Cookie: cookieHeader },
    });
    expect(selectOrgPage.status).toBe(200);

    expect(params.selectOrgId).toBeTruthy();
    const setActiveRes = await SELF.fetch(
      `${ORIGIN}/api/auth/organization/set-active`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: ORIGIN,
          Cookie: cookieHeader,
        },
        body: JSON.stringify({ organizationId: params.selectOrgId }),
      },
    );
    expect(setActiveRes.status).toBe(200);
    cookieHeader = extractCookieHeader(setActiveRes, cookieHeader);

    const contRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/continue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        postLogin: true,
        oauth_query: selectOrgQuery,
      }),
    });
    expect(contRes.status).toBe(200);
    const contData = (await contRes.json()) as { url?: string };
    expect(contData.url).toBeTruthy();
    nextUrl = new URL(contData.url!, ORIGIN);
  }

  // Handle /consent step when prompted.
  if (nextUrl.pathname === "/consent") {
    const consentQuery = nextUrl.search.slice(1);
    const consentPage = await SELF.fetch(nextUrl.toString(), {
      headers: { Cookie: cookieHeader },
    });
    expect(consentPage.status).toBe(200);
    expect(consentPage.headers.get("x-frame-options")).toBe("DENY");
    expect(consentPage.headers.get("cache-control")).toBe("no-store");

    const consentRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentQuery,
      }),
    });
    expect(consentRes.status).toBe(200);
    const consentData = (await consentRes.json()) as { url?: string };
    expect(consentData.url).toBeTruthy();
    nextUrl = new URL(consentData.url!, ORIGIN);
  }

  expect(nextUrl.origin + nextUrl.pathname).toBe(REDIRECT_URI);
  expect(nextUrl.searchParams.get("state")).toBe(state);
  const code = nextUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: pkce.verifier,
    resource: MCP_RESOURCE,
  });

  const tokenRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: tokenForm.toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    token_type: string;
  };
  expect(tokenData.access_token).toBeTruthy();

  const claims = decodeJwtPayload(tokenData.access_token);
  const userId = String(claims.sub ?? "");
  const orgId = String(claims.org_id ?? "");
  expect(userId).toBeTruthy();
  expect(orgId).toBeTruthy();

  return {
    userId,
    email: params.email,
    name: params.name,
    orgId,
    accessToken: tokenData.access_token,
    cookieHeader,
  };
}

async function parseMcpResponse<TResult>(
  response: Response,
): Promise<{ response: Response; payload: JsonRpcResponse<TResult> }> {
  if (response.status !== 200) {
    const body = await response.text();
    throw new Error(`Expected HTTP 200 from /mcp, got ${response.status}: ${body}`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const body = await response.text();
    const jsonPayload = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .find((data) => data.startsWith("{"));

    if (!jsonPayload) {
      throw new Error(`Expected JSON-RPC SSE payload, got: ${body}`);
    }
    return {
      response,
      payload: JSON.parse(jsonPayload) as JsonRpcResponse<TResult>,
    };
  }

  return {
    response,
    payload: (await response.json()) as JsonRpcResponse<TResult>,
  };
}

async function callMcpRaw(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
  id = 1,
): Promise<Response> {
  const headers: Record<string, string> = {
    Host: new URL(ORIGIN).host,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  return SELF.fetch(MCP_RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
}

async function callMcp<TResult = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  token: string,
  id = 1,
): Promise<{ response: Response; payload: JsonRpcResponse<TResult> }> {
  const response = await callMcpRaw(method, params, token, id);
  return parseMcpResponse<TResult>(response);
}

async function callTool<TStructured = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
  token: string,
  id = 1,
): Promise<ToolCallResult<TStructured>> {
  const { payload } = await callMcp<ToolCallResult<TStructured>>(
    "tools/call",
    { name, arguments: args },
    token,
    id,
  );
  expect(payload.error).toBeUndefined();
  expect(payload.result).toBeDefined();
  return payload.result!;
}

async function clearStorage(): Promise<void> {
  const listed = await env.NOTES.list();
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));

  // Clean auth tables while keeping schema & JWKS intact between tests.
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`DELETE FROM "oauthAccessToken"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthRefreshToken"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthConsent"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthClientResource"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthClientAssertion"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthClient"`),
    env.AUTH_DB.prepare(`DELETE FROM "invitation"`),
    env.AUTH_DB.prepare(`DELETE FROM "member"`),
    env.AUTH_DB.prepare(`DELETE FROM "organization"`),
    env.AUTH_DB.prepare(`DELETE FROM "verification"`),
    env.AUTH_DB.prepare(`DELETE FROM "account"`),
    env.AUTH_DB.prepare(`DELETE FROM "session"`),
    env.AUTH_DB.prepare(`DELETE FROM "user"`),
  ]);
}

describe("learn-mcp-step-04 OAuth-protected multi-tenant MCP server", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await clearStorage();
  });

  it("publishes RFC 9728 protected-resource and RFC 8414 authorization-server discovery metadata", async () => {
    const prmRoot = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource`,
    );
    expect(prmRoot.status).toBe(200);
    expect(prmRoot.headers.get("access-control-allow-origin")).toBe("*");
    const prmBody = (await prmRoot.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    expect(prmBody.resource).toBe(MCP_RESOURCE);
    expect(prmBody.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
    expect(prmBody.bearer_methods_supported).toEqual(["header"]);

    const prmScoped = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmScoped.status).toBe(200);

    const asMetaRes = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-authorization-server`,
    );
    expect(asMetaRes.status).toBe(200);
    expect(asMetaRes.headers.get("access-control-allow-origin")).toBe("*");
    const asMeta = (await asMetaRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint?: string;
      jwks_uri?: string;
      code_challenge_methods_supported?: string[];
      client_id_metadata_document_supported?: boolean;
    };
    expect(asMeta.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(asMeta.authorization_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/authorize`);
    expect(asMeta.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
    expect(asMeta.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(asMeta.jwks_uri).toBe(`${ORIGIN}/api/auth/jwks`);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");
    expect(asMeta.client_id_metadata_document_supported).toBe(true);

    const pathInsertedAsMeta = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-authorization-server/api/auth`,
    );
    expect(pathInsertedAsMeta.status).toBe(200);

    const jwksRes = await SELF.fetch(`${ORIGIN}/api/auth/jwks`);
    expect(jwksRes.status).toBe(200);

    const preflight = await SELF.fetch(MCP_RESOURCE, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );

    // Cookie-authenticated sign-in endpoint must NOT advertise wildcard CORS.
    const signInCorsCheck = await SELF.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com", password: "wrongpassword" }),
    });
    expect(signInCorsCheck.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rejects missing, invalid, or wrong-audience tokens on /mcp with RFC 9728 401 challenges", async () => {
    const unauthRes = await callMcpRaw("tools/list");
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("cache-control")).toBe("no-store");
    expect(unauthRes.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );
    const wwwAuth = unauthRes.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(wwwAuth).toContain('scope="notes:read notes:write"');

    const badTokenRes = await callMcpRaw("tools/list", {}, "not-a-valid-jwt");
    expect(badTokenRes.status).toBe(401);
    expect(badTokenRes.headers.get("www-authenticate")).toContain("invalid_token");

    // Token without /mcp resource audience (opaque or different aud) must be rejected.
    const unknownRoute = await SELF.fetch(`${ORIGIN}/`);
    expect(unknownRoute.status).toBe(404);
  });

  it("supports end-to-end OAuth sign-up, personal company creation, scoped KV notes, resources, and prompts", async () => {
    const alice = await authenticateUserViaOAuth({
      name: "Alice Khan",
      email: "alice@stockroom.example",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Verify all 5 tools are exposed with strict schemas and no orgId/userId inputs.
    const toolsList = await callMcp<{ tools: ListedTool[] }>(
      "tools/list",
      {},
      alice.accessToken,
    );
    const tools = toolsList.payload.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    for (const tool of tools) {
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      expect(propNames).not.toContain("orgId");
      expect(propNames).not.toContain("userId");
      expect(propNames).not.toContain("tenantId");
      expect(tool.inputSchema?.additionalProperties).toBe(false);
    }

    // Create a note and confirm it is stored under org:<orgId>:user:<userId>:note:<noteId>.
    const created = await callTool<{ note: NoteRecord }>(
      "create_note",
      {
        title: "Q4 wholesale pricing",
        body: "Send Karachi Foods the updated distributor price sheet by Friday.",
        account: "Karachi Foods",
        category: "pricing",
      },
      alice.accessToken,
    );
    expect(created.isError).toBeFalsy();
    const note = created.structuredContent!.note;

    const expectedKvKey = noteKvKey(
      { orgId: alice.orgId, userId: alice.userId },
      note.id,
    );
    expect(expectedKvKey).toBe(
      `org:${alice.orgId}:user:${alice.userId}:note:${note.id}`,
    );
    const rawKvValue = await env.NOTES.get(expectedKvKey);
    expect(rawKvValue).not.toBeNull();

    // List, get, read resource, autocomplete, and prompt all work for Alice.
    const listed = await callTool<{
      notes: NoteSummary[];
      count: number;
      scanComplete: boolean;
    }>("list_notes", {}, alice.accessToken);
    expect(listed.structuredContent?.count).toBe(1);
    expect(listed.structuredContent?.scanComplete).toBe(true);
    expect(listed.structuredContent?.notes[0]?.id).toBe(note.id);

    const fetched = await callTool<{ note: NoteRecord }>(
      "get_note",
      { id: note.id },
      alice.accessToken,
    );
    expect(fetched.structuredContent?.note.body).toContain("Karachi Foods");

    const listedResources = await callMcp<{ resources: ListedResource[] }>(
      "resources/list",
      {},
      alice.accessToken,
    );
    expect(listedResources.payload.result?.resources.map((r) => r.uri)).toEqual([
      noteResourceUri(note.id),
    ]);

    const readRes = await callMcp<ReadResourceResult>(
      "resources/read",
      { uri: noteResourceUri(note.id) },
      alice.accessToken,
    );
    expect(readRes.payload.result?.contents[0]?.text).toContain("Q4 wholesale pricing");

    const promptRes = await callMcp<GetPromptResult>(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "pricing" } },
      alice.accessToken,
    );
    expect(promptRes.payload.result?.messages[0]?.content.text).toContain(
      'category: "pricing"',
    );

    // Passing forged orgId to list_notes or list_company_members is rejected by strict schemas.
    const forgedArg = await callMcp<ToolCallResult>(
      "tools/call",
      {
        name: "list_company_members",
        arguments: { orgId: "some-other-org" },
      },
      alice.accessToken,
    );
    expect(forgedArg.payload.result?.isError || forgedArg.payload.error).toBeTruthy();

    const deleted = await callTool<{ deleted: boolean }>(
      "delete_note",
      { id: note.id },
      alice.accessToken,
    );
    expect(deleted.structuredContent?.deleted).toBe(true);
  });

  it("enforces strict per-user and cross-company note isolation and admin-only list_company_members with live D1 role checks", async () => {
    // 1. Alice signs up and gets her personal company (role: admin).
    const alice = await authenticateUserViaOAuth({
      name: "Alice Admin",
      email: "alice.admin@stockroom.example",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // 2. Bob signs up (gets his own personal company), and is also added as a
    //    `member` to Alice's company. He then signs in and selects Alice's company.
    const bobInitial = await authenticateUserViaOAuth({
      name: "Bob Member",
      email: "bob.member@stockroom.example",
      password: "StrongPassword!123",
      mode: "signup",
    });

    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        alice.orgId,
        bobInitial.userId,
        "member",
        new Date().toISOString(),
      )
      .run();

    // Bob now belongs to 2 companies: his personal company + Alice's company.
    // Re-authenticating prompts /select-organization and pins Bob's token to Alice's company.
    const bobInAliceCompany = await authenticateUserViaOAuth({
      name: "Bob Member",
      email: "bob.member@stockroom.example",
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: alice.orgId,
    });
    expect(bobInAliceCompany.orgId).toBe(alice.orgId);

    // 3. Carol signs up in a completely separate company.
    const carol = await authenticateUserViaOAuth({
      name: "Carol OtherCo",
      email: "carol@otherco.example",
      password: "StrongPassword!123",
      mode: "signup",
    });
    expect(carol.orgId).not.toBe(alice.orgId);

    // Alice creates a private note in Company 1.
    const aliceNoteRes = await callTool<{ note: NoteRecord }>(
      "create_note",
      {
        title: "Alice private distributor quote",
        body: "Confidential margin terms for Indus Mart.",
        account: "Indus Mart",
        category: "pricing",
      },
      alice.accessToken,
    );
    const aliceNoteId = aliceNoteRes.structuredContent!.note.id;

    // Bob (same company!) creates his own note.
    const bobNoteRes = await callTool<{ note: NoteRecord }>(
      "create_note",
      {
        title: "Bob follow-up call",
        body: "Call Lahore Traders tomorrow.",
        account: "Lahore Traders",
        category: "follow_up",
      },
      bobInAliceCompany.accessToken,
    );
    const bobNoteId = bobNoteRes.structuredContent!.note.id;

    // Same-company user isolation: Bob CANNOT see, read, complete, or delete Alice's note.
    const bobList = await callTool<{ notes: NoteSummary[]; count: number }>(
      "list_notes",
      {},
      bobInAliceCompany.accessToken,
    );
    expect(bobList.structuredContent?.notes.map((n) => n.id)).toEqual([bobNoteId]);

    const bobGetAlice = await callTool(
      "get_note",
      { id: aliceNoteId },
      bobInAliceCompany.accessToken,
    );
    expect(bobGetAlice.isError).toBe(true);
    expect(bobGetAlice.content[0]?.text).not.toContain("Indus Mart");

    const bobReadAliceRes = await callMcp<ReadResourceResult>(
      "resources/read",
      { uri: noteResourceUri(aliceNoteId) },
      bobInAliceCompany.accessToken,
    );
    expect(bobReadAliceRes.payload.error?.code).toBe(-32602);

    const bobComplete = await callMcp<CompletionResult>(
      "completion/complete",
      {
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: "note_" },
      },
      bobInAliceCompany.accessToken,
    );
    expect(bobComplete.payload.result?.completion.values).toEqual([bobNoteId]);

    const bobDeleteAlice = await callTool(
      "delete_note",
      { id: aliceNoteId },
      bobInAliceCompany.accessToken,
    );
    expect(bobDeleteAlice.isError).toBe(true);

    // Cross-company isolation: Carol CANNOT see or read Alice's or Bob's notes.
    const carolList = await callTool<{ notes: NoteSummary[]; count: number }>(
      "list_notes",
      {},
      carol.accessToken,
    );
    expect(carolList.structuredContent?.count).toBe(0);

    const carolGetAlice = await callTool(
      "get_note",
      { id: aliceNoteId },
      carol.accessToken,
    );
    expect(carolGetAlice.isError).toBe(true);

    // Admin tool role check:
    // - Alice (admin) sees Alice + Bob in Company 1, and NEVER Carol.
    const aliceMembers = await callTool<CompanyMembersStructured>(
      "list_company_members",
      {},
      alice.accessToken,
    );
    expect(aliceMembers.isError).toBeFalsy();
    expect(aliceMembers.structuredContent?.companyId).toBe(alice.orgId);
    const memberEmails = aliceMembers.structuredContent?.members
      .map((m) => m.email)
      .sort();
    expect(memberEmails).toEqual([
      "alice.admin@stockroom.example",
      "bob.member@stockroom.example",
    ]);
    expect(aliceMembers.structuredContent?.hasMore).toBe(false);

    // Bounded pagination: requesting limit=1 returns 1 member and hasMore=true.
    const limitedMembers = await callTool<CompanyMembersStructured>(
      "list_company_members",
      { limit: 1 },
      alice.accessToken,
    );
    expect(limitedMembers.isError).toBeFalsy();
    expect(limitedMembers.structuredContent?.count).toBe(1);
    expect(limitedMembers.structuredContent?.hasMore).toBe(true);

    // - Bob (member) gets a clear 403-style Forbidden error and sees no members.
    const bobMembers = await callTool(
      "list_company_members",
      {},
      bobInAliceCompany.accessToken,
    );
    expect(bobMembers.isError).toBe(true);
    expect(bobMembers.content[0]?.text).toContain("403");
    expect(bobMembers.content[0]?.text).toContain("Admin role required");
    expect(bobMembers.content[0]?.text).not.toContain("alice.admin@stockroom.example");

    // Live demotion check: demote Alice to "member" in D1 and reuse the SAME token.
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(alice.orgId, alice.userId)
      .run();

    const aliceAfterDemotion = await callTool(
      "list_company_members",
      {},
      alice.accessToken,
    );
    expect(aliceAfterDemotion.isError).toBe(true);
    expect(aliceAfterDemotion.content[0]?.text).toContain("403");

    // Live removal check: remove Bob from Company 1 in D1 and reuse the SAME token.
    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(alice.orgId, bobInAliceCompany.userId)
      .run();

    const bobAfterRemoval = await callMcpRaw(
      "tools/call",
      { name: "list_notes", arguments: {} },
      bobInAliceCompany.accessToken,
    );
    expect(bobAfterRemoval.status).toBe(403);
  });

  it("rejects unsafe CIMD metadata URLs (HTTP, single-label, RFC 6890 non-public IPv4/IPv6, non-GET)", async () => {
    const blockedUrls = [
      "http://client.example.com/oauth-client.json",
      "https://localhost/oauth-client.json",
      "https://metadata/client.json",
      "https://metadata.google.internal./client.json",
      "https://127.0.0.1/oauth-client.json",
      "https://100.64.0.1/client.json",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/client.json",
      "https://192.0.2.1/client.json",
      "https://192.88.99.1/client.json",
      "https://192.168.1.1/client.json",
      "https://198.18.0.1/client.json",
      "https://240.0.0.1/client.json",
      "https://[::1]/client.json",
      "https://[::ffff:127.0.0.1]/client.json",
      "https://[fe80::1]/client.json",
      "https://[fc00::1]/client.json",
      "https://[64:ff9b::127.0.0.1]/client.json",
      "https://[2002:7f00:0001::]/client.json",
      "https://[2001:db8::1]/client.json",
      "https://service.internal/client.json",
      "https://service.local/client.json",
      "https://user:pass@client.example.com/client.json",
    ];

    for (const url of blockedUrls) {
      await expect(workersCimdFetch(url)).rejects.toThrow();
    }

    await expect(
      workersCimdFetch("https://client.example.com/client.json", {
        method: "POST",
      }),
    ).rejects.toThrow();
  });

  it("enforces per-tool and per-resource OAuth scopes (notes:read vs notes:write vs scope-less)", async () => {
    // Seed a user with full scopes first and create one baseline note.
    const full = await authenticateUserViaOAuth({
      name: "Scoped User",
      email: "scoped@stockroom.example",
      password: "StrongPassword!123",
      mode: "signup",
      scope: "openid profile email notes:read notes:write",
    });

    const seedNoteRes = await callTool<{ note: NoteRecord }>(
      "create_note",
      {
        title: "Baseline note for scope tests",
        body: "Verify read-only and write-only tokens are strictly enforced.",
        account: "Karachi Foods",
        category: "general",
      },
      full.accessToken,
    );
    const seedNoteId = seedNoteRes.structuredContent!.note.id;

    // 1. Read-only token (`notes:read`): can read notes, resources, and company members,
    //    but CANNOT create or delete notes.
    const readOnly = await authenticateUserViaOAuth({
      name: "Scoped User",
      email: "scoped@stockroom.example",
      password: "StrongPassword!123",
      mode: "signin",
      scope: "openid profile email notes:read",
    });

    const roList = await callTool<{ count: number }>(
      "list_notes",
      {},
      readOnly.accessToken,
    );
    expect(roList.isError).toBeFalsy();
    expect(roList.structuredContent?.count).toBe(1);

    const roGet = await callTool<{ note: NoteRecord }>(
      "get_note",
      { id: seedNoteId },
      readOnly.accessToken,
    );
    expect(roGet.isError).toBeFalsy();

    const roMembers = await callTool<CompanyMembersStructured>(
      "list_company_members",
      {},
      readOnly.accessToken,
    );
    expect(roMembers.isError).toBeFalsy();

    const roCreate = await callTool(
      "create_note",
      { title: "Blocked write", body: "Should fail without notes:write." },
      readOnly.accessToken,
    );
    expect(roCreate.isError).toBe(true);
    expect(roCreate.content[0]?.text).toContain("notes:write");

    const roDelete = await callTool(
      "delete_note",
      { id: seedNoteId },
      readOnly.accessToken,
    );
    expect(roDelete.isError).toBe(true);
    expect(roDelete.content[0]?.text).toContain("notes:write");

    // 2. Write-only token (`notes:write`): can create and delete notes,
    //    but CANNOT list/get notes, list/read/complete resources, or list company members.
    const writeOnly = await authenticateUserViaOAuth({
      name: "Scoped User",
      email: "scoped@stockroom.example",
      password: "StrongPassword!123",
      mode: "signin",
      scope: "openid profile email notes:write",
    });

    const woList = await callTool("list_notes", {}, writeOnly.accessToken);
    expect(woList.isError).toBe(true);
    expect(woList.content[0]?.text).toContain("notes:read");

    const woGet = await callTool(
      "get_note",
      { id: seedNoteId },
      writeOnly.accessToken,
    );
    expect(woGet.isError).toBe(true);
    expect(woGet.content[0]?.text).toContain("notes:read");

    const woMembers = await callTool(
      "list_company_members",
      {},
      writeOnly.accessToken,
    );
    expect(woMembers.isError).toBe(true);
    expect(woMembers.content[0]?.text).toContain("notes:read");

    const woResourcesList = await callMcp<{ resources: ListedResource[] }>(
      "resources/list",
      {},
      writeOnly.accessToken,
    );
    expect(woResourcesList.payload.error?.message).toContain("notes:read");

    const woResourceRead = await callMcp<ReadResourceResult>(
      "resources/read",
      { uri: noteResourceUri(seedNoteId) },
      writeOnly.accessToken,
    );
    expect(woResourceRead.payload.error?.message).toContain("notes:read");

    const woComplete = await callMcp<CompletionResult>(
      "completion/complete",
      {
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: "note_" },
      },
      writeOnly.accessToken,
    );
    expect(woComplete.payload.result?.completion.values).toEqual([]);

    const woCreate = await callTool<{ note: NoteRecord }>(
      "create_note",
      { title: "Allowed write", body: "Write-only token can create notes." },
      writeOnly.accessToken,
    );
    expect(woCreate.isError).toBeFalsy();

    const woDelete = await callTool<{ deleted: boolean }>(
      "delete_note",
      { id: woCreate.structuredContent!.note.id },
      writeOnly.accessToken,
    );
    expect(woDelete.isError).toBeFalsy();
    expect(woDelete.structuredContent?.deleted).toBe(true);

    // 3. Token without notes scopes (`openid profile email` only) fails closed everywhere.
    const noNotesScope = await authenticateUserViaOAuth({
      name: "Scoped User",
      email: "scoped@stockroom.example",
      password: "StrongPassword!123",
      mode: "signin",
      scope: "openid profile email",
    });

    const nsList = await callTool("list_notes", {}, noNotesScope.accessToken);
    expect(nsList.isError).toBe(true);
    expect(nsList.content[0]?.text).toContain("notes:read");

    const nsCreate = await callTool(
      "create_note",
      { title: "Blocked", body: "No write scope." },
      noNotesScope.accessToken,
    );
    expect(nsCreate.isError).toBe(true);
    expect(nsCreate.content[0]?.text).toContain("notes:write");
  });

  it("reports scanComplete: false when KV fallback-read caps truncate a scan and avoids personal org ID collisions", async () => {
    const user = await authenticateUserViaOAuth({
      name: "Scan Tester",
      email: "scan@stockroom.example",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Write MAX_FALLBACK_READS + 2 notes directly to KV WITHOUT metadata so
    // listNotes hits MAX_FALLBACK_READS and marks scanComplete: false.
    const totalSeeded = MAX_FALLBACK_READS + 2;
    const now = new Date().toISOString();
    for (let i = 0; i < totalSeeded; i += 1) {
      const id = `note_fallback${String(i).padStart(4, "0")}`;
      const record: NoteRecord = {
        id,
        title: `Fallback note ${i}`,
        body: `Body ${i}`,
        account: "Indus Mart",
        category: "general",
        createdAt: now,
        updatedAt: now,
      };
      await env.NOTES.put(
        noteKvKey({ orgId: user.orgId, userId: user.userId }, id),
        JSON.stringify(record),
      );
    }

    const truncated = await callTool<{
      notes: NoteSummary[];
      count: number;
      totalMatched: number;
      hasMore: boolean;
      scanComplete: boolean;
    }>("list_notes", { limit: 50 }, user.accessToken);

    expect(truncated.isError).toBeFalsy();
    expect(truncated.structuredContent?.scanComplete).toBe(false);
    expect(truncated.structuredContent?.hasMore).toBe(true);
    expect(truncated.structuredContent?.totalMatched).toBe(MAX_FALLBACK_READS);
    expect(truncated.content[0]?.text).toContain("Scan was truncated");

    // Distinct punctuated user IDs that a lossy sanitizer would collapse MUST
    // receive distinct personal organization IDs via SHA-256.
    const punctuationIds = ["user.alpha", "user:alpha", "user/alpha"];
    const createdOrgIds = new Set<string>();
    for (const id of punctuationIds) {
      await env.AUTH_DB.prepare(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, ?, ?, 0, ?, ?)`,
      )
        .bind(id, "Punctuated User", `${encodeURIComponent(id)}@example.com`, now, now)
        .run();

      const membership = await ensurePersonalCompanyForUser(env.AUTH_DB, {
        id,
        name: "Punctuated User",
      });
      createdOrgIds.add(membership.organizationId);
    }
    expect(createdOrgIds.size).toBe(punctuationIds.length);
  });

  it("handles consent denial, tampered OAuth queries, invalid HTTP methods, placeholder URLs, and concurrent company provisioning", async () => {
    // 1. Placeholder BETTER_AUTH_URL and short secrets fail closed.
    expect(() =>
      resolveAuthConfig({
        ...env,
        BETTER_AUTH_URL:
          "https://learn-mcp-step-04.YOUR_SUBDOMAIN.workers.dev",
      }),
    ).toThrow(/YOUR_SUBDOMAIN/);
    expect(() =>
      resolveAuthConfig({
        ...env,
        BETTER_AUTH_SECRET: "too-short",
      }),
    ).toThrow(/32 characters/);

    // 2. Non-GET methods on HTML auth pages return 405 Method Not Allowed.
    const postLogin = await SELF.fetch(`${ORIGIN}/login`, { method: "POST" });
    expect(postLogin.status).toBe(405);
    expect(postLogin.headers.get("allow")).toBe("GET");

    // 3. Unsigned/tampered oauth_query on /consent and /select-organization returns 400.
    const tamperedConsent = await SELF.fetch(
      `${ORIGIN}/consent?client_id=evil&sig=forged`,
    );
    expect(tamperedConsent.status).toBe(400);
    const tamperedOrg = await SELF.fetch(
      `${ORIGIN}/select-organization?client_id=evil&sig=forged`,
    );
    expect(tamperedOrg.status).toBe(400);

    // 4. Consent denial (accept: false) redirects with error=access_denied and no code.
    const clientId = await registerPublicOAuthClient("Deny Test Client");
    const pkce = await generatePkce();
    const state = crypto.randomUUID();
    const authzUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    authzUrl.searchParams.set("response_type", "code");
    authzUrl.searchParams.set("client_id", clientId);
    authzUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    authzUrl.searchParams.set("scope", "openid profile email notes:read");
    authzUrl.searchParams.set("state", state);
    authzUrl.searchParams.set("code_challenge", pkce.challenge);
    authzUrl.searchParams.set("code_challenge_method", "S256");
    authzUrl.searchParams.set("resource", MCP_RESOURCE);

    const authzRes = await SELF.fetch(authzUrl.toString(), { redirect: "manual" });
    const loginQuery = new URL(authzRes.headers.get("location")!, ORIGIN).search.slice(1);

    const signUpRes = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
      },
      body: JSON.stringify({
        name: "Deny Tester",
        email: "deny@stockroom.example",
        password: "StrongPassword!123",
        oauth_query: loginQuery,
      }),
    });
    expect(signUpRes.status).toBe(200);
    const cookieHeader = extractCookieHeader(signUpRes);
    const signUpBody = (await signUpRes.json()) as { url: string };
    const consentQuery = new URL(signUpBody.url, ORIGIN).search.slice(1);

    const denyRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ accept: false, oauth_query: consentQuery }),
    });
    expect(denyRes.status).toBe(200);
    const denyData = (await denyRes.json()) as { url: string };
    const redirectBack = new URL(denyData.url);
    expect(redirectBack.origin + redirectBack.pathname).toBe(REDIRECT_URI);
    expect(redirectBack.searchParams.get("error")).toBe("access_denied");
    expect(redirectBack.searchParams.get("code")).toBeNull();

    // 5. Concurrent ensurePersonalCompanyForUser calls are idempotent (only 1 company created).
    const testUserId = `usr_${crypto.randomUUID().replace(/-/g, "")}`;
    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES (?, ?, ?, 0, ?, ?)`,
    )
      .bind(testUserId, "Race Test", "race@stockroom.example", now, now)
      .run();

    const [first, second] = await Promise.all([
      ensurePersonalCompanyForUser(env.AUTH_DB, {
        id: testUserId,
        name: "Race Test",
        email: "race@stockroom.example",
      }),
      ensurePersonalCompanyForUser(env.AUTH_DB, {
        id: testUserId,
        name: "Race Test",
        email: "race@stockroom.example",
      }),
    ]);
    expect(first.organizationId).toBe(second.organizationId);
    const memberships = await getUserMemberships(env.AUTH_DB, testUserId);
    expect(memberships).toHaveLength(1);
  });

  it("enforces RFC 8707 audience binding, CSRF origin checks on consent, and XSS-safe auth pages", async () => {
    const user = await authenticateUserViaOAuth({
      name: "Security Reviewer",
      email: "sec@stockroom.example",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // 1. Obtain a genuine Better Auth JWT from /api/auth/token (signed by the
    //    same JWKS and issuer, but NOT audience-bound to /mcp). /mcp must reject it.
    const jwtRes = await SELF.fetch(`${ORIGIN}/api/auth/token`, {
      method: "GET",
      headers: {
        Cookie: user.cookieHeader,
        Accept: "application/json",
      },
    });
    expect(jwtRes.status).toBe(200);
    const jwtBody = (await jwtRes.json()) as { token?: string };
    expect(jwtBody.token).toBeTruthy();

    const wrongAudienceRes = await callMcpRaw("tools/list", {}, jwtBody.token);
    expect(wrongAudienceRes.status).toBe(401);
    expect(wrongAudienceRes.headers.get("www-authenticate")).toContain(
      "invalid_token",
    );

    // 2. Cross-origin POST to cookie-authenticated consent endpoint is blocked (CSRF).
    const csrfConsentRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Cookie: user.cookieHeader,
      },
      body: JSON.stringify({ accept: true, oauth_query: "forged=1" }),
    });
    expect(csrfConsentRes.status).toBe(403);

    // 3. Auth page HTML escapes script-closing payloads and emits security headers.
    const xssProbeRes = await SELF.fetch(
      `${ORIGIN}/login?client_id=%3C%2Fscript%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E`,
    );
    expect(xssProbeRes.status).toBe(200);
    expect(xssProbeRes.headers.get("x-frame-options")).toBe("DENY");
    expect(xssProbeRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(xssProbeRes.headers.get("cache-control")).toBe("no-store");
    const csp = xssProbeRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    const html = await xssProbeRes.text();
    expect(html).not.toContain("<script>alert(1)</script>");

    // 4. Unregistered redirect_uri is rejected without redirecting to the attacker's origin.
    const clientId = await registerPublicOAuthClient("Redirect Guard Client");
    const pkce = await generatePkce();
    const evilAuthorizeUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    evilAuthorizeUrl.searchParams.set("response_type", "code");
    evilAuthorizeUrl.searchParams.set("client_id", clientId);
    evilAuthorizeUrl.searchParams.set(
      "redirect_uri",
      "https://evil.example/steal-code",
    );
    evilAuthorizeUrl.searchParams.set("scope", "openid profile email");
    evilAuthorizeUrl.searchParams.set("code_challenge", pkce.challenge);
    evilAuthorizeUrl.searchParams.set("code_challenge_method", "S256");
    evilAuthorizeUrl.searchParams.set("resource", MCP_RESOURCE);

    const evilRedirectRes = await SELF.fetch(evilAuthorizeUrl.toString(), {
      redirect: "manual",
    });
    expect(evilRedirectRes.status).toBe(302);
    const errorLocation = evilRedirectRes.headers.get("location") ?? "";
    expect(errorLocation).not.toContain("evil.example");
    const errorUrl = new URL(errorLocation, ORIGIN);
    expect(errorUrl.origin).toBe(ORIGIN);
    expect(errorUrl.pathname).toBe("/api/auth/error");
    expect(errorUrl.searchParams.get("error")).toBe("invalid_redirect");
  });
});
