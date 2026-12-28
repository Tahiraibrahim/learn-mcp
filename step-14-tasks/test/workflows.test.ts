import {
  SELF,
  applyD1Migrations,
  env,
  introspectWorkflow,
  type WorkflowIntrospector,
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
  FAIL_SALES_REPORT_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_SALES_REPORT_SQL,
  INSERT_SALES_REPORT_SQL,
  LIST_REPORT_ORDER_HEADERS_PAGE_SQL,
  LIST_REPORT_ORDER_ITEMS_FOR_ORDERS_SQL,
  PUBLISH_SALES_REPORT_SQL,
  RECORD_SALES_REPORT_APPROVAL_SQL,
  REFUSE_SALES_REPORT_SQL,
  UPDATE_SALES_REPORT_STEP_SQL,
  UPSERT_SALES_REPORT_DRAFT_SQL,
  type SalesReportStatus,
} from "../src/sales.js";
import { type SalesReportSummary } from "../src/reports.js";

const ORIGIN = "https://learn-mcp-step-14.example.workers.dev";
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
      client_name: "Workflow Test Client",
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

let rpcCounter = 8000;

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

interface StoredReportRecord {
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

function createSalesReportTenantRouterMock(seedOrders: MockOrderSeed[] = []) {
  const reports = new Map<string, StoredReportRecord>();
  const orders = [...seedOrders];
  let failSaveDraftRemaining = 0;
  let saveDraftAttempts = 0;
  let onRecordApprovalHook: (() => Promise<void>) | null = null;
  const pageSizesObserved: number[] = [];

  const reportKey = (orgId: string, reportId: string) => `${orgId}::${reportId}`;

  const cloneReport = (row: StoredReportRecord): StoredReportRecord => ({
    ...row,
    summary: row.summary ? structuredClone(row.summary) : null,
  });

  const runner: TenantTxRunner = async <T>(
    orgId: string,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const stagedReports = new Map<string, StoredReportRecord>();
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
              currency: "PKR",
              fiscal_year_start_month: 7,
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
          if (filtered.length > 0) {
            pageSizesObserved.push(filtered.length);
          }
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
          const orderIds = JSON.parse(orderIdsJson) as string[];
          const idSet = new Set(orderIds);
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
          expect(rowOrgId).toBe(orgId);
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status === "published" || row.status === "refused") {
            return [];
          }
          row.status = status;
          row.current_step = currentStep;
          row.error_message = errorMessage;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === UPSERT_SALES_REPORT_DRAFT_SQL) {
          saveDraftAttempts += 1;
          if (failSaveDraftRemaining > 0) {
            failSaveDraftRemaining -= 1;
            throw new Error("Simulated transient Neon connection reset");
          }
          const [
            rowOrgId,
            reportId,
            userId,
            periodStart,
            periodEnd,
            summaryJson,
          ] = params as [string, string, string, string, string, string];
          expect(rowOrgId).toBe(orgId);
          const key = reportKey(rowOrgId, reportId);
          const existing = stagedReports.get(key);
          const parsedSummary = JSON.parse(summaryJson) as SalesReportSummary;
          const now = new Date().toISOString();

          if (!existing) {
            const created: StoredReportRecord = {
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
              approved_at: null,
              published_at: null,
              created_at: now,
              updated_at: now,
            };
            stagedReports.set(key, created);
            return [cloneReport(created) as unknown as TRow];
          }

          if (existing.status !== "published" && existing.status !== "refused") {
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
          expect(rowOrgId).toBe(orgId);
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status !== "awaiting_approval") {
            return [];
          }
          row.approved_by_user_id = approverUserId;
          row.approved_at = row.approved_at ?? new Date().toISOString();
          row.updated_at = new Date().toISOString();
          if (onRecordApprovalHook) {
            const hook = onRecordApprovalHook;
            onRecordApprovalHook = null;
            await hook();
          }
          return [cloneReport(row) as unknown as TRow];
        }

        if (sql === PUBLISH_SALES_REPORT_SQL) {
          const [rowOrgId, reportId, approverUserId] = params as [
            string,
            string,
            string,
          ];
          expect(rowOrgId).toBe(orgId);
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
          expect(rowOrgId).toBe(orgId);
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status === "published") {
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
          expect(rowOrgId).toBe(orgId);
          const row = stagedReports.get(reportKey(rowOrgId, reportId));
          if (!row || row.status === "published" || row.status === "refused") {
            return [];
          }
          row.status = "failed";
          row.current_step = currentStep;
          row.error_message = reason;
          row.updated_at = new Date().toISOString();
          return [cloneReport(row) as unknown as TRow];
        }

