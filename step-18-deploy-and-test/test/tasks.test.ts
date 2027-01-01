import {
  SELF,
  applyD1Migrations,
  env,
  introspectWorkflow,
  type WorkflowIntrospector,
} from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createTenantRouter,
  setTestTenantTxOverride,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TenantTxRunner,
} from "../src/db.js";
import {
  CANCEL_SALES_REPORT_SQL,
  COMPLETE_SALES_REPORT_TASK_SQL,
  CONFIRM_SALES_REPORT_RANGE_SQL,
  FAIL_SALES_REPORT_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_SALES_REPORT_SQL,
  INSERT_SALES_REPORT_SQL,
  INSERT_SALES_REPORT_TASK_SQL,
  LIST_REPORT_ORDER_HEADERS_PAGE_SQL,
  LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL,
  PUBLISH_SALES_REPORT_SQL,
  RECORD_SALES_REPORT_APPROVAL_SQL,
  REFUSE_SALES_REPORT_SQL,
  REQUEST_SALES_REPORT_CONFIRMATION_SQL,
  UPDATE_SALES_REPORT_PROGRESS_SQL,
  UPDATE_SALES_REPORT_STEP_SQL,
  UPSERT_SALES_REPORT_DRAFT_SQL,
  type SalesReportStatus,
} from "../src/sales.js";
import {
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  type McpTaskSnapshot,
  type SalesReportSummary,
} from "../src/reports.js";
import {
  MCP_TASKS_EXTENSION_ID,
  updateSalesReportTask,
} from "../src/tasks.js";
import type { TenantContext } from "../src/tenant.js";

const ORIGIN = "https://learn-mcp-step-18.example.workers.dev";
const MCP_RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "stockroom-tasks-test",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {
    elicitation: { form: {} },
  },
};

interface JsonRpcResponse<TResult = Record<string, unknown>> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: TResult;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallResult<TStructured = Record<string, unknown>> {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: TStructured;
  task?: McpTaskSnapshot;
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
      client_name: "Tasks Test Client",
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

let rpcCounter = 12_000;

async function modernMcpCall<TResult = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown>,
  accessToken: string,
): Promise<{ response: Response; payload: JsonRpcResponse<TResult> }> {
  const mcpName =
    method === "tools/call" && typeof params.name === "string"
      ? params.name
      : method === "resources/read" && typeof params.uri === "string"
        ? params.uri
        : (method === "tasks/get" ||
              method === "tasks/update" ||
              method === "tasks/cancel") &&
            typeof params.taskId === "string"
          ? params.taskId
          : undefined;

  const response = await SELF.fetch(MCP_RESOURCE, {
    method: "POST",
    headers: {
      Host: new URL(ORIGIN).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(mcpName ? { "Mcp-Name": mcpName } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcCounter++,
      method,
      params: { ...params, _meta: MODERN_META },
    }),
  });

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"));
    if (!dataLine) {
      throw new Error(`Expected SSE data line, got: ${text}`);
    }
    return {
      response,
      payload: JSON.parse(dataLine.slice(5).trim()) as JsonRpcResponse<TResult>,
    };
  }
  return {
    response,
    payload: JSON.parse(text) as JsonRpcResponse<TResult>,
  };
}

