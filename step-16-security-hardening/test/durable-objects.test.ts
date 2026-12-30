import {
  SELF,
  applyD1Migrations,
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  setTestTenantTxOverride,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TenantTxRunner,
} from "../src/db.js";
import {
  CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
  CREATE_ORDER_CUSTOMER_SQL,
  CREATE_ORDER_INSERT_IDEMPOTENT_SQL,
  CREATE_ORDER_INSERT_SQL,
  CREATE_ORDER_ITEM_INSERT_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_MONTHLY_NON_CANCELLED_SALES_SQL,
  GET_ORDER_HEADER_SQL,
  GET_ORDER_ITEMS_SQL,
  INSERT_EVENT_OUTBOX_SQL,
  UPSERT_COMPANY_SETTINGS_SQL,
  createOrder,
} from "../src/sales.js";
import { tenantObjectName } from "../src/tenant.js";
import {
  DRAFT_TTL_MS,
  MAX_WRITES_PER_MINUTE,
  UserState,
  getUserStateStub,
} from "../src/user-state.js";

const ORIGIN = "https://learn-mcp-step-16.example.workers.dev";
const MCP_RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

interface JsonRpcResponse<TResult = Record<string, unknown>> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: TResult;
  error?: { code: number; message: string; data?: unknown };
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

async function registerPublicOAuthClient(): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_name: "DO Test Client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id: string };
  return body.client_id;
}

interface ProvisionedSession {
  userId: string;
  email: string;
  orgId: string;
  accessToken: string;
  cookieHeader: string;
}

async function authenticateUserViaOAuth(params: {
  name: string;
  email: string;
  password: string;
  mode: "signup" | "signin";
  selectOrgId?: string;
}): Promise<ProvisionedSession> {
  const clientId = await registerPublicOAuthClient();
  const pkce = await generatePkce();
  const state = crypto.randomUUID();

  const authorizeUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set(
    "scope",
    "openid profile email sales:read sales:write",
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
  const loginOAuthQuery = new URL(loginLocation!, ORIGIN).search.slice(1);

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
  const signInData = (await signInRes.json()) as { url?: string };
  let nextUrl = new URL(signInData.url!, ORIGIN);

  if (nextUrl.pathname === "/select-organization") {
    const selectOrgQuery = nextUrl.search.slice(1);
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
    nextUrl = new URL(contData.url!, ORIGIN);
  }

  if (nextUrl.pathname === "/consent") {
    const consentQuery = nextUrl.search.slice(1);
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
    nextUrl = new URL(consentData.url!, ORIGIN);
  }

  const code = nextUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: pkce.verifier,
      resource: MCP_RESOURCE,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenData = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenData.access_token);

  return {
    userId: String(claims.sub ?? ""),
    email: params.email,
    orgId: String(claims.org_id ?? ""),
    accessToken: tokenData.access_token,
    cookieHeader,
  };
}

let rpcCounter = 5000;

async function mcpCall<TResult = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> | undefined,
  accessToken: string,
): Promise<{ response: Response; payload: JsonRpcResponse<TResult> }> {
  const response = await SELF.fetch(MCP_RESOURCE, {
    method: "POST",
    headers: {
      Host: new URL(ORIGIN).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcCounter++,
      method,
      params,
    }),
  });

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return {
      response,
      payload: JSON.parse(dataLines.at(-1)!) as JsonRpcResponse<TResult>,
    };
  }
  return {
    response,
    payload: JSON.parse(text) as JsonRpcResponse<TResult>,
  };
}

interface StoredOrder {
  orgId: string;
  orderId: string;
  customerId: string;
  orderDate: string;
  status: string;
  idempotencyKey?: string;
}

interface StoredOrderItem {
  orgId: string;
  orderId: string;
  lineNumber: number;
  productId: string;
  quantity: number;
  unitPrice: number;
}

