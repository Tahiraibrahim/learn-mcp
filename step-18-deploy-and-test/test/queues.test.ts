import {
  SELF,
  applyD1Migrations,
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  setTestTenantTxOverride,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TenantTxRunner,
} from "../src/db.js";
import worker from "../src/index.js";
import {
  ORDER_IMPORTS_DLQ_NAME,
  ORDER_IMPORTS_QUEUE_NAME,
  type OrderImportBatchMessage,
} from "../src/imports.js";
import {
  COUNT_BULK_IMPORT_ERRORS_SQL,
  COUNT_BULK_IMPORT_PROCESSED_SQL,
  CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL,
  CREATE_ORDER_CUSTOMER_SQL,
  CREATE_ORDER_INSERT_IDEMPOTENT_SQL,
  CREATE_ORDER_INSERT_SQL,
  CREATE_ORDER_ITEM_INSERT_SQL,
  GET_BULK_IMPORT_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_MONTHLY_NON_CANCELLED_SALES_SQL,
  GET_ORDER_HEADER_SQL,
  GET_ORDER_ITEMS_SQL,
  INSERT_BULK_IMPORT_ERROR_SQL,
  INSERT_BULK_IMPORT_SQL,
  INSERT_EVENT_OUTBOX_SQL,
  LIST_BULK_IMPORT_ERRORS_SQL,
  REFUSE_BULK_IMPORT_SQL,
  UPDATE_BULK_IMPORT_PROGRESS_SQL,
  type BulkImportStatus,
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
      client_name: "Queue Test Client",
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

let rpcCounter = 7000;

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
  idempotencyKey: string | null;
}

interface StoredOrderItem {
  orgId: string;
  orderId: string;
  lineNumber: number;
  productId: string;
  quantity: number;
  unitPrice: number;
}