interface StoredTaskReportRecord {
  org_id: string;
  report_id: string;
  initiated_by_user_id: string;
  approved_by_user_id: string | null;
  status: SalesReportStatus;
  current_step: string;
  period_start: string;
  period_end: string;
  summary: SalesReportSummary | null;
  error_message: string | null;
  task_progress_message: string | null;
  confirmation_required: boolean;
  confirmation_reason: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  approved_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MockOrderSeed {
  org_id: string;
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  items: Array<{
    product_id: string;
    sku: string;
    product_name: string;
    quantity: number;
    unit_price: number;
  }>;
}

function createTasksTenantRouterMock(seedOrders: MockOrderSeed[] = []) {
  const reports = new Map<string, StoredTaskReportRecord>();
  const orders = [...seedOrders];

  const reportKey = (orgId: string, reportId: string) => `${orgId}::${reportId}`;
  const cloneReport = (row: StoredTaskReportRecord): StoredTaskReportRecord => ({
    ...row,
    summary: row.summary ? structuredClone(row.summary) : null,
  });

  const runner: TenantTxRunner = async <T>(
    orgId: string,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const stagedReports = new Map<string, StoredTaskReportRecord>();
    for (const [key, value] of reports.entries()) {
      stagedReports.set(key, cloneReport(value));
    }

    const tx: SqlExecutor = {
      async query<TRow extends SqlRow = SqlRow>(
        sql: string,
        params: readonly SqlParam[] = [],
      ): Promise<TRow[]> {
        if (sql === GET_COMPANY_SETTINGS_SQL) {
          return [
            {
              currency: "USD",
              fiscal_year_start_month: 1,
              sales_threshold: 5000,
              updated_at: new Date().toISOString(),
            } as unknown as TRow,
          ];
        }

        if (sql === INSERT_SALES_REPORT_SQL) {
          const [rowOrgId, reportId, userId, periodStart, periodEnd] = params as [
            string,
            string,
            string,
            string,
            string,
          ];
          expect(rowOrgId).toBe(orgId);
          const key = reportKey(rowOrgId, reportId);
          if (!stagedReports.has(key)) {
            const now = new Date().toISOString();
            stagedReports.set(key, {
              org_id: rowOrgId,
              report_id: reportId,
              initiated_by_user_id: userId,
              approved_by_user_id: null,
              status: "queued",
              current_step: "queued",
              period_start: periodStart,
              period_end: periodEnd,
              summary: null,
              error_message: null,
              task_progress_message: null,
              confirmation_required: false,
              confirmation_reason: null,
              confirmed_by: null,
              confirmed_at: null,
              cancelled_by: null,
              cancelled_at: null,
              approved_at: null,
              published_at: null,
              created_at: now,
              updated_at: now,
            });
          }
          return [];
        }

        if (sql === INSERT_SALES_REPORT_TASK_SQL) {
          const [
            rowOrgId,
            reportId,
            userId,
            periodStart,
            periodEnd,
            confirmationRequired,
            progressMessage,
            confirmationReason,
          ] = params as [
            string,
            string,
            string,
            string,
            string,
            boolean,
            string,
            string | null,
          ];
          expect(rowOrgId).toBe(orgId);
          const key = reportKey(rowOrgId, reportId);
          if (!stagedReports.has(key)) {
            const now = new Date().toISOString();
            stagedReports.set(key, {
              org_id: rowOrgId,
              report_id: reportId,
              initiated_by_user_id: userId,
              approved_by_user_id: null,
              status: confirmationRequired ? "input_required" : "queued",
              current_step: confirmationRequired
                ? "wait-for-range-confirmation"
                : "queued",
              period_start: periodStart,
              period_end: periodEnd,
              summary: null,
              error_message: null,
              task_progress_message: progressMessage,
              confirmation_required: confirmationRequired,
              confirmation_reason: confirmationReason,
              confirmed_by: null,
              confirmed_at: null,
              cancelled_by: null,
              cancelled_at: null,
              approved_at: null,
              published_at: null,
              created_at: now,
              updated_at: now,
            });
          }
          return [];
        }

        if (sql === GET_SALES_REPORT_SQL) {
          const [rowOrgId, reportId] = params as [string, string];
          expect(rowOrgId).toBe(orgId);
          const found = stagedReports.get(reportKey(rowOrgId, reportId));
          return found ? [cloneReport(found) as unknown as TRow] : [];
        }

        if (sql === LIST_REPORT_ORDER_HEADERS_PAGE_SQL) {
          const [
            rowOrgId,
            periodStart,
            periodEnd,
            cursorDate,
            cursorOrderId,
            limit,
          ] = params as [string, string, string, string | null, string, number];
          expect(rowOrgId).toBe(orgId);
          const filtered = orders
            .filter(
              (o) =>
                o.org_id === rowOrgId &&
                o.status !== "cancelled" &&
                o.order_date >= periodStart &&
                o.order_date <= periodEnd &&
                (!cursorDate ||
                  o.order_date > cursorDate ||
                  (o.order_date === cursorDate && o.order_id > cursorOrderId)),
            )
            .sort(
              (a, b) =>
                a.order_date.localeCompare(b.order_date) ||
                a.order_id.localeCompare(b.order_id),
            )
            .slice(0, limit);
          return filtered.map((o) => ({
            order_id: o.order_id,
            order_date: o.order_date,
            customer_id: o.customer_id,
            customer_name: o.customer_name,
          })) as unknown as TRow[];
        }

        if (sql === LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL) {
          const [rowOrgId, orderIdsJson] = params as [string, string];
          expect(rowOrgId).toBe(orgId);
          const idSet = new Set(JSON.parse(orderIdsJson) as string[]);
          const result: TRow[] = [];
          for (const order of orders) {
            if (order.org_id !== rowOrgId || !idSet.has(order.order_id)) {
              continue;
            }
            for (const item of order.items) {
              result.push({
                order_id: order.order_id,
                product_id: item.product_id,
                sku: item.sku,
                product_name: item.product_name,
                quantity: item.quantity,
                unit_price: item.unit_price,
              } as unknown as TRow);
            }
          }
          return result;
        }

        if (sql === UPDATE_SALES_REPORT_STEP_SQL) {
          const [rowOrgId, reportId, status, currentStep, errorMessage] =
            params as [string, string, SalesReportStatus, string, string | null];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            row.status === "published" ||
            row.status === "refused" ||
            row.status === "cancelled"
          ) {
            return [];
          }
          row.status = status;
          row.current_step = currentStep;
          row.error_message = errorMessage;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === UPDATE_SALES_REPORT_PROGRESS_SQL) {
          const [rowOrgId, reportId, status, currentStep, progressMessage] =
            params as [string, string, SalesReportStatus, string, string];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            row.status === "published" ||
            row.status === "refused" ||
            row.status === "cancelled"
          ) {
            return [];
          }
          row.status = status;
          row.current_step = currentStep;
          row.task_progress_message = progressMessage;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === REQUEST_SALES_REPORT_CONFIRMATION_SQL) {
          const [rowOrgId, reportId, reason, progressMessage] = params as [
            string,
            string,
            string,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            row.status === "published" ||
            row.status === "refused" ||
            row.status === "cancelled"
          ) {
            return [];
          }
          row.status = "input_required";
          row.current_step = "wait-for-range-confirmation";
          row.confirmation_required = true;
          row.confirmation_reason = reason;
          row.task_progress_message = progressMessage;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === CONFIRM_SALES_REPORT_RANGE_SQL) {
          const [rowOrgId, reportId, confirmedBy, progressMessage] = params as [
            string,
            string,
            string,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            (row.status !== "input_required" &&
              row.status !== "queued" &&
              row.status !== "running")
          ) {
            return [];
          }
          row.status = "running";
          row.current_step = "load-orders-summary";
          row.confirmed_by = confirmedBy;
          row.confirmed_at = row.confirmed_at ?? new Date().toISOString();
          row.task_progress_message = progressMessage;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === COMPLETE_SALES_REPORT_TASK_SQL) {
          const [rowOrgId, reportId, summaryJson, progressMessage] = params as [
            string,
            string,
            string,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status === "refused" || row.status === "cancelled") {
            return [];
          }
          const now = new Date().toISOString();
          row.status = "published";
          row.current_step = "completed";
          row.summary = JSON.parse(summaryJson) as SalesReportSummary;
          row.task_progress_message = progressMessage;
          row.published_at = row.published_at ?? now;
          row.error_message = null;
          row.updated_at = now;
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === CANCEL_SALES_REPORT_SQL) {
          const [rowOrgId, reportId, cancelledBy, reason] = params as [
            string,
            string,
            string | null,
            string | null,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            row.status === "published" ||
            row.status === "refused" ||
            row.status === "cancelled"
          ) {
            return [];
          }
          const now = new Date().toISOString();
          row.status = "cancelled";
          row.current_step = "cancelled";
          row.cancelled_by = row.cancelled_by ?? cancelledBy;
          row.cancelled_at = row.cancelled_at ?? now;
          row.error_message = reason ?? row.error_message;
          row.task_progress_message = reason ?? "Task cancelled.";
          row.updated_at = now;
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === UPSERT_SALES_REPORT_DRAFT_SQL) {
          const [
            rowOrgId,
            reportId,
            userId,
            periodStart,
            periodEnd,
            summaryJson,
          ] = params as [string, string, string, string, string, string];
          const key = reportKey(rowOrgId, reportId);
          const existing = stagedReports.get(key);
          const parsedSummary = JSON.parse(summaryJson) as SalesReportSummary;
          const now = new Date().toISOString();
          if (!existing) {
            const created: StoredTaskReportRecord = {
              org_id: rowOrgId,
              report_id: reportId,
              initiated_by_user_id: userId,
              approved_by_user_id: null,
              status: "awaiting_approval",
              current_step: "wait-for-approval",
              period_start: periodStart,
              period_end: periodEnd,
              summary: parsedSummary,
              error_message: null,
              task_progress_message: null,
              confirmation_required: false,
              confirmation_reason: null,
              confirmed_by: null,
              confirmed_at: null,
              cancelled_by: null,
              cancelled_at: null,
              approved_at: null,
              published_at: null,
              created_at: now,
              updated_at: now,
            };
            stagedReports.set(key, created);
            return [cloneReport(created) as unknown as TRow];
          }
          if (
            existing.status !== "published" &&
            existing.status !== "refused" &&
            existing.status !== "cancelled"
          ) {
            existing.status = "awaiting_approval";
            existing.current_step = "wait-for-approval";
            existing.summary = parsedSummary;
            existing.error_message = null;
          }
          existing.updated_at = now;
          return [cloneReport(existing) as unknown as TRow];
        }

        if (sql === RECORD_SALES_REPORT_APPROVAL_SQL) {
          const [rowOrgId, reportId, approverUserId] = params as [
            string,
            string,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status !== "awaiting_approval") {
            return [];
          }
          row.approved_by_user_id = approverUserId;
          row.approved_at = row.approved_at ?? new Date().toISOString();
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === PUBLISH_SALES_REPORT_SQL) {
          const [rowOrgId, reportId, approverUserId] = params as [
            string,
            string,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            (row.status !== "awaiting_approval" && row.status !== "published")
          ) {
            return [];
          }
          const now = new Date().toISOString();
          row.status = "published";
          row.current_step = "published";
          row.approved_by_user_id = approverUserId;
          row.approved_at = row.approved_at ?? now;
          row.published_at = row.published_at ?? now;
          row.error_message = null;
          row.updated_at = now;
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === REFUSE_SALES_REPORT_SQL) {
          const [rowOrgId, reportId, approverUserId, reason] = params as [
            string,
            string,
            string | null,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status === "published" || row.status === "cancelled") {
            return [];
          }
          row.status = "refused";
          row.current_step = "refused";
          row.approved_by_user_id = approverUserId ?? row.approved_by_user_id;
          row.error_message = row.error_message ?? reason;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === FAIL_SALES_REPORT_SQL) {
          const [rowOrgId, reportId, currentStep, reason] = params as [
            string,
            string,
            string,
            string,
          ];
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (
            !row ||
            row.status === "published" ||
            row.status === "refused" ||
            row.status === "cancelled"
          ) {
            return [];
          }
          row.status = "failed";
          row.current_step = currentStep;
          row.error_message = reason;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        throw new Error(`Unexpected SQL in tasks mock: ${sql}`);
      },
    };

    const result = await fn(tx);
    reports.clear();
    for (const [key, value] of stagedReports.entries()) {
      reports.set(key, value);
    }
    return result;
  };

