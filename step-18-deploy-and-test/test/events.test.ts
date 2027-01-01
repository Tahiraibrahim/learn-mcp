import {
  SELF,
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getCompanyEventsStub } from "../src/company-events.js";
import {
  setTestTenantTxOverride,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TenantTxRunner,
} from "../src/db.js";
import {
  EVENTS_DLQ_NAME,
  EVENTS_QUEUE_NAME,
  MCP_EVENTS_EXTENSION_ID,
  WebhookSecurityError,
  deliverWebhookEvent,
  handleEventsQueueBatch,
  signWebhookPayload,
  validateWebhookUrlForDelivery,
  verifyWebhookSignature,
  type EventQueueMessage,
} from "../src/events.js";
import worker from "../src/index.js";
import {
  CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
  CREATE_ORDER_CUSTOMER_SQL,
  CREATE_ORDER_INSERT_IDEMPOTENT_SQL,
  CREATE_ORDER_INSERT_SQL,
  CREATE_ORDER_ITEM_INSERT_SQL,
  DEACTIVATE_EVENT_SUBSCRIPTION_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_EVENT_OUTBOX_SQL,
  GET_EVENT_SUBSCRIPTION_SQL,
  GET_MONTHLY_NON_CANCELLED_SALES_SQL,
  INSERT_EVENT_OUTBOX_SQL,
  LIST_EVENT_SUBSCRIPTIONS_SQL,
  LIST_RECENT_EVENTS_SQL,
  MARK_EVENT_OUTBOX_FAILED_SQL,
  MARK_EVENT_OUTBOX_PUBLISHED_SQL,
  RECORD_EVENT_OUTBOX_ATTEMPT_SQL,
  UPSERT_EVENT_SUBSCRIPTION_SQL,
} from "../src/sales.js";

const ORIGIN = "https://learn-mcp-step-18.example.workers.dev";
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
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return base64UrlEncode(new Uint8Array(digest));
}