interface StoredBulkImport {
  orgId: string;
  importId: string;
  initiatedByUserId: string;
  status: BulkImportStatus;
  totalRows: number;
  processedRows: number;
  failedRows: number;
  refusalReason: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredBulkImportError {
  orgId: string;
  importId: string;
  rowNumber: number;
  reason: string;
  rawPreview: string;
}

/**
 * In-memory multi-tenant Postgres mock simulating forced RLS (`row.orgId === orgId`)
 * and transaction rollback on error.
 */
function createBulkImportTenantRouterMock() {
  const customers = [
    {
      customerId: "cust_001",
      name: "Lahore Fresh Mart",
      city: "Lahore",
    },
    {
      customerId: "cust_002",
      name: "Karachi Grocers",
      city: "Karachi",
    },
  ];
  const products = [
    { productId: "prod_chai_bulk", name: "Assam Black Tea 5kg", catalogPrice: 45 },
    { productId: "prod_rice_25", name: "Basmati Rice 25kg", catalogPrice: 60 },
  ];

  const committedOrders: StoredOrder[] = [];
  const committedItems: StoredOrderItem[] = [];
  const committedImports: StoredBulkImport[] = [];
  const committedImportErrors: StoredBulkImportError[] = [];

  let failNextImportWriteWithTransientError = false;

  const runner: TenantTxRunner = async <T>(
    orgId: string,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const draftOrders = committedOrders.map((o) => ({ ...o }));
    const draftItems = committedItems.map((i) => ({ ...i }));
    const draftImports = committedImports.map((imp) => ({ ...imp }));
    const draftImportErrors = committedImportErrors.map((err) => ({ ...err }));

    const tx: SqlExecutor = {
      async query<TRow extends SqlRow = SqlRow>(
        sql: string,
        params: readonly SqlParam[] = [],
      ): Promise<TRow[]> {
        if (sql === INSERT_BULK_IMPORT_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) {
            throw new Error("row-level security policy violation for bulk_imports");
          }
          const now = new Date().toISOString();
          draftImports.push({
            orgId: targetOrg,
            importId: String(params[1]),
            initiatedByUserId: String(params[2]),
            status: "queued",
            totalRows: Number(params[3]),
            processedRows: 0,
            failedRows: 0,
            refusalReason: null,
            createdAt: now,
            updatedAt: now,
          });
          return [];
        }

        if (sql === GET_BULK_IMPORT_SQL) {
          const targetOrg = String(params[0]);
          const importId = String(params[1]);
          const match = draftImports.find(
            (imp) => imp.orgId === orgId && imp.orgId === targetOrg && imp.importId === importId,
          );
          if (!match) return [];
          return [
            {
              import_id: match.importId,
              initiated_by_user_id: match.initiatedByUserId,
              status: match.status,
              total_rows: match.totalRows,
              processed_rows: match.processedRows,
              failed_rows: match.failedRows,
              refusal_reason: match.refusalReason,
              created_at: match.createdAt,
              updated_at: match.updatedAt,
            } as unknown as TRow,
          ];
        }

        if (sql === LIST_BULK_IMPORT_ERRORS_SQL) {
          const targetOrg = String(params[0]);
          const importId = String(params[1]);
          const limit = Number(params[2] ?? 11);
          return draftImportErrors
            .filter(
              (err) =>
                err.orgId === orgId &&
                err.orgId === targetOrg &&
                err.importId === importId,
            )
            .sort((a, b) => a.rowNumber - b.rowNumber)
            .slice(0, limit)
            .map((err) => ({
              row_number: err.rowNumber,
              reason: err.reason,
              raw_preview: err.rawPreview,
            })) as unknown as TRow[];
        }

        if (sql === INSERT_BULK_IMPORT_ERROR_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) {
            throw new Error(
              "row-level security policy violation for bulk_import_errors",
            );
          }
          const importId = String(params[1]);
          const rowNumber = Number(params[2]);
          const exists = draftImportErrors.some(
            (err) =>
              err.orgId === targetOrg &&
              err.importId === importId &&
              err.rowNumber === rowNumber,
          );
          if (!exists) {
            draftImportErrors.push({
              orgId: targetOrg,
              importId,
              rowNumber,
              reason: String(params[3]),
              rawPreview: String(params[4] ?? ""),
            });
          }
          return [];
        }

        if (sql === COUNT_BULK_IMPORT_PROCESSED_SQL) {
          const targetOrg = String(params[0]);
          const prefix = String(params[1]);
          const count = draftOrders.filter(
            (o) =>
              o.orgId === orgId &&
              o.orgId === targetOrg &&
              o.idempotencyKey !== null &&
              o.idempotencyKey.startsWith(prefix),
          ).length;
          return [{ processed_count: count } as unknown as TRow];
        }

        if (sql === COUNT_BULK_IMPORT_ERRORS_SQL) {
          const targetOrg = String(params[0]);
          const importId = String(params[1]);
          const count = draftImportErrors.filter(
            (err) =>
              err.orgId === orgId &&
              err.orgId === targetOrg &&
              err.importId === importId,
          ).length;
          return [{ failed_count: count } as unknown as TRow];
        }

        if (sql === UPDATE_BULK_IMPORT_PROGRESS_SQL) {
          if (failNextImportWriteWithTransientError) {
            failNextImportWriteWithTransientError = false;
            throw new Error("Simulated transient Neon connection reset");
          }
          const targetOrg = String(params[0]);
          const importId = String(params[1]);
          const match = draftImports.find(
            (imp) =>
              imp.orgId === orgId &&
              imp.orgId === targetOrg &&
              imp.importId === importId &&
              imp.status !== "refused",
          );
          if (!match) return [];
          match.processedRows = Number(params[2]);
          match.failedRows = Number(params[3]);
          match.status = String(params[4]) as BulkImportStatus;
          match.updatedAt = new Date().toISOString();
          return [
            {
              import_id: match.importId,
              initiated_by_user_id: match.initiatedByUserId,
              status: match.status,
              total_rows: match.totalRows,
              processed_rows: match.processedRows,
              failed_rows: match.failedRows,
              refusal_reason: match.refusalReason,
              created_at: match.createdAt,
              updated_at: match.updatedAt,
            } as unknown as TRow,
          ];
        }

        if (sql === REFUSE_BULK_IMPORT_SQL) {
          const targetOrg = String(params[0]);
          const importId = String(params[1]);
          const reason = String(params[2]);
          const match = draftImports.find(
            (imp) =>
              imp.orgId === orgId &&
              imp.orgId === targetOrg &&
              imp.importId === importId,
          );
          if (!match) return [];
          match.status = "refused";
          match.refusalReason = match.refusalReason ?? reason;
          match.updatedAt = new Date().toISOString();
          return [
            {
              import_id: match.importId,
              initiated_by_user_id: match.initiatedByUserId,
              status: match.status,
              total_rows: match.totalRows,
              processed_rows: match.processedRows,
              failed_rows: match.failedRows,
              refusal_reason: match.refusalReason,
              created_at: match.createdAt,
              updated_at: match.updatedAt,
            } as unknown as TRow,
          ];
        }

        if (sql === CREATE_ORDER_BY_IDEMPOTENCY_KEY_SQL) {
          const targetOrg = String(params[0]);
          const key = String(params[1]);
          const found = draftOrders.find(
            (o) =>
              o.orgId === orgId &&
              o.orgId === targetOrg &&
              o.idempotencyKey === key,
          );
          return found ? ([{ order_id: found.orderId }] as unknown as TRow[]) : [];
        }

        if (sql === CREATE_ORDER_CUSTOMER_SQL) {
          const custId = String(params[1]);
          const cust = customers.find((c) => c.customerId === custId);
          return cust
            ? ([{ customer_id: cust.customerId, name: cust.name }] as unknown as TRow[])
            : [];
        }

        if (sql.includes("FROM public.products") && sql.includes("product_id IN")) {
          const requestedIds = params.slice(1).map(String);
          return products
            .filter((p) => requestedIds.includes(p.productId))
            .map((p) => ({
              product_id: p.productId,
              name: p.name,
              catalog_price: p.catalogPrice,
            })) as unknown as TRow[];
        }

        if (sql === CREATE_ORDER_INSERT_IDEMPOTENT_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) {
            throw new Error("row-level security policy violation for orders");
          }
          const orderId = String(params[1]);
          const idempotencyKey = String(params[5]);
          const conflict = draftOrders.some(
            (o) => o.orgId === targetOrg && o.idempotencyKey === idempotencyKey,
          );
          if (conflict) {
            return [];
          }
          draftOrders.push({
            orgId: targetOrg,
            orderId,
            customerId: String(params[2]),
            orderDate: String(params[3]),
            status: String(params[4]),
            idempotencyKey,
          });
          return [{ order_id: orderId } as unknown as TRow];
        }

        if (sql === CREATE_ORDER_INSERT_SQL) {
          const targetOrg = String(params[0]);
          draftOrders.push({
            orgId: targetOrg,
            orderId: String(params[1]),
            customerId: String(params[2]),
            orderDate: String(params[3]),
            status: String(params[4]),
            idempotencyKey: null,
          });
          return [];
        }

        if (sql === CREATE_ORDER_ITEM_INSERT_SQL) {
          draftItems.push({
            orgId: String(params[0]),
            orderId: String(params[1]),
            lineNumber: Number(params[2]),
            productId: String(params[3]),
            quantity: Number(params[4]),
            unitPrice: Number(params[5]),
          });
          return [];
        }

        if (sql === GET_ORDER_HEADER_SQL) {
          const targetOrg = String(params[0]);
          const orderId = String(params[1]);
          const match = draftOrders.find(
            (o) => o.orgId === orgId && o.orgId === targetOrg && o.orderId === orderId,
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
          const targetOrg = String(params[0]);
          const orderId = String(params[1]);
          return draftItems
            .filter(
              (i) => i.orgId === orgId && i.orgId === targetOrg && i.orderId === orderId,
            )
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

        if (sql === GET_COMPANY_SETTINGS_SQL) {
          return [
            {
              currency: "USD",
              fiscal_year_start_month: 1,
              sales_threshold: 100000,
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
              event_id: String(params[1] ?? "evt_queue"),
              event_type: String(params[2] ?? "order.created"),
              payload: String(params[3] ?? "{}"),
              actor_user_id: String(params[4] ?? "system"),
              request_id: String(params[5] ?? "req_queue"),
              status: "pending",
              attempts: 0,
              last_error: null,
              dedup_key: params[6] ? String(params[6]) : null,
              created_at: "2026-12-29T00:00:00.000Z",
              published_at: null,
            } as unknown as TRow,
          ];
        }

        throw new Error(`Unhandled SQL in queues test mock: ${sql}`);
      },
    };

    const result = await fn(tx);
    committedOrders.splice(0, committedOrders.length, ...draftOrders);
    committedItems.splice(0, committedItems.length, ...draftItems);
    committedImports.splice(0, committedImports.length, ...draftImports);
    committedImportErrors.splice(
      0,
      committedImportErrors.length,
      ...draftImportErrors,
    );
    return result;
  };