function createOrderMockRunner(options?: { failOnOrderItemInsert?: boolean }) {
  const committedOrders: StoredOrder[] = [];
  const committedItems: StoredOrderItem[] = [];
  const customers = [
    { customerId: "cust_001", name: "Karachi Foods Mart", city: "Karachi" },
    { customerId: "cust_002", name: "Lahore Grocers", city: "Lahore" },
  ];
  const products = [
    { productId: "prod_chai_bulk", name: "Assam Black Tea Case", catalogPrice: 84 },
    { productId: "prod_basmati_25kg", name: "Aged Basmati Rice Sack", catalogPrice: 48 },
  ];

  const runner: TenantTxRunner = async <T>(
    txOrgId: string,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const draftOrders = [...committedOrders];
    const draftItems = [...committedItems];

    const tx: SqlExecutor = {
      async query<TRow extends SqlRow = SqlRow>(
        sql: string,
        params: readonly SqlParam[] = [],
      ): Promise<TRow[]> {
        const orgId = String(params[0] ?? "");
        if (orgId !== txOrgId) {
          throw new Error(`Tenant mismatch: tx=${txOrgId} param=${orgId}`);
        }

        if (sql === CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL) {
          const key = String(params[1] ?? "");
          const found = draftOrders.find(
            (o) => o.orgId === orgId && o.idempotencyKey === key,
          );
          return found ? ([{ order_id: found.orderId }] as unknown as TRow[]) : [];
        }

        if (sql === CREATE_ORDER_CUSTOMER_SQL) {
          const custId = String(params[1] ?? "");
          const cust = customers.find((c) => c.customerId === custId);
          return cust
            ? ([{ customer_id: cust.customerId, name: cust.name }] as unknown as TRow[])
            : [];
        }

        if (sql.includes("FROM public.products") && sql.includes("product_id IN")) {
          const ids = new Set(params.slice(1).map(String));
          return products
            .filter((p) => ids.has(p.productId))
            .map((p) => ({
              product_id: p.productId,
              name: p.name,
              catalog_price: p.catalogPrice,
            })) as unknown as TRow[];
        }

        if (sql === CREATE_ORDER_INSERT_SQL) {
          draftOrders.push({
            orgId,
            orderId: String(params[1]),
            customerId: String(params[2]),
            orderDate: String(params[3]),
            status: String(params[4]),
          });
          return [];
        }

        if (sql === CREATE_ORDER_INSERT_IDEMPOTENT_SQL) {
          const key = String(params[5] ?? "");
          const conflict = draftOrders.some(
            (o) => o.orgId === orgId && o.idempotencyKey === key,
          );
          if (conflict) {
            return [];
          }
          const orderId = String(params[1]);
          draftOrders.push({
            orgId,
            orderId,
            customerId: String(params[2]),
            orderDate: String(params[3]),
            status: String(params[4]),
            idempotencyKey: key,
          });
          return [{ order_id: orderId }] as unknown as TRow[];
        }

        if (sql === CREATE_ORDER_ITEM_INSERT_SQL) {
          if (options?.failOnOrderItemInsert) {
            throw new Error("Simulated order_items constraint failure");
          }
          draftItems.push({
            orgId,
            orderId: String(params[1]),
            lineNumber: Number(params[2]),
            productId: String(params[3]),
            quantity: Number(params[4]),
            unitPrice: Number(params[5]),
          });
          return [];
        }

        if (sql === GET_ORDER_HEADER_SQL) {
          const orderId = String(params[1] ?? "");
          const match = draftOrders.find(
            (o) => o.orgId === orgId && o.orderId === orderId,
          );
          if (!match) return [];
          const cust = customers.find((c) => c.customerId === match.customerId)!;
          return [
            {
              order_id: match.orderId,
              order_date: match.orderDate,
              status: match.status,
              customer_id: cust.customerId,
              customer_name: cust.name,
              customer_city: cust.city,
            } as unknown as TRow,
          ];
        }

        if (sql === GET_ORDER_ITEMS_SQL) {
          const orderId = String(params[1] ?? "");
          return draftItems
            .filter((i) => i.orgId === orgId && i.orderId === orderId)
            .sort((a, b) => a.lineNumber - b.lineNumber)
            .map((i) => {
              const prod = products.find((p) => p.productId === i.productId)!;
              return {
                line_number: i.lineNumber,
                product_id: i.productId,
                product_name: prod.name,
                quantity: i.quantity,
                unit_price: i.unitPrice,
              } as unknown as TRow;
            });
        }

        if (sql === UPSERT_COMPANY_SETTINGS_SQL) {
          return [
            {
              currency: String(params[1]),
              fiscal_year_start_month: Number(params[2]),
              sales_threshold: Number(params[3]),
              updated_at: "2026-12-17T00:00:00.000Z",
            } as unknown as TRow,
          ];
        }

        if (sql === GET_COMPANY_SETTINGS_SQL) {
          return [
            {
              currency: "USD",
              fiscal_year_start_month: 1,
              sales_threshold: 1000,
              updated_at: "2026-12-17T00:00:00.000Z",
            } as unknown as TRow,
          ];
        }

        if (sql === GET_MONTHLY_NON_CANCELLED_SALES_SQL) {
          const month = String(params[1] ?? "");
          const matchingIds = new Set(
            draftOrders
              .filter(
                (o) =>
                  o.orgId === orgId &&
                  o.status !== "cancelled" &&
                  o.orderDate.startsWith(month),
              )
              .map((o) => o.orderId),
          );
          const total = draftItems
            .filter((i) => i.orgId === orgId && matchingIds.has(i.orderId))
            .reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
          return [{ month, total } as unknown as TRow];
        }

        if (sql === INSERT_EVENT_OUTBOX_SQL) {
          return [
            {
              event_id: String(params[1] ?? "evt_do"),
              event_type: String(params[2] ?? "order.created"),
              payload: String(params[3] ?? "{}"),
              actor_user_id: String(params[4] ?? "system"),
              request_id: String(params[5] ?? "req_do"),
              status: "pending",
              attempts: 0,
              last_error: null,
              dedup_key: params[6] ? String(params[6]) : null,
              created_at: "2026-12-29T00:00:00.000Z",
              published_at: null,
            } as unknown as TRow,
          ];
        }

        throw new Error(`Unhandled SQL in DO test mock: ${sql}`);
      },
    };

    const result = await fn(tx);
    committedOrders.splice(0, committedOrders.length, ...draftOrders);
    committedItems.splice(0, committedItems.length, ...draftItems);
    return result;
  };

  return {
    runner,
    committedOrders,
    committedItems,
  };
}