function extractSetCookies(response: Response): string[] {
  const hdrs = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === "function") {
    return hdrs.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookies(existing: string, response: Response): string {
  const map = new Map<string, string>();
  for (const pair of existing.split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  for (const rawCookie of extractSetCookies(response)) {
    const firstPart = rawCookie.split(";")[0]?.trim() ?? "";
    const eq = firstPart.indexOf("=");
    if (eq > 0) {
      map.set(firstPart.slice(0, eq), firstPart.slice(eq + 1));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function registerClient(clientName: string): Promise<string> {
  const res = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { client_id: string };
  return data.client_id;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length < 2) {
    throw new Error("Expected JWT access token.");
  }
  const padded = parts[1]!
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(parts[1]!.length / 4) * 4, "=");
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function signUpAndCreateOrgToken(options: {
  email: string;
  name: string;
  orgName: string;
  orgSlug: string;
  scopes?: string;
}) {
  const password = "Stockroom-Events-Test-123!";
  const clientId = await registerClient(`Client ${options.orgSlug}`);
  const codeVerifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const state = `state-${crypto.randomUUID()}`;

  const authUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set(
    "scope",
    options.scopes ?? "openid profile email sales:read sales:write",
  );
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", MCP_RESOURCE);

  const authzRes = await SELF.fetch(authUrl.toString(), { redirect: "manual" });
  expect(authzRes.status).toBe(302);
  const loginLocation = authzRes.headers.get("location");
  expect(loginLocation).toContain("/login?");
  const loginOAuthQuery = new URL(loginLocation!, ORIGIN).search.slice(1);

  const signUpRes = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: ORIGIN,
    },
    body: JSON.stringify({
      email: options.email,
      password,
      name: options.name,
      oauth_query: loginOAuthQuery,
    }),
  });
  expect(signUpRes.status).toBe(200);
  let cookieJar = mergeCookies("", signUpRes);
  const signUpData = (await signUpRes.json()) as { url?: string };
  let nextUrl = new URL(signUpData.url!, ORIGIN);

  if (nextUrl.pathname === "/select-organization") {
    const selectOrgQuery = nextUrl.search.slice(1);
    const createOrgRes = await SELF.fetch(
      `${ORIGIN}/api/auth/organization/create`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: ORIGIN,
          Cookie: cookieJar,
        },
        body: JSON.stringify({
          name: options.orgName,
          slug: options.orgSlug,
        }),
      },
    );
    expect(createOrgRes.status).toBe(200);
    cookieJar = mergeCookies(cookieJar, createOrgRes);
    const orgBody = (await createOrgRes.json()) as { id: string };

    const setActiveRes = await SELF.fetch(
      `${ORIGIN}/api/auth/organization/set-active`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: ORIGIN,
          Cookie: cookieJar,
        },
        body: JSON.stringify({ organizationId: orgBody.id }),
      },
    );
    expect(setActiveRes.status).toBe(200);
    cookieJar = mergeCookies(cookieJar, setActiveRes);

    const contRes = await SELF.fetch(`${ORIGIN}/api/auth/oauth2/continue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: cookieJar,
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
        Cookie: cookieJar,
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
      code_verifier: codeVerifier,
      resource: MCP_RESOURCE,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenJson.access_token);
  expect(claims.sub, `Missing sub in JWT: ${JSON.stringify(claims)}`).toBeTruthy();
  expect(claims.org_id, `Missing org_id in JWT: ${JSON.stringify(claims)}`).toBeTruthy();

  return {
    userId: String(claims.sub ?? ""),
    orgId: String(claims.org_id ?? ""),
    orgName: options.orgName,
    accessToken: tokenJson.access_token,
  };
}

async function mcpCall<TResult = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown>,
  accessToken: string,
  meta?: Record<string, unknown>,
): Promise<{ status: number; payload: JsonRpcResponse<TResult> }> {
  const res = await SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Host: new URL(ORIGIN).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: meta ? { ...params, _meta: meta } : params,
    }),
  });

  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let payload: JsonRpcResponse<TResult>;
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim();
    payload = JSON.parse(dataLine ?? "{}") as JsonRpcResponse<TResult>;
  } else {
    payload = JSON.parse(text) as JsonRpcResponse<TResult>;
  }
  return { status: res.status, payload };
}

interface OutboxRowInMem {
  orgId: string;
  eventId: string;
  eventType: string;
  payload: unknown;
  actorUserId: string;
  requestId: string;
  status: string;
  attempts: number;
  lastError: string | null;
  dedupKey: string | null;
  createdAt: string;
  publishedAt: string | null;
}

interface SubRowInMem {
  orgId: string;
  subscriptionId: string;
  subscriberUserId: string;
  deliveryMode: string;
  eventTypes: string[];
  webhookUrl: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

function createEventsTestTenantRunner(options?: {
  salesThreshold?: number;
  failOrderItemInsert?: boolean;
}) {
  const threshold = options?.salesThreshold ?? 1000;
  let seq = 0;

  const customers = [
    { customerId: "cust_001", name: "Al-Noor Grocers", email: "private@alnoor.test", city: "Lahore" },
  ];
  const products = [
    { productId: "prod_chai_bulk", name: "Cardamom Chai (5kg)", catalogPrice: 250.0 },
    { productId: "prod_spice_mix", name: "Biryani Spice Pack", catalogPrice: 600.0 },
  ];

  const committedOrders: Array<{
    orgId: string;
    orderId: string;
    customerId: string;
    orderDate: string;
    status: string;
    idempotencyKey?: string;
  }> = [];
  const committedItems: Array<{
    orgId: string;
    orderId: string;
    lineNumber: number;
    productId: string;
    quantity: number;
    unitPrice: number;
  }> = [];
  const committedOutbox: OutboxRowInMem[] = [];
  const committedSubs: SubRowInMem[] = [];

  const runner: TenantTxRunner = async <T>(
    orgId: string,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const draftOrders = committedOrders.map((o) => ({ ...o }));
    const draftItems = committedItems.map((i) => ({ ...i }));
    const draftOutbox = committedOutbox.map((e) => ({ ...e }));
    const draftSubs = committedSubs.map((s) => ({
      ...s,
      eventTypes: [...s.eventTypes],
    }));

    const tx: SqlExecutor = {
      async query<TRow extends SqlRow = SqlRow>(
        sql: string,
        params: readonly SqlParam[] = [],
      ): Promise<TRow[]> {
        const paramOrg = String(params[0] ?? "");
        if (paramOrg !== orgId) {
          throw new Error(`Tenant mismatch: tx=${orgId} param=${paramOrg}`);
        }

        if (sql === CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL) {
          const key = String(params[1] ?? "");
          const hit = draftOrders.find(
            (o) => o.orgId === orgId && o.idempotencyKey === key,
          );
          return (hit ? [{ order_id: hit.orderId }] : []) as unknown as TRow[];
        }

        if (sql === CREATE_ORDER_CUSTOMER_SQL) {
          const cust = customers.find((c) => c.customerId === String(params[1]));
          return (cust ? [{ customer_id: cust.customerId, name: cust.name }] : []) as unknown as TRow[];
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
          const key = String(params[5]);
          if (draftOrders.some((o) => o.orgId === orgId && o.idempotencyKey === key)) {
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
          if (options?.failOrderItemInsert) {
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

        if (sql === GET_COMPANY_SETTINGS_SQL) {
          return [
            {
              currency: "USD",
              fiscal_year_start_month: 1,
              sales_threshold: threshold,
              updated_at: "2026-12-29T00:00:00.000Z",
            },
          ] as unknown as TRow[];
        }

        if (sql === GET_MONTHLY_NON_CANCELLED_SALES_SQL) {
          const month = String(params[1]);
          const orderIds = new Set(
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
            .filter((i) => i.orgId === orgId && orderIds.has(i.orderId))
            .reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
          return [{ month, total }] as unknown as TRow[];
        }

        if (sql === INSERT_EVENT_OUTBOX_SQL) {
          const dedupKey = params[6] ? String(params[6]) : null;
          if (
            dedupKey &&
            draftOutbox.some((e) => e.orgId === orgId && e.dedupKey === dedupKey)
          ) {
            return [];
          }
          seq += 1;
          const row: OutboxRowInMem = {
            orgId,
            eventId: String(params[1]),
            eventType: String(params[2]),
            payload: JSON.parse(String(params[3])),
            actorUserId: String(params[4]),
            requestId: String(params[5]),
            status: "pending",
            attempts: 0,
            lastError: null,
            dedupKey,
            createdAt: new Date(Date.UTC(2026, 11, 29, 0, 0, seq)).toISOString(),
            publishedAt: null,
          };
          draftOutbox.push(row);
          return [
            {
              event_id: row.eventId,
              event_type: row.eventType,
              payload: row.payload,
              actor_user_id: row.actorUserId,
              request_id: row.requestId,
              status: row.status,
              attempts: row.attempts,
              last_error: row.lastError,
              dedup_key: row.dedupKey,
              created_at: row.createdAt,
              published_at: row.publishedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === GET_EVENT_OUTBOX_SQL) {
          const hit = draftOutbox.find(
            (e) => e.orgId === orgId && e.eventId === String(params[1]),
          );
          if (!hit) return [];
          return [
            {
              event_id: hit.eventId,
              event_type: hit.eventType,
              payload: hit.payload,
              actor_user_id: hit.actorUserId,
              request_id: hit.requestId,
              status: hit.status,
              attempts: hit.attempts,
              last_error: hit.lastError,
              dedup_key: hit.dedupKey,
              created_at: hit.createdAt,
              published_at: hit.publishedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === MARK_EVENT_OUTBOX_PUBLISHED_SQL) {
          const hit = draftOutbox.find(
            (e) => e.orgId === orgId && e.eventId === String(params[1]),
          );
          if (!hit) return [];
          hit.status = "published";
          hit.attempts += 1;
          hit.lastError = null;
          hit.publishedAt = new Date().toISOString();
          return [
            {
              event_id: hit.eventId,
              event_type: hit.eventType,
              payload: hit.payload,
              actor_user_id: hit.actorUserId,
              request_id: hit.requestId,
              status: hit.status,
              attempts: hit.attempts,
              last_error: hit.lastError,
              dedup_key: hit.dedupKey,
              created_at: hit.createdAt,
              published_at: hit.publishedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === MARK_EVENT_OUTBOX_FAILED_SQL) {
          const hit = draftOutbox.find(
            (e) => e.orgId === orgId && e.eventId === String(params[1]),
          );
          if (!hit) return [];
          hit.status = "failed";
          hit.attempts += 1;
          hit.lastError = String(params[2] ?? "");
          return [
            {
              event_id: hit.eventId,
              event_type: hit.eventType,
              payload: hit.payload,
              actor_user_id: hit.actorUserId,
              request_id: hit.requestId,
              status: hit.status,
              attempts: hit.attempts,
              last_error: hit.lastError,
              dedup_key: hit.dedupKey,
              created_at: hit.createdAt,
              published_at: hit.publishedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === RECORD_EVENT_OUTBOX_ATTEMPT_SQL) {
          const hit = draftOutbox.find(
            (e) => e.orgId === orgId && e.eventId === String(params[1]),
          );
          if (!hit) return [];
          hit.attempts += 1;
          hit.lastError = String(params[2] ?? "");
          return [
            {
              event_id: hit.eventId,
              event_type: hit.eventType,
              payload: hit.payload,
              actor_user_id: hit.actorUserId,
              request_id: hit.requestId,
              status: hit.status,
              attempts: hit.attempts,
              last_error: hit.lastError,
              dedup_key: hit.dedupKey,
              created_at: hit.createdAt,
              published_at: hit.publishedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === LIST_RECENT_EVENTS_SQL) {
          const eventType = params[1] ? String(params[1]) : null;
          const limit = Number(params[2] ?? 20);
          return draftOutbox
            .filter(
              (e) =>
                e.orgId === orgId &&
                (eventType === null || e.eventType === eventType),
            )
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, limit)
            .map((e) => ({
              event_id: e.eventId,
              event_type: e.eventType,
              payload: e.payload,
              actor_user_id: e.actorUserId,
              request_id: e.requestId,
              status: e.status,
              attempts: e.attempts,
              last_error: e.lastError,
              dedup_key: e.dedupKey,
              created_at: e.createdAt,
              published_at: e.publishedAt,
            })) as unknown as TRow[];
        }

        if (sql === UPSERT_EVENT_SUBSCRIPTION_SQL) {
          const subId = String(params[1]);
          const parsedTypes = JSON.parse(String(params[4] ?? "[]")) as string[];
          const now = new Date().toISOString();
          const existing = draftSubs.find(
            (s) => s.orgId === orgId && s.subscriptionId === subId,
          );
          if (existing) {
            existing.deliveryMode = String(params[3]);
            existing.eventTypes = [...parsedTypes];
            existing.webhookUrl = params[5] ? String(params[5]) : null;
            existing.active = Boolean(params[6]);
            existing.updatedAt = now;
          } else {
            draftSubs.push({
              orgId,
              subscriptionId: subId,
              subscriberUserId: String(params[2]),
              deliveryMode: String(params[3]),
              eventTypes: [...parsedTypes],
              webhookUrl: params[5] ? String(params[5]) : null,
              active: Boolean(params[6]),
              createdAt: now,
              updatedAt: now,
            });
          }
          const saved = draftSubs.find(
            (s) => s.orgId === orgId && s.subscriptionId === subId,
          )!;
          return [
            {
              subscription_id: saved.subscriptionId,
              subscriber_user_id: saved.subscriberUserId,
              delivery_mode: saved.deliveryMode,
              event_types: saved.eventTypes,
              webhook_url: saved.webhookUrl,
              active: saved.active,
              created_at: saved.createdAt,
              updated_at: saved.updatedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === GET_EVENT_SUBSCRIPTION_SQL) {
          const hit = draftSubs.find(
            (s) => s.orgId === orgId && s.subscriptionId === String(params[1]),
          );
          if (!hit) return [];
          return [
            {
              subscription_id: hit.subscriptionId,
              subscriber_user_id: hit.subscriberUserId,
              delivery_mode: hit.deliveryMode,
              event_types: hit.eventTypes,
              webhook_url: hit.webhookUrl,
              active: hit.active,
              created_at: hit.createdAt,
              updated_at: hit.updatedAt,
            },
          ] as unknown as TRow[];
        }

        if (sql === LIST_EVENT_SUBSCRIPTIONS_SQL) {
          const userFilter = params[1] ? String(params[1]) : null;
          const activeFilter =
            params[2] === null || params[2] === undefined
              ? null
              : Boolean(params[2]);
          const limit = Number(params[3] ?? 25);
          return draftSubs
            .filter(
              (s) =>
                s.orgId === orgId &&
                (userFilter === null || s.subscriberUserId === userFilter) &&
                (activeFilter === null || s.active === activeFilter),
            )
            .slice(0, limit)
            .map((s) => ({
              subscription_id: s.subscriptionId,
              subscriber_user_id: s.subscriberUserId,
              delivery_mode: s.deliveryMode,
              event_types: s.eventTypes,
              webhook_url: s.webhookUrl,
              active: s.active,
              created_at: s.createdAt,
              updated_at: s.updatedAt,
            })) as unknown as TRow[];
        }

        if (sql === DEACTIVATE_EVENT_SUBSCRIPTION_SQL) {
          const hit = draftSubs.find(
            (s) => s.orgId === orgId && s.subscriptionId === String(params[1]),
          );
          if (!hit) return [];
          hit.active = false;
          hit.updatedAt = new Date().toISOString();
          return [
            {
              subscription_id: hit.subscriptionId,
              subscriber_user_id: hit.subscriberUserId,
              delivery_mode: hit.deliveryMode,
              event_types: hit.eventTypes,
              webhook_url: hit.webhookUrl,
              active: hit.active,
              created_at: hit.createdAt,
              updated_at: hit.updatedAt,
            },
          ] as unknown as TRow[];
        }

        throw new Error(`Unhandled SQL in events test mock: ${sql}`);
      },
    };

    const result = await fn(tx);
    committedOrders.splice(0, committedOrders.length, ...draftOrders);
    committedItems.splice(0, committedItems.length, ...draftItems);
    committedOutbox.splice(0, committedOutbox.length, ...draftOutbox);
    committedSubs.splice(0, committedSubs.length, ...draftSubs);
    return result;
  };

  return {
    runner,
    committedOrders,
    committedOutbox,
    committedSubs,
  };
}

describe("Step 15: MCP Events, Transactional Outbox, Webhook Security & Tenant Isolation", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  afterEach(() => {
    setTestTenantTxOverride(null);
    vi.restoreAllMocks();
  });

  it("advertises io.modelcontextprotocol/events capability alongside tasks", async () => {
    const user = await signUpAndCreateOrgToken({
      email: `cap-${crypto.randomUUID()}@example.com`,
      name: "Cap Tester",
      orgName: "Cap Co",
      orgSlug: `cap-${crypto.randomUUID().slice(0, 8)}`,
    });

    const { status, payload } = await mcpCall<{
      capabilities: {
        extensions?: Record<string, unknown>;
      };
    }>(
      "initialize",
      {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "events-test", version: "1.0.0" },
      },
      user.accessToken,
    );

    expect(status).toBe(200);
    expect(payload.error).toBeUndefined();
    expect(payload.result?.capabilities.extensions?.[MCP_EVENTS_EXTENSION_ID]).toEqual({
      subscribe: {},
      poll: {},
      push: {},
      webhook: {},
    });
  });

  it("emits order.created & deduplicated sales.threshold_reached via transactional outbox and rolls back cleanly on failure", async () => {
    const user = await signUpAndCreateOrgToken({
      email: `outbox-${crypto.randomUUID()}@example.com`,
      name: "Outbox Owner",
      orgName: "Outbox Co",
      orgSlug: `outbox-${crypto.randomUUID().slice(0, 8)}`,
    });

    // 1. Failing create_order rolls back both orders and event_outbox rows.
    const failingMock = createEventsTestTenantRunner({
      salesThreshold: 500,
      failOrderItemInsert: true,
    });
    setTestTenantTxOverride(failingMock.runner);

    const queueSpy = vi
      .spyOn(env.EVENTS_QUEUE, "sendBatch")
      .mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });

    const failCall = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-10",
          items: [{ productId: "prod_chai_bulk", quantity: 3 }],
        },
      },
      user.accessToken,
    );
    expect(failCall.status).toBe(200);
    expect(failCall.payload.result?.isError).toBe(true);
    expect(failingMock.committedOrders).toHaveLength(0);
    expect(failingMock.committedOutbox).toHaveLength(0);
    expect(queueSpy).not.toHaveBeenCalled();

    // 2. Successful create_order writes order.created + sales.threshold_reached (without PII) and enqueues them.
    const liveMock = createEventsTestTenantRunner({ salesThreshold: 500 });
    setTestTenantTxOverride(liveMock.runner);

    const firstOrderCall = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-10",
          items: [{ productId: "prod_spice_mix", quantity: 1 }],
        },
      },
      user.accessToken,
    );
    expect(firstOrderCall.status).toBe(200);
    expect(firstOrderCall.payload.result?.isError).not.toBe(true);

    expect(liveMock.committedOutbox).toHaveLength(2);
    const orderEvt = liveMock.committedOutbox.find(
      (e) => e.eventType === "order.created",
    )!;
    expect(orderEvt.payload).toEqual({
      orderId: expect.any(String),
      total: 600,
      customerName: "Al-Noor Grocers",
    });
    expect(JSON.stringify(orderEvt.payload)).not.toContain("private@alnoor.test");

    const thresholdEvt = liveMock.committedOutbox.find(
      (e) => e.eventType === "sales.threshold_reached",
    )!;
    expect(thresholdEvt.payload).toEqual({
      month: "2026-12",
      total: 600,
      threshold: 500,
    });
    expect(queueSpy).toHaveBeenCalledTimes(1);

    // 3. Second order in the same month emits order.created, NOT a second sales.threshold_reached.
    const secondOrderCall = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-15",
          items: [{ productId: "prod_chai_bulk", quantity: 1 }],
        },
      },
      user.accessToken,
    );
    expect(secondOrderCall.status).toBe(200);
    expect(liveMock.committedOutbox).toHaveLength(3);
    expect(
      liveMock.committedOutbox.filter(
        (e) => e.eventType === "sales.threshold_reached",
      ),
    ).toHaveLength(1);
  });

  it("enforces strict tenant isolation across companies (list_recent_events, subscriptions, poll, and delivery guard)", async () => {
    const companyA = await signUpAndCreateOrgToken({
      email: `iso-a-${crypto.randomUUID()}@example.com`,
      name: "Alice A",
      orgName: "Alpha Goods",
      orgSlug: `alpha-${crypto.randomUUID().slice(0, 8)}`,
    });
    const companyB = await signUpAndCreateOrgToken({
      email: `iso-b-${crypto.randomUUID()}@example.com`,
      name: "Bob B",
      orgName: "Beta Goods",
      orgSlug: `beta-${crypto.randomUUID().slice(0, 8)}`,
    });

    const mock = createEventsTestTenantRunner({ salesThreshold: 500 });
    setTestTenantTxOverride(mock.runner);
    vi.spyOn(env.EVENTS_QUEUE, "sendBatch").mockResolvedValue({
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    });

    // Company A subscribes and creates an order.
    const subA = await mcpCall<ToolCallResult<{ subscriptionId: string }>>(
      "tools/call",
      {
        name: "subscribe_to_events",
        arguments: {
          deliveryMode: "poll",
          eventTypes: ["order.created", "sales.threshold_reached"],
        },
      },
      companyA.accessToken,
    );
    expect(subA.payload.result?.isError).not.toBe(true);
    const subAId = subA.payload.result?.structuredContent?.subscriptionId!;

    await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-20",
          items: [{ productId: "prod_spice_mix", quantity: 1 }],
        },
      },
      companyA.accessToken,
    );

    // Company A sees its own events and subscription.
    const eventsA = await mcpCall<
      ToolCallResult<{ count: number; events: Array<{ companyId: string }> }>
    >(
      "tools/call",
      { name: "list_recent_events", arguments: {} },
      companyA.accessToken,
    );
    expect(eventsA.payload.result?.structuredContent?.count).toBe(2);
    expect(
      eventsA.payload.result?.structuredContent?.events.every(
        (e) => e.companyId === companyA.orgId,
      ),
    ).toBe(true);

    // Company B sees zero events and zero subscriptions from Company A.
    const eventsB = await mcpCall<ToolCallResult<{ count: number }>>(
      "tools/call",
      { name: "list_recent_events", arguments: {} },
      companyB.accessToken,
    );
    expect(eventsB.payload.result?.structuredContent?.count).toBe(0);

    const subsB = await mcpCall<ToolCallResult<{ count: number }>>(
      "tools/call",
      { name: "list_event_subscriptions", arguments: {} },
      companyB.accessToken,
    );
    expect(subsB.payload.result?.structuredContent?.count).toBe(0);

    const pollB = await mcpCall<{ events: unknown[] }>(
      "events/poll",
      {},
      companyB.accessToken,
    );
    expect(pollB.payload.result?.events).toHaveLength(0);

    // Company B cannot deactivate Company A's subscription.
    const unsubCross = await mcpCall(
      "events/unsubscribe",
      { subscriptionId: subAId },
      companyB.accessToken,
    );
    expect(unsubCross.payload.error).toBeDefined();

    // Delivery-time companyId guard blocks any cross-company webhook dispatch.
    await expect(
      deliverWebhookEvent(
        {
          companyId: companyA.orgId,
          eventId: "evt_cross",
          eventType: "order.created",
          payload: { orderId: "ord_1", total: 100, customerName: "Test" },
          createdAt: "2026-12-29T00:00:00.000Z",
        },
        {
          companyId: companyB.orgId,
          subscriptionId: "sub_b",
          webhookUrl: "https://hooks.example.com/events",
        },
        env,
      ),
    ).rejects.toThrow(WebhookSecurityError);
  });

  it("ignores duplicate event deliveries (idempotent queue & CompanyEvents DO deduplication)", async () => {
    const user = await signUpAndCreateOrgToken({
      email: `dup-${crypto.randomUUID()}@example.com`,
      name: "Dup Owner",
      orgName: "Dup Co",
      orgSlug: `dup-${crypto.randomUUID().slice(0, 8)}`,
    });

    const mock = createEventsTestTenantRunner({ salesThreshold: 10_000 });
    setTestTenantTxOverride(mock.runner);

    const enqueuedMessages: EventQueueMessage[] = [];
    vi.spyOn(env.EVENTS_QUEUE, "sendBatch").mockImplementation(async (batch) => {
      for (const item of batch) {
        enqueuedMessages.push(item.body as EventQueueMessage);
      }
      return { metadata: { metrics: { backlogCount: enqueuedMessages.length, backlogBytes: 0 } } };
    });

    // Register a public HTTPS webhook subscription.
    await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "subscribe_to_events",
        arguments: {
          deliveryMode: "webhook",
          eventTypes: ["order.created"],
          webhookUrl: "https://webhooks.example.com/stockroom",
        },
      },
      user.accessToken,
    );

    await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-21",
          items: [{ productId: "prod_chai_bulk", quantity: 1 }],
        },
      },
      user.accessToken,
    );

    expect(enqueuedMessages).toHaveLength(1);
    const msg = enqueuedMessages[0]!;

    const webhookFetch = vi.fn(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;

    // First delivery succeeds and calls webhook once.
    const batch1 = createMessageBatch(EVENTS_QUEUE_NAME, [
      { id: "msg-1", timestamp: new Date(), body: msg, attempts: 1 },
    ]);
    const summary1 = await handleEventsQueueBatch(batch1, env, webhookFetch);
    expect(summary1.delivered).toBe(1);
    expect(summary1.skippedDuplicate).toBe(0);
    expect(webhookFetch).toHaveBeenCalledTimes(1);

    // Second (duplicate) delivery is ignored both by outbox status and DO PK.
    const batch2 = createMessageBatch(EVENTS_QUEUE_NAME, [
      { id: "msg-2", timestamp: new Date(), body: msg, attempts: 1 },
    ]);
    const summary2 = await handleEventsQueueBatch(batch2, env, webhookFetch);
    expect(summary2.skippedDuplicate).toBe(1);
    expect(summary2.delivered).toBe(0);
    expect(webhookFetch).toHaveBeenCalledTimes(1);

    // Also verify Worker queue() entrypoint routes EVENTS_DLQ_NAME cleanly.
    const dlqBatch = createMessageBatch(EVENTS_DLQ_NAME, [
      { id: "dlq-1", timestamp: new Date(), body: msg, attempts: 3 },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(dlqBatch, env, ctx);
    const dlqRes = await getQueueResult(dlqBatch, ctx);
    expect(dlqRes.outcome).toBe("ok");
  });

  it("blocks SSRF webhook URLs (http, private/loopback/metadata/obfuscated IPs), blocks 3xx redirects, and verifies HMAC + replay window", async () => {
    const blockedUrls = [
      "http://webhooks.example.com/hook",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://172.16.5.4/hook",
      "https://192.168.1.10/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://2130706433/hook",
      "https://0x7f000001/hook",
      "https://user:pass@webhooks.example.com/hook",
    ];
    for (const url of blockedUrls) {
      expect(() => validateWebhookUrlForDelivery(url)).toThrow(
        WebhookSecurityError,
      );
    }

    expect(
      validateWebhookUrlForDelivery("https://webhooks.example.com/stockroom")
        .hostname,
    ).toBe("webhooks.example.com");

    // Block 3xx redirect responses and verify redirect: "manual" is passed.
    let capturedInit: RequestInit | undefined;
    const redirectFetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1/internal" },
      });
    }) as typeof fetch;

    await expect(
      deliverWebhookEvent(
        {
          companyId: "org_test",
          eventId: "evt_redir",
          eventType: "order.created",
          payload: { orderId: "ord_1", total: 50, customerName: "Test" },
          createdAt: "2026-12-29T00:00:00.000Z",
        },
        {
          companyId: "org_test",
          subscriptionId: "sub_1",
          webhookUrl: "https://webhooks.example.com/redirect",
        },
        { WEBHOOK_SIGNING_SECRET: "super-secret-signing-key-32-bytes!!" },
        redirectFetcher,
      ),
    ).rejects.toThrow(/redirect/i);
    expect(capturedInit?.redirect).toBe("manual");

    // Verify HMAC signing + replay window check.
    const secret = "super-secret-signing-key-32-bytes!!";
    const body = JSON.stringify({ eventId: "evt_1" });
    const now = 1_798_500_000;
    const signed = await signWebhookPayload(secret, now, body);
    expect(
      await verifyWebhookSignature(secret, signed.signatureHeader, body, now + 60),
    ).toEqual({ valid: true });
    expect(
      (
        await verifyWebhookSignature(
          secret,
          signed.signatureHeader,
          body,
          now + 900,
        )
      ).valid,
    ).toBe(false);
    expect(
      (
        await verifyWebhookSignature(
          secret,
          signed.signatureHeader,
          '{"eventId":"tampered"}',
          now + 10,
        )
      ).valid,
    ).toBe(false);
  });

  it("re-checks live D1 membership at delivery time and stops delivering when a subscriber is removed", async () => {
    const user = await signUpAndCreateOrgToken({
      email: `removed-${crypto.randomUUID()}@example.com`,
      name: "Removed Member",
      orgName: "Membership Co",
      orgSlug: `member-${crypto.randomUUID().slice(0, 8)}`,
    });

    const mock = createEventsTestTenantRunner({ salesThreshold: 10_000 });
    setTestTenantTxOverride(mock.runner);

    const enqueuedMessages: EventQueueMessage[] = [];
    vi.spyOn(env.EVENTS_QUEUE, "sendBatch").mockImplementation(async (batch) => {
      for (const item of batch) {
        enqueuedMessages.push(item.body as EventQueueMessage);
      }
      return { metadata: { metrics: { backlogCount: enqueuedMessages.length, backlogBytes: 0 } } };
    });

    const subRes = await mcpCall<ToolCallResult<{ subscriptionId: string }>>(
      "tools/call",
      {
        name: "subscribe_to_events",
        arguments: {
          deliveryMode: "webhook",
          eventTypes: ["order.created"],
          webhookUrl: "https://webhooks.example.com/removed-check",
        },
      },
      user.accessToken,
    );
    const subId = subRes.payload.result?.structuredContent?.subscriptionId!;

    await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-22",
          items: [{ productId: "prod_chai_bulk", quantity: 1 }],
        },
      },
      user.accessToken,
    );

    // Remove user from D1 `member` table before the Queue batch runs.
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(user.orgId, user.userId)
      .run();

    const webhookFetch = vi.fn(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;

    const batch = createMessageBatch(EVENTS_QUEUE_NAME, [
      {
        id: "msg-removed",
        timestamp: new Date(),
        body: enqueuedMessages[0]!,
        attempts: 1,
      },
    ]);
    const summary = await handleEventsQueueBatch(batch, env, webhookFetch);
    expect(summary.skippedRemovedUser).toBe(1);
    expect(summary.delivered).toBe(0);
    expect(webhookFetch).not.toHaveBeenCalled();

    const stub = getCompanyEventsStub(env, user.orgId);
    const subsInDo = await stub.listSubscriptions();
    const deactivated = subsInDo.find((s) => s.subscriptionId === subId);
    expect(deactivated?.active).toBe(false);
  });

  it("supports events/subscribe, events/poll, and events/ack JSON-RPC flow end to end", async () => {
    const user = await signUpAndCreateOrgToken({
      email: `rpc-${crypto.randomUUID()}@example.com`,
      name: "RPC Tester",
      orgName: "RPC Co",
      orgSlug: `rpc-${crypto.randomUUID().slice(0, 8)}`,
    });

    const mock = createEventsTestTenantRunner({ salesThreshold: 500 });
    setTestTenantTxOverride(mock.runner);

    const enqueuedMessages: EventQueueMessage[] = [];
    vi.spyOn(env.EVENTS_QUEUE, "sendBatch").mockImplementation(async (batch) => {
      for (const item of batch) {
        enqueuedMessages.push(item.body as EventQueueMessage);
      }
      return { metadata: { metrics: { backlogCount: enqueuedMessages.length, backlogBytes: 0 } } };
    });

    const subRpc = await mcpCall<{ subscription: { subscriptionId: string } }>(
      "events/subscribe",
      {
        deliveryMode: "poll",
        eventTypes: ["order.created", "sales.threshold_reached"],
      },
      user.accessToken,
    );
    expect(subRpc.status).toBe(200);
    expect(subRpc.payload.error).toBeUndefined();
    expect(subRpc.payload.result?.subscription.subscriptionId).toMatch(/^sub_/);

    await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_001",
          orderDate: "2026-12-23",
          items: [{ productId: "prod_spice_mix", quantity: 1 }],
        },
      },
      user.accessToken,
    );

    const batch = createMessageBatch(
      EVENTS_QUEUE_NAME,
      enqueuedMessages.map((body, idx) => ({
        id: `rpc-msg-${idx}`,
        timestamp: new Date(),
        body,
        attempts: 1,
      })),
    );
    await handleEventsQueueBatch(batch, env);

    const poll1 = await mcpCall<{
      events: Array<{ eventId: string; eventType: string }>;
    }>("events/poll", {}, user.accessToken);
    expect(poll1.payload.result?.events).toHaveLength(2);

    const ack = await mcpCall<{ ackedCount: number }>(
      "events/ack",
      {
        eventIds: poll1.payload.result!.events.map((e) => e.eventId),
      },
      user.accessToken,
    );
    expect(ack.payload.result?.ackedCount).toBe(2);

    const poll2 = await mcpCall<{ events: unknown[] }>(
      "events/poll",
      {},
      user.accessToken,
    );
    expect(poll2.payload.result?.events).toHaveLength(0);
  });
});