  return {
    runner,
    committedOrders,
    committedItems,
    committedImports,
    committedImportErrors,
    triggerTransientFailureOnNextProgressUpdate() {
      failNextImportWriteWithTransientError = true;
    },
  };
}

function captureQueuedBatches() {
  const sentMessages: OrderImportBatchMessage[] = [];
  const spy = vi
    .spyOn(env.ORDER_IMPORTS_QUEUE, "sendBatch")
    .mockImplementation(async (batch) => {
      for (const item of batch) {
        sentMessages.push(item.body as OrderImportBatchMessage);
      }
      return { metadata: { metrics: { backlogCount: sentMessages.length, backlogBytes: 0 } } };
    });
  return { sentMessages, spy };
}

async function deliverToWorkerQueue(
  queueName: string,
  bodies: unknown[],
  attempts = 1,
) {
  const batch = createMessageBatch(
    queueName,
    bodies.map((body, idx) => ({
      id: `msg_${queueName}_${idx}_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date(),
      attempts,
      body,
    })),
  );
  const ctx = createExecutionContext();
  await worker.queue!(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

describe("Step 12: Background bulk order imports with Cloudflare Queues", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  afterEach(() => {
    setTestTenantTxOverride(null);
    vi.restoreAllMocks();
  });

  it("queues CSV batches of 50, processes valid + invalid rows, and reports status via get_import_status", async () => {
    const mock = createBulkImportTenantRouterMock();
    setTestTenantTxOverride(mock.runner);
    const { sentMessages } = captureQueuedBatches();

    const session = await authenticateUserViaOAuth({
      name: "Batch Importer",
      email: `batch-importer-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const csvLines = ["customer_id,product_id,quantity,order_date,status"];
    for (let i = 1; i <= 52; i += 1) {
      csvLines.push(`cust_001,prod_chai_bulk,${(i % 5) + 1},2026-03-10,processing`);
    }
    // Row 53: bad customer + prompt injection text treated strictly as data
    csvLines.push(
      'cust_missing,prod_chai_bulk,2,2026-03-10,processing',
    );
    // Row 54: bad quantity
    csvLines.push("cust_002,prod_rice_25,not-a-number,2026-03-11,completed");
    // Row 55: bad date
    csvLines.push("cust_002,prod_rice_25,3,2026-02-30,shipped");

    const importCall = await mcpCall<
      ToolCallResult<{
        importId: string;
        status: string;
        totalRows: number;
        batchCount: number;
        batchSize: number;
      }>
    >(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: csvLines.join("\n") },
      },
      session.accessToken,
    );

    expect(importCall.response.status).toBe(200);
    expect(importCall.payload.result?.isError).not.toBe(true);
    const queued = importCall.payload.result!.structuredContent!;
    expect(queued.status).toBe("queued");
    expect(queued.totalRows).toBe(55);
    expect(queued.batchCount).toBe(2);
    expect(queued.batchSize).toBe(50);

    // Verify 2 batches (50 + 5) wrapped in the signed-in user's TenantEnvelope.
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0]!.rows).toHaveLength(50);
    expect(sentMessages[1]!.rows).toHaveLength(5);
    expect(sentMessages[0]!.envelope.orgId).toBe(session.orgId);
    expect(sentMessages[0]!.envelope.userId).toBe(session.userId);
    expect(sentMessages[0]!.envelope.requestId).toBeTruthy();

    // Deliver both batches through the Worker's queue() handler.
    const qResult = await deliverToWorkerQueue(
      ORDER_IMPORTS_QUEUE_NAME,
      sentMessages,
    );
    expect(qResult.explicitAcks).toHaveLength(2);
    expect(qResult.retryMessages).toHaveLength(0);

    expect(mock.committedOrders).toHaveLength(52);

    const statusCall = await mcpCall<
      ToolCallResult<{
        importId: string;
        status: string;
        totalRows: number;
        processedRows: number;
        failedRows: number;
        pendingRows: number;
        isFinished: boolean;
        errors: Array<{ rowNumber: number; reason: string; rawPreview: string }>;
      }>
    >(
      "tools/call",
      {
        name: "get_import_status",
        arguments: { importId: queued.importId },
      },
      session.accessToken,
    );

    expect(statusCall.payload.result?.isError).not.toBe(true);
    const status = statusCall.payload.result!.structuredContent!;
    expect(status.status).toBe("completed");
    expect(status.isFinished).toBe(true);
    expect(status.totalRows).toBe(55);
    expect(status.processedRows).toBe(52);
    expect(status.failedRows).toBe(3);
    expect(status.pendingRows).toBe(0);
    expect(status.errors.map((e) => e.rowNumber)).toEqual([53, 54, 55]);
    expect(status.errors[0]!.reason).toContain("was not found");
    expect(status.errors[1]!.reason).toContain("Invalid quantity");
    expect(status.errors[2]!.reason).toContain("not a valid calendar date");
  });

  it("is idempotent across duplicate at-least-once batch deliveries", async () => {
    const mock = createBulkImportTenantRouterMock();
    setTestTenantTxOverride(mock.runner);
    const { sentMessages } = captureQueuedBatches();

    const session = await authenticateUserViaOAuth({
      name: "Idempotent Importer",
      email: `idem-importer-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const csv = [
      "customer_id,product_id,quantity,order_date,status",
      "cust_001,prod_chai_bulk,2,2026-03-10,processing",
      "cust_002,prod_rice_25,4,2026-03-11,completed",
      "cust_missing,prod_chai_bulk,1,2026-03-12,processing",
    ].join("\n");

    const importCall = await mcpCall<ToolCallResult<{ importId: string }>>(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv } },
      session.accessToken,
    );
    const importId = importCall.payload.result!.structuredContent!.importId;
    expect(sentMessages).toHaveLength(1);

    // First delivery
    const firstDelivery = await deliverToWorkerQueue(
      ORDER_IMPORTS_QUEUE_NAME,
      sentMessages,
      1,
    );
    expect(firstDelivery.explicitAcks).toHaveLength(1);
    expect(mock.committedOrders).toHaveLength(2);
    expect(mock.committedImportErrors).toHaveLength(1);

    // Duplicate delivery of the exact same message batch
    const secondDelivery = await deliverToWorkerQueue(
      ORDER_IMPORTS_QUEUE_NAME,
      sentMessages,
      2,
    );
    expect(secondDelivery.explicitAcks).toHaveLength(1);
    expect(mock.committedOrders).toHaveLength(2);
    expect(mock.committedImportErrors).toHaveLength(1);

    const statusCall = await mcpCall<
      ToolCallResult<{
        processedRows: number;
        failedRows: number;
        status: string;
      }>
    >(
      "tools/call",
      { name: "get_import_status", arguments: { importId } },
      session.accessToken,
    );
    expect(statusCall.payload.result!.structuredContent!.processedRows).toBe(2);
    expect(statusCall.payload.result!.structuredContent!.failedRows).toBe(1);
    expect(statusCall.payload.result!.structuredContent!.status).toBe("completed");
  });

  it("enforces cross-tenant isolation on get_import_status and refuses forged cross-company envelopes", async () => {
    const mock = createBulkImportTenantRouterMock();
    setTestTenantTxOverride(mock.runner);
    const { sentMessages } = captureQueuedBatches();

    const userA = await authenticateUserViaOAuth({
      name: "Company A Rep",
      email: `comp-a-imp-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const userB = await authenticateUserViaOAuth({
      name: "Company B Rep",
      email: `comp-b-imp-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const csv = [
      "customer_id,product_id,quantity",
      "cust_001,prod_chai_bulk,3",
    ].join("\n");

    const importA = await mcpCall<ToolCallResult<{ importId: string }>>(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv } },
      userA.accessToken,
    );
    const importIdA = importA.payload.result!.structuredContent!.importId;

    // Company B cannot inspect Company A's import status.
    const crossRead = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "get_import_status", arguments: { importId: importIdA } },
      userB.accessToken,
    );
    expect(crossRead.payload.result?.isError).toBe(true);
    expect(crossRead.payload.result?.content[0]?.text).toContain("was not found");

    // Reject CSV with a forbidden company/org_id column at input time.
    const badHeaderCall = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: {
          csv: `company,customer_id,product_id,quantity\n${userA.orgId},cust_001,prod_chai_bulk,1`,
        },
      },
      userB.accessToken,
    );
    expect(badHeaderCall.payload.result?.isError).toBe(true);
    expect(badHeaderCall.payload.result?.content[0]?.text).toContain(
      "signed-in company",
    );

    // Forged queue message attempting to use userB's membership inside userA's importId
    // or userB's orgId with userA's importId writes zero orders into either company.
    const forgedMessage: OrderImportBatchMessage = {
      ...sentMessages[0]!,
      envelope: {
        orgId: userB.orgId,
        userId: userB.userId,
        requestId: crypto.randomUUID(),
      },
    };
    const forgedRes = await deliverToWorkerQueue(ORDER_IMPORTS_QUEUE_NAME, [
      forgedMessage,
    ]);
    expect(forgedRes.explicitAcks).toHaveLength(1);
    expect(mock.committedOrders).toHaveLength(0);
  });

  it("refuses remaining queued batches when the initiating user is removed or demoted mid-import (authority at run time)", async () => {
    const mock = createBulkImportTenantRouterMock();
    setTestTenantTxOverride(mock.runner);
    const { sentMessages } = captureQueuedBatches();

    const admin = await authenticateUserViaOAuth({
      name: "Admin Owner",
      email: `admin-rt-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const rep = await authenticateUserViaOAuth({
      name: "Rep To Remove",
      email: `rep-rt-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Add rep as a member of admin's company and authenticate rep into admin's org.
    const nowIso = new Date().toISOString();
    const repMembershipId = `mem_rt_${crypto.randomUUID().slice(0, 8)}`;
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(repMembershipId, admin.orgId, rep.userId, nowIso)
      .run();

    const repInAdminOrg = await authenticateUserViaOAuth({
      name: "Rep To Remove",
      email: rep.email,
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: admin.orgId,
    });
    expect(repInAdminOrg.orgId).toBe(admin.orgId);

    // Queue 60 rows -> 2 batches (50 + 10).
    const csvLines = ["customer_id,product_id,quantity"];
    for (let i = 1; i <= 60; i += 1) {
      csvLines.push("cust_001,prod_chai_bulk,1");
    }

    const importCall = await mcpCall<ToolCallResult<{ importId: string }>>(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: csvLines.join("\n") },
      },
      repInAdminOrg.accessToken,
    );
    const importId = importCall.payload.result!.structuredContent!.importId;
    expect(sentMessages).toHaveLength(2);

    // Process batch 1 while rep is still an active member.
    const batch1Res = await deliverToWorkerQueue(ORDER_IMPORTS_QUEUE_NAME, [
      sentMessages[0]!,
    ]);
    expect(batch1Res.explicitAcks).toHaveLength(1);
    expect(mock.committedOrders).toHaveLength(50);

    // Remove the rep from admin's company mid-import!
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "id" = ?`)
      .bind(repMembershipId)
      .run();

    // Deliver batch 2: consumer re-checks D1 membership, refuses remaining work, writes 0 new orders.
    const batch2Res = await deliverToWorkerQueue(ORDER_IMPORTS_QUEUE_NAME, [
      sentMessages[1]!,
    ]);
    expect(batch2Res.explicitAcks).toHaveLength(1);
    expect(mock.committedOrders).toHaveLength(50);

    // Admin inspects the import status and sees `refused` with a clear reason.
    const statusCall = await mcpCall<
      ToolCallResult<{
        status: string;
        isFinished: boolean;
        processedRows: number;
        pendingRows: number;
        refusalReason: string | null;
      }>
    >(
      "tools/call",
      { name: "get_import_status", arguments: { importId } },
      admin.accessToken,
    );
    const status = statusCall.payload.result!.structuredContent!;
    expect(status.status).toBe("refused");
    expect(status.isFinished).toBe(true);
    expect(status.processedRows).toBe(50);
    expect(status.pendingRows).toBe(0);
    expect(status.refusalReason).toContain("no longer an active member");

    // Also test demotion to a non-order-creating role ("viewer") on a second import.
    const repMembership2Id = `mem_rt2_${crypto.randomUUID().slice(0, 8)}`;
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(repMembership2Id, admin.orgId, rep.userId, nowIso)
      .run();

    const import2Call = await mcpCall<ToolCallResult<{ importId: string }>>(
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: {
          csv: "customer_id,product_id,quantity\ncust_001,prod_chai_bulk,2",
        },
      },
      repInAdminOrg.accessToken,
    );
    const import2Id = import2Call.payload.result!.structuredContent!.importId;
    const demotedMsg = sentMessages[2]!;

    // Demote rep to "viewer" before consumer runs.
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'viewer' WHERE "id" = ?`)
      .bind(repMembership2Id)
      .run();

    const demotedRes = await deliverToWorkerQueue(ORDER_IMPORTS_QUEUE_NAME, [
      demotedMsg,
    ]);
    expect(demotedRes.explicitAcks).toHaveLength(1);
    expect(mock.committedOrders).toHaveLength(50);

    const status2Call = await mcpCall<
      ToolCallResult<{ status: string; refusalReason: string | null }>
    >(
      "tools/call",
      { name: "get_import_status", arguments: { importId: import2Id } },
      admin.accessToken,
    );
    expect(status2Call.payload.result!.structuredContent!.status).toBe("refused");
    expect(status2Call.payload.result!.structuredContent!.refusalReason).toContain(
      "order-creation role",
    );
  });

  it("retries transient errors and marks exhausted batches failed in the DLQ consumer so imports finish", async () => {
    const mock = createBulkImportTenantRouterMock();
    setTestTenantTxOverride(mock.runner);
    const { sentMessages } = captureQueuedBatches();

    const session = await authenticateUserViaOAuth({
      name: "DLQ Test Rep",
      email: `dlq-rep-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const csv = [
      "customer_id,product_id,quantity",
      "cust_001,prod_chai_bulk,2",
      "cust_002,prod_rice_25,3",
    ].join("\n");

    const importCall = await mcpCall<ToolCallResult<{ importId: string }>>(
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv } },
      session.accessToken,
    );
    const importId = importCall.payload.result!.structuredContent!.importId;
    expect(sentMessages).toHaveLength(1);

    // Simulate transient error during main queue delivery -> msg.retry() and rollback.
    mock.triggerTransientFailureOnNextProgressUpdate();
    const retryRes = await deliverToWorkerQueue(
      ORDER_IMPORTS_QUEUE_NAME,
      sentMessages,
      1,
    );
    expect(retryRes.retryMessages).toHaveLength(1);
    expect(retryRes.explicitAcks).toHaveLength(0);
    expect(mock.committedOrders).toHaveLength(0);

    // Suppose retries exhausted and Cloudflare sends the message to the DLQ.
    const dlqRes = await deliverToWorkerQueue(
      ORDER_IMPORTS_DLQ_NAME,
      sentMessages,
      3,
    );
    expect(dlqRes.explicitAcks).toHaveLength(1);

    const statusCall = await mcpCall<
      ToolCallResult<{
        status: string;
        isFinished: boolean;
        processedRows: number;
        failedRows: number;
        pendingRows: number;
        errors: Array<{ rowNumber: number; reason: string }>;
      }>
    >(
      "tools/call",
      { name: "get_import_status", arguments: { importId } },
      session.accessToken,
    );
    const status = statusCall.payload.result!.structuredContent!;
    expect(status.status).toBe("completed");
    expect(status.isFinished).toBe(true);
    expect(status.processedRows).toBe(0);
    expect(status.failedRows).toBe(2);
    expect(status.pendingRows).toBe(0);
    expect(status.errors.map((e) => e.rowNumber)).toEqual([1, 2]);
    expect(status.errors[0]!.reason).toContain("dead-letter queue");
  });
});
