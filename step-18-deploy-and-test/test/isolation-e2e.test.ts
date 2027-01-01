import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  setTestTenantTxOverride,
  type SqlParam,
  type SqlRow,
} from "../src/db.js";

const ORIGIN = "https://learn-mcp-step-18.example.workers.dev";
const MCP_RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

interface JsonRpcResponse<TResult = Record<string, unknown>> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: TResult;
  error?: { code: number; message: string };
}

interface ToolCallResult<TStructured = Record<string, unknown>> {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: TStructured;
  isError?: boolean;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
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

function extractCookies(response: Response): string {
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const raw = getSetCookie
    ? getSetCookie.call(response.headers)
    : response.headers.get("set-cookie")
      ? [response.headers.get("set-cookie")!]
      : [];
  return raw.map((c) => c.split(";")[0]?.trim() ?? "").filter(Boolean).join("; ");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const [, payload] = token.split(".");
  const padded = payload!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(
    atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")),
  ) as Record<string, unknown>;
}

async function signupAndGetMcpToken(params: {
  name: string;
  email: string;
  password: string;
}): Promise<{ userId: string; orgId: string; accessToken: string }> {
  const regRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Step 18 Isolation E2E Client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(regRes.status).toBe(201);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const pkce = await generatePkce();
  const authUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("state", crypto.randomUUID());
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", MCP_RESOURCE);

  const authzRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authzRes.status).toBe(302);
  const loginQuery = new URL(authzRes.headers.get("location")!, ORIGIN).search.slice(1);

  const signUpRes = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: ORIGIN,
    },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      password: params.password,
      oauth_query: loginQuery,
    }),
  });
  expect(signUpRes.status).toBe(200);
  const cookieHeader = extractCookies(signUpRes);
  const signUpData = (await signUpRes.json()) as { url: string };
  let nextUrl = new URL(signUpData.url, ORIGIN);

  if (nextUrl.pathname === "/consent") {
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
        oauth_query: nextUrl.search.slice(1),
      }),
    });
    expect(consentRes.status).toBe(200);
    const consentData = (await consentRes.json()) as { url: string };
    nextUrl = new URL(consentData.url, ORIGIN);
  }

  const code = nextUrl.searchParams.get("code")!;
  const tokenRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: pkce.verifier,
      resource: MCP_RESOURCE,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const { access_token: accessToken } = (await tokenRes.json()) as {
    access_token: string;
  };
  const claims = decodeJwtPayload(accessToken);
  return {
    userId: String(claims.sub),
    orgId: String(claims.org_id),
    accessToken,
  };
}

let rpcId = 9000;