        throw new Error(`Unexpected SQL in workflow test mock: ${sql}`);
      },
    };

    const result = await fn(tx);
    reports.clear();
    for (const [key, value] of stagedReports.entries()) {
      reports.set(key, value);
    }
    return result;
  };

  return {
    runner,
    reports,
    pageSizesObserved,
    getSaveDraftAttempts: () => saveDraftAttempts,
    failSaveReportDraftTimes: (count: number) => {
      failSaveDraftRemaining = count;
    },
    setOnRecordApprovalHook: (hook: (() => Promise<void>) | null) => {
      onRecordApprovalHook = hook;
    },
  };
}

function buildSeedOrders(orgId: string, count: number): MockOrderSeed[] {
  const out: MockOrderSeed[] = [];
  for (let i = 1; i <= count; i += 1) {
    const monthNum = ((i - 1) % 3) + 1;
    const dayNum = ((i - 1) % 25) + 1;
    const orderDate = `2026-0${monthNum}-${String(dayNum).padStart(2, "0")}`;
    out.push({
      org_id: orgId,
      order_id: `ord_wf_${String(i).padStart(3, "0")}`,
      order_date: orderDate,
      status: "completed",
      customer_id: i % 2 === 0 ? "cust_beta" : "cust_alpha",
      customer_name: i % 2 === 0 ? "Beta Mart" : "Alpha Stores",
      items: [
        {
          product_id: i % 2 === 0 ? "prod_rice" : "prod_chai",
          sku: i % 2 === 0 ? "SKU-RICE" : "SKU-CHAI",
          product_name: i % 2 === 0 ? "Basmati Rice 25kg" : "Chai Bulk Box",
          quantity: 2,
          unit_price: i % 2 === 0 ? 50 : 25,
        },
      ],
    });
  }
  return out;
}