describe("Step 12 baseline: UserState Durable Objects (drafts, rate limits, alarms, isolation)", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  afterEach(() => {
    setTestTenantTxOverride(null);
  });

  it("isolates UserState objects when the same userId belongs to two different companies", async () => {
    const sharedUserId = `user_shared_${crypto.randomUUID().slice(0, 8)}`;
    const orgA = { orgId: "org_alpha_co", userId: sharedUserId };
    const orgB = { orgId: "org_beta_co", userId: sharedUserId };

    expect(tenantObjectName(orgA)).toBe(`org:org_alpha_co:user:${sharedUserId}`);
    expect(tenantObjectName(orgB)).toBe(`org:org_beta_co:user:${sharedUserId}`);
    expect(tenantObjectName(orgA)).not.toBe(tenantObjectName(orgB));

    const stubA = getUserStateStub(env, orgA);
    const stubB = getUserStateStub(env, orgB);
    expect(stubA.id.toString()).not.toBe(stubB.id.toString());

    await stubA.addToDraft({
      customerId: "cust_001",
      items: [{ productId: "prod_chai_bulk", quantity: 3 }],
    });

    const draftA = await stubA.getDraft();
    const draftB = await stubB.getDraft();
    expect(draftA?.customerId).toBe("cust_001");
    expect(draftB).toBeNull();

    // End-to-end over /mcp with the same user signed in to two separate companies.
    const multiOrgUser = await authenticateUserViaOAuth({
      name: "Shared Multi-Org Rep",
      email: `shared-rep-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const secondOrgId = `org_second_${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
      ).bind(secondOrgId, "Second Wholesale Co", `second-${secondOrgId}`, nowIso),
      env.AUTH_DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
      ).bind(`mem_${secondOrgId}`, secondOrgId, multiOrgUser.userId, nowIso),
      env.AUTH_DB.prepare(
        `INSERT INTO "tenants" ("org_id", "tier", "database_binding", "created_at", "updated_at") VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`,
      ).bind(secondOrgId, nowIso, nowIso),
    ]);

    const company2Session = await authenticateUserViaOAuth({
      name: "Shared Multi-Org Rep",
      email: multiOrgUser.email,
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: secondOrgId,
    });
    expect(company2Session.userId).toBe(multiOrgUser.userId);
    expect(company2Session.orgId).toBe(secondOrgId);
    expect(company2Session.orgId).not.toBe(multiOrgUser.orgId);

    const addCompany1 = await mcpCall<
      ToolCallResult<{ companyId: string; draft: { customerId: string | null } }>
    >(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customerId: "cust_001",
          items: [{ productId: "prod_chai_bulk", quantity: 4 }],
        },
      },
      multiOrgUser.accessToken,
    );
    expect(addCompany1.payload.result?.isError).toBeFalsy();

    const viewCompany2 = await mcpCall<
      ToolCallResult<{ companyId: string; hasDraft: boolean; draft: unknown }>
    >(
      "tools/call",
      { name: "view_draft", arguments: {} },
      company2Session.accessToken,
    );
    expect(viewCompany2.payload.result?.isError).toBeFalsy();
    expect(viewCompany2.payload.result?.structuredContent?.companyId).toBe(secondOrgId);
    expect(viewCompany2.payload.result?.structuredContent?.hasDraft).toBe(false);
    expect(viewCompany2.payload.result?.structuredContent?.draft).toBeNull();

    // Strict schemas reject orgId / userId arguments on all draft tools.
    for (const toolName of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const smuggleRes = await mcpCall<ToolCallResult>(
        "tools/call",
        { name: toolName, arguments: { orgId: multiOrgUser.orgId, userId: multiOrgUser.userId } },
        company2Session.accessToken,
      );
      expect(
        smuggleRes.payload.error !== undefined ||
          smuggleRes.payload.result?.isError === true,
      ).toBe(true);
    }
  });

  it("persists multi-turn drafts across DO eviction, clears on clear_draft, preserves on Neon failure, and submits idempotently", async () => {
    const user = await authenticateUserViaOAuth({
      name: "Draft Builder",
      email: `draft-builder-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Turn 1: set customer and first item.
    const turn1 = await mcpCall<
      ToolCallResult<{ draft: { draftId: string; items: Array<{ productId: string; quantity: number }> } }>
    >(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customerId: "cust_001",
          items: [{ productId: "prod_chai_bulk", quantity: 2 }],
        },
      },
      user.accessToken,
    );
    expect(turn1.payload.result?.isError).toBeFalsy();
    const draftId1 = turn1.payload.result?.structuredContent?.draft.draftId!;

    // Turn 2: add another product and increment existing product quantity.
    const turn2 = await mcpCall<
      ToolCallResult<{ draft: { draftId: string; customerId: string | null; items: Array<{ productId: string; quantity: number }> } }>
    >(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          items: [
            { productId: "prod_chai_bulk", quantity: 3 },
            { productId: "prod_basmati_25kg", quantity: 1 },
          ],
        },
      },
      user.accessToken,
    );
    expect(turn2.payload.result?.isError).toBeFalsy();
    expect(turn2.payload.result?.structuredContent?.draft.draftId).toBe(draftId1);
    expect(turn2.payload.result?.structuredContent?.draft.customerId).toBe("cust_001");
    expect(turn2.payload.result?.structuredContent?.draft.items).toEqual([
      { productId: "prod_chai_bulk", quantity: 5 },
      { productId: "prod_basmati_25kg", quantity: 1 },
    ]);

    // Evict the Durable Object instance to prove state lives in SQLite, not memory.
    const stub = getUserStateStub(env, { orgId: user.orgId, userId: user.userId });
    await evictDurableObject(stub);

    const viewedAfterEviction = await mcpCall<
      ToolCallResult<{ hasDraft: boolean; draft: { draftId: string; items: Array<{ productId: string; quantity: number }> } | null }>
    >("tools/call", { name: "view_draft", arguments: {} }, user.accessToken);
    expect(viewedAfterEviction.payload.result?.structuredContent?.hasDraft).toBe(true);
    expect(viewedAfterEviction.payload.result?.structuredContent?.draft?.draftId).toBe(draftId1);
    expect(viewedAfterEviction.payload.result?.structuredContent?.draft?.items).toHaveLength(2);

    // Failed Neon save must preserve the draft so the user can retry.
    const failingMock = createOrderMockRunner({ failOnOrderItemInsert: true });
    setTestTenantTxOverride(failingMock.runner);
    const failedSubmit = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "submit_draft", arguments: {} },
      user.accessToken,
    );
    expect(failedSubmit.payload.result?.isError).toBe(true);
    expect(failedSubmit.payload.result?.content[0]?.text).toContain("preserved");
    expect(failingMock.committedOrders).toHaveLength(0);

    const stillThere = await stub.getDraft();
    expect(stillThere?.draftId).toBe(draftId1);

    // Successful submit_draft saves to Neon and clears the draft.
    const okMock = createOrderMockRunner();
    setTestTenantTxOverride(okMock.runner);
    const submitRes = await mcpCall<
      ToolCallResult<{ orderId: string; draftId: string; draftCleared: boolean; reused?: boolean; orderTotal: number }>
    >("tools/call", { name: "submit_draft", arguments: {} }, user.accessToken);
    expect(submitRes.payload.result?.isError).toBeFalsy();
    const submittedOrderId = submitRes.payload.result?.structuredContent?.orderId!;
    expect(submitRes.payload.result?.structuredContent?.draftId).toBe(draftId1);
    expect(submitRes.payload.result?.structuredContent?.draftCleared).toBe(true);
    expect(submitRes.payload.result?.structuredContent?.reused).toBe(false);
    expect(submitRes.payload.result?.structuredContent?.orderTotal).toBe(5 * 84 + 48);
    expect(okMock.committedOrders).toHaveLength(1);
    expect(await stub.getDraft()).toBeNull();

    // Simulate a retry after Neon saved the order before draft clearing:
    // calling createOrder with the same idempotencyKey returns the existing order, not a duplicate.
    const retriedOrder = await okMock.runner(user.orgId, (tx) =>
      createOrder(tx, user.orgId, "Draft Builder's Company", {
        customerId: "cust_001",
        items: [
          { productId: "prod_chai_bulk", quantity: 5 },
          { productId: "prod_basmati_25kg", quantity: 1 },
        ],
        idempotencyKey: draftId1,
      }),
    );
    expect(retriedOrder.reused).toBe(true);
    expect(retriedOrder.orderId).toBe(submittedOrderId);
    expect(okMock.committedOrders).toHaveLength(1);

    // clear_draft requires confirmation when an active draft exists (2-call fallback),
    // then reports cleared: false immediately when no active draft remains.
    await mcpCall(
      "tools/call",
      { name: "add_to_draft", arguments: { customerId: "cust_002" } },
      user.accessToken,
    );
    const clearPrompt = await mcpCall<
      ToolCallResult<{
        confirmationRequired: boolean;
        confirmationToken: string;
        expectedConfirmation: string;
      }>
    >(
      "tools/call",
      { name: "clear_draft", arguments: {} },
      user.accessToken,
    );
    expect(clearPrompt.payload.result?.structuredContent?.confirmationRequired).toBe(true);
    const cleared1 = await mcpCall<ToolCallResult<{ cleared: boolean }>>(
      "tools/call",
      {
        name: "clear_draft",
        arguments: {
          confirmationToken:
            clearPrompt.payload.result?.structuredContent?.confirmationToken,
          confirmationText:
            clearPrompt.payload.result?.structuredContent?.expectedConfirmation,
        },
      },
      user.accessToken,
    );
    expect(cleared1.payload.result?.structuredContent?.cleared).toBe(true);
    const cleared2 = await mcpCall<ToolCallResult<{ cleared: boolean }>>(
      "tools/call",
      { name: "clear_draft", arguments: {} },
      user.accessToken,
    );
    expect(cleared2.payload.result?.structuredContent?.cleared).toBe(false);
  });

  it("enforces 20 write-tool calls per user per minute under truly simultaneous Promise.all load", async () => {
    const user = await authenticateUserViaOAuth({
      name: "Burst Writer",
      email: `burst-writer-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const otherUser = await authenticateUserViaOAuth({
      name: "Unaffected User",
      email: `other-writer-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createOrderMockRunner();
    setTestTenantTxOverride(mock.runner);

    // Fire 25 truly simultaneous write calls in parallel.
    const totalCalls = MAX_WRITES_PER_MINUTE + 5;
    const responses = await Promise.all(
      Array.from({ length: totalCalls }, (_, idx) =>
        mcpCall<ToolCallResult>(
          "tools/call",
          idx % 2 === 0
            ? {
                name: "add_to_draft",
                arguments: {
                  customerId: "cust_001",
                  items: [{ productId: "prod_chai_bulk", quantity: 1 }],
                },
              }
            : {
                name: "update_company_settings",
                arguments: {
                  currency: "USD",
                  fiscalYearStartMonth: 1,
                  salesThreshold: 1000 + idx,
                },
              },
          user.accessToken,
        ),
      ),
    );

    const allowed = responses.filter((r) => !r.payload.result?.isError);
    const rejected = responses.filter((r) => r.payload.result?.isError === true);

    expect(allowed).toHaveLength(MAX_WRITES_PER_MINUTE);
    expect(rejected).toHaveLength(5);

    for (const r of rejected) {
      const text = r.payload.result?.content[0]?.text ?? "";
      expect(text).toContain("Rate limit exceeded (429)");
      expect(text).toMatch(/wait at least \d+ second\(s\)/i);
      expect(text).toContain("Do NOT retry immediately");
    }

    // Read tools (view_draft) remain unaffected even when write quota is exhausted.
    const readStillWorks = await mcpCall<ToolCallResult<{ hasDraft: boolean }>>(
      "tools/call",
      { name: "view_draft", arguments: {} },
      user.accessToken,
    );
    expect(readStillWorks.payload.result?.isError).toBeFalsy();
    expect(readStillWorks.payload.result?.structuredContent?.hasDraft).toBe(true);

    // Another user's write limit is independent.
    const otherWrite = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "add_to_draft",
        arguments: { customerId: "cust_002" },
      },
      otherUser.accessToken,
    );
    expect(otherWrite.payload.result?.isError).toBeFalsy();
  });

  it("clears drafts left untouched for 24 hours via the Durable Object alarm", async () => {
    const caller = {
      orgId: `org_alarm_${crypto.randomUUID().slice(0, 8)}`,
      userId: `user_alarm_${crypto.randomUUID().slice(0, 8)}`,
    };
    const stub = getUserStateStub(env, caller);

    const created = await stub.addToDraft({
      customerId: "cust_001",
      items: [{ productId: "prod_chai_bulk", quantity: 2 }],
    });
    expect(created.draftId).toBeTruthy();

    // If the draft is only 1 hour old, alarm() must keep it and reschedule.
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      state.storage.sql.exec("UPDATE draft_order SET updated_at = ? WHERE id = 1", oneHourAgo);
    });
    const ranFresh = await runDurableObjectAlarm(stub);
    expect(ranFresh).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();

    // Once untouched for 24 hours, alarm() deletes the stale draft.
    const over24HoursAgo = Date.now() - DRAFT_TTL_MS - 1_000;
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      state.storage.sql.exec("UPDATE draft_order SET updated_at = ? WHERE id = 1", over24HoursAgo);
      await state.storage.setAlarm(Date.now() + 1_000);
    });
    const ranStale = await runDurableObjectAlarm(stub);
    expect(ranStale).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });
});