async function callMcpTool<TResult = ToolCallResult>(
  toolName: string,
  args: Record<string, unknown>,
  accessToken: string,
): Promise<JsonRpcResponse<TResult>> {
  const res = await SELF.fetch(MCP_RESOURCE, {
    method: "POST",
    headers: {
      Host: new URL(ORIGIN).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId++,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = await res.text();
  const ctype = res.headers.get("content-type") ?? "";
  if (ctype.includes("text/event-stream")) {
    const dataLine = body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .at(-1)!;
    return JSON.parse(dataLine.slice(5).trim()) as JsonRpcResponse<TResult>;
  }
  return JSON.parse(body) as JsonRpcResponse<TResult>;
}

describe("Step 18 MCP E2E two-user isolation & structured observability", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  afterEach(() => {
    setTestTenantTxOverride(null);
    vi.restoreAllMocks();
  });

  it("isolates orders, KV settings, and drafts over /mcp between two OAuth users and emits trace-linked structured logs without PII", async () => {
    const userA = await signupAndGetMcpToken({
      name: "Alice Isolation",
      email: "alice.Step18.iso@example.com",
      password: "Password!Step18A",
    });
    const userB = await signupAndGetMcpToken({
      name: "Bob Isolation",
      email: "bob.Step18.iso@example.com",
      password: "Password!Step18B",
    });
    expect(userA.orgId).not.toBe(userB.orgId);

    const tenantOrders = new Map<string, { orgId: string; orderId: string; customerName: string }>();
    tenantOrders.set(`${userA.orgId}:ord_alpha_only`, {
      orgId: userA.orgId,
      orderId: "ord_alpha_only",
      customerName: "Alpha Secret Buyer",
    });
    tenantOrders.set(`${userB.orgId}:ord_beta_only`, {
      orgId: userB.orgId,
      orderId: "ord_beta_only",
      customerName: "Beta Buyer",
    });

    const tenantSettings = new Map<string, { currency: string; fiscal_year_start_month: number; sales_threshold: number }>();

    setTestTenantTxOverride(async (verifiedOrgId, fn) => {
      return fn({
        async query<TRow extends SqlRow = SqlRow>(
          sql: string,
          params: readonly SqlParam[] = [],
        ): Promise<TRow[]> {
          if (sql.includes("FROM public.orders") && sql.includes("o.order_id = $2")) {
            const reqOrg = String(params[0] ?? verifiedOrgId);
            const orderId = String(params[1] ?? "");
            const row = tenantOrders.get(`${reqOrg}:${orderId}`);
            if (!row) return [];
            return [
              {
                order_id: row.orderId,
                order_date: "2025-12-20",
                status: "completed",
                customer_id: "cust_001",
                customer_name: row.customerName,
                customer_email: "buyer@example.com",
                customer_city: "Karachi",
              } as unknown as TRow,
            ];
          }
          if (sql.includes("FROM public.order_items")) {
            return [
              {
                line_number: 1,
                product_id: "prod_chai_bulk",
                sku: "CHAI-24",
                product_name: "Assam Black Tea",
                category_name: "Beverages",
                quantity: 2,
                unit_price: 76.0,
                line_total: 152.0,
              } as unknown as TRow,
            ];
          }
          if (sql.includes("INSERT INTO public.company_settings")) {
            const orgId = String(params[0] ?? verifiedOrgId);
            const record = {
              currency: String(params[1] ?? "USD"),
              fiscal_year_start_month: Number(params[2] ?? 1),
              sales_threshold: Number(params[3] ?? 1000),
            };
            tenantSettings.set(orgId, record);
            return [{ ...record, updated_at: "2026-12-30T00:00:00Z" } as unknown as TRow];
          }
          if (sql.includes("FROM public.company_settings")) {
            const orgId = String(params[0] ?? verifiedOrgId);
            const s = tenantSettings.get(orgId);
            return s ? ([{ ...s, updated_at: "2026-12-30T00:00:00Z" } as unknown as TRow]) : [];
          }
          if (sql.includes("FROM public.customers") && sql.includes("c.customer_id = $2")) {
            return [{ customer_id: "cust_001", name: "Local Cust" } as unknown as TRow];
          }
          if (sql.includes("FROM public.products") && sql.includes("p.product_id = $2")) {
            return [
              {
                product_id: "prod_chai_bulk",
                sku: "CHAI-24",
                name: "Assam Black Tea",
                catalog_price: 76.0,
              } as unknown as TRow,
            ];
          }
          return [];
        },
      });
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // 1. User A reads own order -> succeeds; User B reads User A's order -> refused.
    const aOwn = await callMcpTool("get_order", { orderId: "ord_alpha_only" }, userA.accessToken);
    expect(aOwn.result?.isError).not.toBe(true);
    expect(aOwn.result?.structuredContent?.orderId).toBe("ord_alpha_only");

    const bCross = await callMcpTool("get_order", { orderId: "ord_alpha_only" }, userB.accessToken);
    expect(bCross.result?.isError).toBe(true);
    expect(JSON.stringify(bCross.result)).not.toContain("Alpha Secret Buyer");

    // 2. User A updates company settings -> User B still sees default USD (KV + DB isolated).
    await callMcpTool(
      "update_company_settings",
      { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 7500 },
      userA.accessToken,
    );
    const bSettings = await callMcpTool("get_company_settings", {}, userB.accessToken);
    expect(bSettings.result?.structuredContent?.currency).toBe("USD");

    // 3. User A adds to draft -> User B's view_draft sees empty draft.
    await callMcpTool(
      "add_to_draft",
      { customerId: "cust_001", productId: "prod_chai_bulk", quantity: 3 },
      userA.accessToken,
    );
    const bDraft = await callMcpTool("view_draft", {}, userB.accessToken);
    expect(bDraft.result?.structuredContent?.hasDraft).toBe(false);

    // 4. Verify structured JSON logs & linked neon.transaction spans contain no emails/secrets.
    const jsonLines = logSpy.mock.calls
      .map((args) => args[0])
      .filter((line): line is string => typeof line === "string" && line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const toolLogs = jsonLines.filter((e) => e.event === "mcp.tool.call");
    const spanLogs = jsonLines.filter((e) => e.event === "mcp.span" && e.span === "neon.transaction");

    expect(toolLogs.length).toBeGreaterThanOrEqual(5);
    expect(spanLogs.length).toBeGreaterThanOrEqual(3);

    const getOrderLogA = toolLogs.find(
      (e) => e.tool === "get_order" && e.orgId === userA.orgId,
    );
    expect(getOrderLogA).toBeDefined();
    expect(getOrderLogA?.userId).toBe(userA.userId);
    expect(getOrderLogA?.result).toBe("ok");
    expect(typeof getOrderLogA?.durationMs).toBe("number");

    const linkedSpanA = spanLogs.find((s) => s.traceId === getOrderLogA?.traceId);
    expect(linkedSpanA).toBeDefined();
    expect(linkedSpanA?.status).toBe("ok");

    const serializedAllLogs = JSON.stringify(jsonLines);
    expect(serializedAllLogs).not.toContain("alice.Step18.iso@example.com");
    expect(serializedAllLogs).not.toContain("Alpha Secret Buyer");
    expect(serializedAllLogs).not.toContain("Password!Step18");
  });
});