  return { runner, reports };
}

function buildSeedOrders(orgId: string, count: number): MockOrderSeed[] {
  const out: MockOrderSeed[] = [];
  for (let i = 0; i < count; i += 1) {
    const year = i % 2 === 0 ? "2025" : "2026";
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String((i % 28) + 1).padStart(2, "0");
    out.push({
      org_id: orgId,
      order_id: `ord_task_${String(i + 1).padStart(3, "0")}`,
      order_date: `${year}-${month}-${day}`,
      status: "completed",
      customer_id: i % 2 === 0 ? "cust_alpha" : "cust_beta",
      customer_name: i % 2 === 0 ? "Alpha Store" : "Beta Mart",
      items: [
        {
          product_id: "prod_tea",
          sku: "SKU-TEA",
          product_name: "Assam Tea Case",
          quantity: 2,
          unit_price: 50,
        },
      ],
    });
  }
  return out;
}

describe("Step 14: Long-Running Work with MCP Tasks", () => {
  let activeIntrospector: WorkflowIntrospector | null = null;

  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  });

  afterEach(async () => {
    setTestTenantTxOverride(null);
    if (activeIntrospector) {
      await activeIntrospector.dispose();
      activeIntrospector = null;
    }
  });

  async function beginWorkflowIntrospection() {
    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    activeIntrospector = introspector;
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    return introspector;
  }

  it("advertises io.modelcontextprotocol/tasks capability and completes generate_sales_report task via tasks/get", async () => {
    const introspector = await beginWorkflowIntrospection();

    const user = await authenticateUserViaOAuth({
      name: "Tasks Starter",
      email: `task-start-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createTasksTenantRouterMock(buildSeedOrders(user.orgId, 4));
    setTestTenantTxOverride(mock.runner);

    const discoverRes = await modernMcpCall<{
      capabilities?: {
        extensions?: Record<string, unknown>;
      };
    }>("server/discover", {}, user.accessToken);
    expect(discoverRes.response.status).toBe(200);
    expect(
      discoverRes.payload.result?.capabilities?.extensions?.[
        MCP_TASKS_EXTENSION_ID
      ],
    ).toEqual({
      cancel: {},
      update: {},
    });

    // Start task-based report (< 1 year: no confirmation required).
    const callRes = await modernMcpCall<
      ToolCallResult<{
        taskId: string;
        reportId: string;
        pollInterval: number;
        ttl: number | null;
        confirmationRequired: boolean;
      }>
    >(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      user.accessToken,
    );
    expect(callRes.response.status).toBe(200);
    expect(callRes.payload.result?.isError).not.toBe(true);
    const taskHandle = callRes.payload.result!.task!;
    const structured = callRes.payload.result!.structuredContent!;
    expect(taskHandle.taskId).toMatch(/^rep_/);
    expect(taskHandle.status).toBe("working");
    expect(taskHandle.pollInterval).toBe(TASK_POLL_INTERVAL_MS);
    expect(taskHandle.ttl).toBe(TASK_TTL_MS);
    expect(structured.confirmationRequired).toBe(false);

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    await instances[0]!.waitForStatus("complete");

    const getRes = await modernMcpCall<{
      taskId: string;
      status: string;
      ttl: number | null;
      statusMessage?: string;
      result?: {
        content: Array<{ type: "text"; text: string }>;
        structuredContent: SalesReportSummary;
      };
    }>("tasks/get", { taskId: taskHandle.taskId }, user.accessToken);

    expect(getRes.response.status).toBe(200);
    const taskData = getRes.payload.result!;
    expect(taskData.taskId).toBe(taskHandle.taskId);
    expect(taskData.status).toBe("completed");
    expect(taskData.ttl).toBe(TASK_TTL_MS);
    expect(taskData.statusMessage).toContain("Completed:");
    expect(taskData.result?.structuredContent.totalOrders).toBe(2);
    expect(taskData.result?.structuredContent.totalUnits).toBe(4);
    expect(taskData.result?.structuredContent.totalRevenue).toBe(200);
    expect(taskData.result?.content[0]?.text).toContain("completed");
  }, 20_000);

  it("moves >1-year reports to input_required and resumes on tasks/update confirmation", async () => {
    const introspector = await beginWorkflowIntrospection();

    const user = await authenticateUserViaOAuth({
      name: "Multiyear Reporter",
      email: `task-multi-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createTasksTenantRouterMock(buildSeedOrders(user.orgId, 6));
    setTestTenantTxOverride(mock.runner);

    // 18-month range (> 366 days) enters input_required.
    const callRes = await modernMcpCall<
      ToolCallResult<{
        taskId: string;
        confirmationRequired: boolean;
        spanDays: number;
      }>
    >(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { periodStart: "2025-07-01", periodEnd: "2026-12-31" },
      },
      user.accessToken,
    );
    expect(callRes.response.status).toBe(200);
    const taskId = callRes.payload.result!.task!.taskId;
    expect(callRes.payload.result!.task!.status).toBe("input_required");
    expect(callRes.payload.result!.structuredContent!.confirmationRequired).toBe(
      true,
    );
    expect(callRes.payload.result!.structuredContent!.spanDays).toBeGreaterThan(
      366,
    );

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "request-range-confirmation" });

    // tasks/get exposes input_required + elicitation form describing the range size.
    const waitingGet = await modernMcpCall<{
      status: string;
      pollInterval?: number;
      inputRequests?: {
        confirmLargeReport?: {
          method: string;
          params: { mode: string; message: string };
        };
      };
    }>("tasks/get", { taskId }, user.accessToken);
    expect(waitingGet.payload.result?.status).toBe("input_required");
    expect(waitingGet.payload.result?.pollInterval).toBe(TASK_POLL_INTERVAL_MS);
    expect(
      waitingGet.payload.result?.inputRequests?.confirmLargeReport?.method,
    ).toBe("elicitation/create");
    expect(
      waitingGet.payload.result?.inputRequests?.confirmLargeReport?.params
        .message,
    ).toContain("549 days");

    // Client confirms via tasks/update -> Workflow resumes and finishes.
    const updateRes = await modernMcpCall<{
      taskId: string;
      status: string;
      accepted: boolean;
    }>(
      "tasks/update",
      {
        taskId,
        action: "accept",
        content: { confirmed: true, note: "Confirmed 18-month audit." },
      },
      user.accessToken,
    );
    expect(updateRes.response.status).toBe(200);
    expect(updateRes.payload.result?.accepted).toBe(true);
    expect(updateRes.payload.result?.status).toBe("working");

    await instance.waitForStatus("complete");

    const finalGet = await modernMcpCall<{
      status: string;
      result?: { structuredContent: SalesReportSummary };
    }>("tasks/get", { taskId }, user.accessToken);
    expect(finalGet.payload.result?.status).toBe("completed");
    expect(finalGet.payload.result?.result?.structuredContent.totalOrders).toBe(
      3,
    );
  }, 20_000);

  it("refuses cross-company task IDs identically to nonexistent IDs across tasks/get, tasks/update, and tasks/cancel", async () => {
    const introspector = await beginWorkflowIntrospection();

    const companyA = await authenticateUserViaOAuth({
      name: "Company A Owner",
      email: `task-a-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const companyB = await authenticateUserViaOAuth({
      name: "Company B Owner",
      email: `task-b-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createTasksTenantRouterMock(buildSeedOrders(companyA.orgId, 2));
    setTestTenantTxOverride(mock.runner);

    const startA = await modernMcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { periodStart: "2025-01-01", periodEnd: "2026-12-31" },
      },
      companyA.accessToken,
    );
    const taskIdA = startA.payload.result!.task!.taskId;
    const instances = await introspector.get();
    await instances[0]!.waitForStepResult({ name: "request-range-confirmation" });

    const missingId = "rep_does_not_exist_999";

    const [
      getCross,
      getMissing,
      updateCross,
      updateMissing,
      cancelCross,
      cancelMissing,
    ] = await Promise.all([
      modernMcpCall("tasks/get", { taskId: taskIdA }, companyB.accessToken),
      modernMcpCall("tasks/get", { taskId: missingId }, companyB.accessToken),
      modernMcpCall(
        "tasks/update",
        { taskId: taskIdA, confirmed: true },
        companyB.accessToken,
      ),
      modernMcpCall(
        "tasks/update",
        { taskId: missingId, confirmed: true },
        companyB.accessToken,
      ),
      modernMcpCall("tasks/cancel", { taskId: taskIdA }, companyB.accessToken),
      modernMcpCall("tasks/cancel", { taskId: missingId }, companyB.accessToken),
    ]);

    expect(getCross.payload.error?.code).toBe(-32602);
    expect(getMissing.payload.error?.code).toBe(-32602);
    expect(getCross.payload.error?.message.replace(taskIdA, "<ID>")).toBe(
      getMissing.payload.error?.message.replace(missingId, "<ID>"),
    );

    expect(updateCross.payload.error?.code).toBe(-32602);
    expect(updateMissing.payload.error?.code).toBe(-32602);
    expect(updateCross.payload.error?.message.replace(taskIdA, "<ID>")).toBe(
      updateMissing.payload.error?.message.replace(missingId, "<ID>"),
    );

    expect(cancelCross.payload.error?.code).toBe(-32602);
    expect(cancelMissing.payload.error?.code).toBe(-32602);
    expect(cancelCross.payload.error?.message.replace(taskIdA, "<ID>")).toBe(
      cancelMissing.payload.error?.message.replace(missingId, "<ID>"),
    );

    // Company A's task remains intact in input_required.
    const checkA = await modernMcpCall<{ status: string }>(
      "tasks/get",
      { taskId: taskIdA },
      companyA.accessToken,
    );
    expect(checkA.payload.result?.status).toBe("input_required");
  }, 20_000);

  it("terminates the Workflow run and persists cancelled status on tasks/cancel", async () => {
    const introspector = await beginWorkflowIntrospection();

    const user = await authenticateUserViaOAuth({
      name: "Cancel Tester",
      email: `task-cancel-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createTasksTenantRouterMock(buildSeedOrders(user.orgId, 3));
    setTestTenantTxOverride(mock.runner);

    const startRes = await modernMcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { periodStart: "2025-01-01", periodEnd: "2026-12-31" },
      },
      user.accessToken,
    );
    const taskId = startRes.payload.result!.task!.taskId;

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "request-range-confirmation" });

    const cancelRes = await modernMcpCall<{
      taskId: string;
      status: string;
      workflowTerminated: boolean;
      statusMessage?: string;
    }>(
      "tasks/cancel",
      { taskId, reason: "No longer needed" },
      user.accessToken,
    );
    expect(cancelRes.response.status).toBe(200);
    expect(cancelRes.payload.result?.status).toBe("cancelled");
    expect(cancelRes.payload.result?.workflowTerminated).toBe(true);
    expect(cancelRes.payload.result?.statusMessage).toContain(
      "No longer needed",
    );

    await instance.waitForStatus("terminated");

    const afterGet = await modernMcpCall<{
      status: string;
      workflowStatus: string | null;
      reportStatus: string;
    }>("tasks/get", { taskId }, user.accessToken);
    expect(afterGet.payload.result?.status).toBe("cancelled");
    expect(afterGet.payload.result?.reportStatus).toBe("cancelled");
    expect(afterGet.payload.result?.workflowStatus).toBe("terminated");
  }, 20_000);

  it("cancels the task with a clear reason if the starter user is removed while waiting in input_required, and refuses updates from other company members", async () => {
    const introspector = await beginWorkflowIntrospection();

    const admin = await authenticateUserViaOAuth({
      name: "Org Admin",
      email: `task-adm-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const starter = await authenticateUserViaOAuth({
      name: "Temporary Starter",
      email: `task-starter-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const membershipId = `mem_task_${crypto.randomUUID().slice(0, 8)}`;
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(
        membershipId,
        admin.orgId,
        starter.userId,
        new Date().toISOString(),
      )
      .run();

    const starterInOrg = await authenticateUserViaOAuth({
      name: "Temporary Starter",
      email: starter.email,
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: admin.orgId,
    });

    const mock = createTasksTenantRouterMock(buildSeedOrders(admin.orgId, 3));
    setTestTenantTxOverride(mock.runner);

    const startRes = await modernMcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { periodStart: "2025-01-01", periodEnd: "2026-12-31" },
      },
      starterInOrg.accessToken,
    );
    const taskId = startRes.payload.result!.task!.taskId;

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "request-range-confirmation" });

    // Another user in the same company cannot submit tasks/update for starter's task.
    const coworkerUpdate = await modernMcpCall(
      "tasks/update",
      { taskId, confirmed: true },
      admin.accessToken,
    );
    expect(coworkerUpdate.payload.error?.code).toBe(-32602);
    expect(coworkerUpdate.payload.error?.message).toContain(
      "Only the user who started this task",
    );

    // Remove the starter user from the company while the task waits in input_required.
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "id" = ?`)
      .bind(membershipId)
      .run();

    // Starter's HTTP token is immediately blocked at /mcp auth boundary too.
    const blockedHttp = await modernMcpCall(
      "tasks/update",
      { taskId, confirmed: true },
      starterInOrg.accessToken,
    );
    expect(blockedHttp.response.status).toBe(403);

    // Re-checking authority on tasks/update (with starter's captured TenantContext)
    // cancels the task with a clear reason and terminates the Workflow instead of continuing.
    const starterCaller: TenantContext = {
      userId: starter.userId,
      orgId: admin.orgId,
      orgName: "Org Admin's Company",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
      email: starter.email,
      name: "Temporary Starter",
      scopes: ["sales:read", "sales:write"],
    };
    const salesDb = createTenantRouter(env);
    const updateOutcome = await updateSalesReportTask(
      salesDb,
      env,
      starterCaller,
      { taskId, confirmed: true },
    );

    expect(updateOutcome.accepted).toBe(false);
    expect(updateOutcome.status).toBe("cancelled");
    expect(updateOutcome.statusMessage).toContain("no longer an active member");

    await instance.waitForStatus("terminated");

    const stored = mock.reports.get(`${admin.orgId}::${taskId}`)!;
    expect(stored.status).toBe("cancelled");
    expect(stored.published_at).toBeNull();
  }, 20_000);

  it("keeps Step 13 fallback tools (start_sales_report, get_report_status, approve_report) working", async () => {
    const introspector = await beginWorkflowIntrospection();

    const admin = await authenticateUserViaOAuth({
      name: "Fallback Admin",
      email: `task-fb-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createTasksTenantRouterMock(buildSeedOrders(admin.orgId, 2));
    setTestTenantTxOverride(mock.runner);

    const startRes = await modernMcpCall<ToolCallResult<{ reportId: string }>>(
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      admin.accessToken,
    );
    expect(startRes.payload.result?.isError).not.toBe(true);
    const reportId = startRes.payload.result!.structuredContent!.reportId;

    const instances = await introspector.get();
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "save-report-draft" });

    const approveRes = await modernMcpCall<ToolCallResult>(
      "tools/call",
      { name: "approve_report", arguments: { reportId } },
      admin.accessToken,
    );
    expect(approveRes.payload.result?.isError).not.toBe(true);

    await instance.waitForStatus("complete");

    const statusRes = await modernMcpCall<
      ToolCallResult<{ status: string; taskStatus: string; isFinished: boolean }>
    >(
      "tools/call",
      { name: "get_report_status", arguments: { reportId } },
      admin.accessToken,
    );
    expect(statusRes.payload.result?.structuredContent?.status).toBe(
      "published",
    );
    expect(statusRes.payload.result?.structuredContent?.taskStatus).toBe(
      "completed",
    );
    expect(statusRes.payload.result?.structuredContent?.isFinished).toBe(true);
  }, 20_000);
});