describe("Step 13: Durable Sales Reports with Cloudflare Workflows", () => {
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

  it("reads orders in pages, computes totals, waits for admin approval, and publishes on approval", async () => {
    const introspector = await beginWorkflowIntrospection();

    const admin = await authenticateUserViaOAuth({
      name: "Admin Approver",
      email: `wf-admin-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const member = await authenticateUserViaOAuth({
      name: "Sales Member",
      email: `wf-member-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(
        `mem_wf_${crypto.randomUUID().slice(0, 8)}`,
        admin.orgId,
        member.userId,
        new Date().toISOString(),
      )
      .run();

    const memberInAdminOrg = await authenticateUserViaOAuth({
      name: "Sales Member",
      email: member.email,
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: admin.orgId,
    });

    // Seed 65 orders so load-orders-summary exercises 2 pages (50 + 15).
    const mock = createSalesReportTenantRouterMock(
      buildSeedOrders(admin.orgId, 65),
    );
    setTestTenantTxOverride(mock.runner);

    // Member starts the report; returns reportId immediately.
    const startRes = await mcpCall<
      ToolCallResult<{
        reportId: string;
        status: string;
        periodStart: string;
        periodEnd: string;
      }>
    >(
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      memberInAdminOrg.accessToken,
    );
    expect(startRes.response.status).toBe(200);
    expect(startRes.payload.result?.isError).not.toBe(true);
    const reportId = startRes.payload.result!.structuredContent!.reportId;
    expect(reportId).toMatch(/^rep_/);

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "save-report-draft" });

    // Check status while paused for approval.
    const waitingStatus = await mcpCall<
      ToolCallResult<{
        status: string;
        currentStep: string;
        isFinished: boolean;
        summary: SalesReportSummary;
      }>
    >(
      "tools/call",
      { name: "get_report_status", arguments: { reportId } },
      memberInAdminOrg.accessToken,
    );
    const waitingData = waitingStatus.payload.result!.structuredContent!;
    expect(waitingData.status).toBe("awaiting_approval");
    expect(waitingData.currentStep).toBe("wait-for-approval");
    expect(waitingData.isFinished).toBe(false);
    expect(mock.pageSizesObserved).toEqual([50, 15]);
    expect(waitingData.summary.pagesRead).toBe(2);
    expect(waitingData.summary.totalOrders).toBe(65);
    expect(waitingData.summary.totalUnits).toBe(130);
    expect(waitingData.summary.byMonth).toHaveLength(3);
    expect(waitingData.summary.byProduct).toHaveLength(2);
    expect(waitingData.summary.byCustomer).toHaveLength(2);

    // Non-admin member cannot approve the report.
    const memberApprove = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "approve_report", arguments: { reportId } },
      memberInAdminOrg.accessToken,
    );
    expect(memberApprove.payload.result?.isError).toBe(true);
    expect(memberApprove.payload.result?.content[0]?.text).toContain("403");

    // Admin approves -> Workflow resumes verify-and-publish and finishes as published.
    const adminApprove = await mcpCall<
      ToolCallResult<{ reportId: string; approvedByUserId: string }>
    >(
      "tools/call",
      {
        name: "approve_report",
        arguments: { reportId, note: "Verified year-end numbers." },
      },
      admin.accessToken,
    );
    expect(adminApprove.payload.result?.isError).not.toBe(true);

    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as {
      reportId: string;
      status: string;
      approvedByUserId?: string;
    };
    expect(output).toEqual({
      reportId,
      status: "published",
      approvedByUserId: admin.userId,
    });

    const finalStatus = await mcpCall<
      ToolCallResult<{
        status: string;
        isFinished: boolean;
        approvedByUserId: string | null;
        publishedAt: string | null;
      }>
    >(
      "tools/call",
      { name: "get_report_status", arguments: { reportId } },
      admin.accessToken,
    );
    const finalData = finalStatus.payload.result!.structuredContent!;
    expect(finalData.status).toBe("published");
    expect(finalData.isFinished).toBe(true);
    expect(finalData.approvedByUserId).toBe(admin.userId);
    expect(finalData.publishedAt).toBeTruthy();
  }, 20_000);

  it("enforces tenant isolation: carries TenantEnvelope and refuses another company's runs", async () => {
    const introspector = await beginWorkflowIntrospection();

    const companyA = await authenticateUserViaOAuth({
      name: "Company A Admin",
      email: `wf-a-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const companyB = await authenticateUserViaOAuth({
      name: "Company B Admin",
      email: `wf-b-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createSalesReportTenantRouterMock(
      buildSeedOrders(companyA.orgId, 3),
    );
    setTestTenantTxOverride(mock.runner);

    const startA = await mcpCall<ToolCallResult<{ reportId: string }>>(
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      companyA.accessToken,
    );
    const reportIdA = startA.payload.result!.structuredContent!.reportId;

    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    await instances[0]!.waitForStepResult({ name: "save-report-draft" });

    // Company B cannot inspect or approve Company A's report.
    const crossStatus = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "get_report_status", arguments: { reportId: reportIdA } },
      companyB.accessToken,
    );
    expect(crossStatus.payload.result?.isError).toBe(true);
    expect(crossStatus.payload.result?.content[0]?.text).toContain(
      "was not found for your company",
    );

    const crossApprove = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "approve_report", arguments: { reportId: reportIdA } },
      companyB.accessToken,
    );
    expect(crossApprove.payload.result?.isError).toBe(true);
    expect(crossApprove.payload.result?.content[0]?.text).toContain(
      "was not found for your company",
    );

    // Company A's report remains untouched at awaiting_approval.
    const statusA = await mcpCall<ToolCallResult<{ status: string }>>(
      "tools/call",
      { name: "get_report_status", arguments: { reportId: reportIdA } },
      companyA.accessToken,
    );
    expect(statusA.payload.result!.structuredContent!.status).toBe(
      "awaiting_approval",
    );
  }, 20_000);

  it("refuses publication when the approver is demoted between approval and publish (authority at run time)", async () => {
    const introspector = await beginWorkflowIntrospection();

    const owner = await authenticateUserViaOAuth({
      name: "Company Owner",
      email: `wf-owner-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const manager = await authenticateUserViaOAuth({
      name: "Demoted Manager",
      email: `wf-mgr-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mgrMembershipId = `mem_mgr_${crypto.randomUUID().slice(0, 8)}`;
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'admin', ?)`,
    )
      .bind(
        mgrMembershipId,
        owner.orgId,
        manager.userId,
        new Date().toISOString(),
      )
      .run();

    const managerInOrg = await authenticateUserViaOAuth({
      name: "Demoted Manager",
      email: manager.email,
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: owner.orgId,
    });

    const mock = createSalesReportTenantRouterMock(
      buildSeedOrders(owner.orgId, 4),
    );
    setTestTenantTxOverride(mock.runner);

    const startRes = await mcpCall<ToolCallResult<{ reportId: string }>>(
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      owner.accessToken,
    );
    const reportId = startRes.payload.result!.structuredContent!.reportId;

    const instances = await introspector.get();
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "save-report-draft" });

    // Simulate the approver being demoted to 'member' right after approve_report
    // records approval and before the Workflow's verify-and-publish step runs.
    mock.setOnRecordApprovalHook(async () => {
      await env.AUTH_DB.prepare(
        `UPDATE "member" SET "role" = 'member' WHERE "id" = ?`,
      )
        .bind(mgrMembershipId)
        .run();
    });

    const approveRes = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "approve_report", arguments: { reportId } },
      managerInOrg.accessToken,
    );
    expect(approveRes.payload.result?.isError).not.toBe(true);

    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as {
      reportId: string;
      status: string;
      reason?: string;
    };
    expect(output.status).toBe("refused");
    expect(output.reason).toContain("no longer holds an admin role");

    const finalStatus = await mcpCall<
      ToolCallResult<{
        status: string;
        isFinished: boolean;
        publishedAt: string | null;
        errorMessage: string | null;
      }>
    >(
      "tools/call",
      { name: "get_report_status", arguments: { reportId } },
      owner.accessToken,
    );
    const finalData = finalStatus.payload.result!.structuredContent!;
    expect(finalData.status).toBe("refused");
    expect(finalData.isFinished).toBe(true);
    expect(finalData.publishedAt).toBeNull();
    expect(finalData.errorMessage).toContain("no longer holds an admin role");
  }, 20_000);

  it("refuses publication when the run starter is removed from the company before publish", async () => {
    const introspector = await beginWorkflowIntrospection();

    const admin = await authenticateUserViaOAuth({
      name: "Admin Reviewer",
      email: `wf-adm2-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });
    const starter = await authenticateUserViaOAuth({
      name: "Removed Starter",
      email: `wf-st-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const starterMembershipId = `mem_st_${crypto.randomUUID().slice(0, 8)}`;
    await env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(
        starterMembershipId,
        admin.orgId,
        starter.userId,
        new Date().toISOString(),
      )
      .run();

    const starterInOrg = await authenticateUserViaOAuth({
      name: "Removed Starter",
      email: starter.email,
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: admin.orgId,
    });

    const mock = createSalesReportTenantRouterMock(
      buildSeedOrders(admin.orgId, 2),
    );
    setTestTenantTxOverride(mock.runner);

    const startRes = await mcpCall<ToolCallResult<{ reportId: string }>>(
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      starterInOrg.accessToken,
    );
    const reportId = startRes.payload.result!.structuredContent!.reportId;

    const instances = await introspector.get();
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "save-report-draft" });

    // Remove the starter from the company before admin approves.
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "id" = ?`)
      .bind(starterMembershipId)
      .run();

    const approveRes = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "approve_report", arguments: { reportId } },
      admin.accessToken,
    );
    expect(approveRes.payload.result?.isError).not.toBe(true);

    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as {
      reportId: string;
      status: string;
      reason?: string;
    };
    expect(output.status).toBe("refused");
    expect(output.reason).toContain("Report starter");
    expect(output.reason).toContain("no longer an active member");

    const finalStatus = await mcpCall<
      ToolCallResult<{
        status: string;
        publishedAt: string | null;
        errorMessage: string | null;
      }>
    >(
      "tools/call",
      { name: "get_report_status", arguments: { reportId } },
      admin.accessToken,
    );
    expect(finalStatus.payload.result!.structuredContent!.status).toBe(
      "refused",
    );
    expect(
      finalStatus.payload.result!.structuredContent!.publishedAt,
    ).toBeNull();
  }, 20_000);

  it("retries failed save-report-draft step idempotently without duplicating report rows", async () => {
    const introspector = await beginWorkflowIntrospection();

    const admin = await authenticateUserViaOAuth({
      name: "Retry Test Admin",
      email: `wf-retry-${crypto.randomUUID().slice(0, 8)}@stockroom-test.pk`,
      password: "StrongPassword!123",
      mode: "signup",
    });

    const mock = createSalesReportTenantRouterMock(
      buildSeedOrders(admin.orgId, 4),
    );
    // Fail the first attempt of save-report-draft so Cloudflare Workflows retries it.
    mock.failSaveReportDraftTimes(1);
    setTestTenantTxOverride(mock.runner);

    const startRes = await mcpCall<ToolCallResult<{ reportId: string }>>(
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { periodStart: "2026-01-01", periodEnd: "2026-12-31" },
      },
      admin.accessToken,
    );
    const reportId = startRes.payload.result!.structuredContent!.reportId;

    const instances = await introspector.get();
    const instance = instances[0]!;
    await instance.waitForStepResult({ name: "save-report-draft" });

    expect(mock.getSaveDraftAttempts()).toBe(2);
    expect(mock.reports.size).toBe(1);

    // Re-running the draft upsert query directly for the same (org_id, report_id)
    // remains idempotent with zero duplicate rows.
    const storedSummary = mock.reports.get(`${admin.orgId}::${reportId}`)!.summary!;
    await mock.runner(admin.orgId, (tx) =>
      tx.query(UPSERT_SALES_REPORT_DRAFT_SQL, [
        admin.orgId,
        reportId,
        admin.userId,
        "2026-01-01",
        "2026-12-31",
        JSON.stringify(storedSummary),
      ]),
    );
    expect(mock.reports.size).toBe(1);

    const statusRes = await mcpCall<
      ToolCallResult<{ status: string; summary: SalesReportSummary }>
    >(
      "tools/call",
      { name: "get_report_status", arguments: { reportId } },
      admin.accessToken,
    );
    expect(statusRes.payload.result!.structuredContent!.status).toBe(
      "awaiting_approval",
    );
    expect(
      statusRes.payload.result!.structuredContent!.summary.totalOrders,
    ).toBe(4);
  }, 20_000);
});
