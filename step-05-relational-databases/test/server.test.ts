import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveAuthConfig, workersCimdFetch } from "../src/auth.js";
import {
  resolveDatabaseUrl,
  setTestSqlExecutorOverride,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
} from "../src/db.js";
import {
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_QUERIES,
  COMPARE_SCENARIOS,
  COMPARE_SCENARIO_QUERIES,
  DESCRIBE_SCHEMA_COLUMNS_SQL,
  DESCRIBE_SCHEMA_CONSTRAINTS_SQL,
  DESCRIBE_SCHEMA_COUNTS_SQL,
  NORMALIZED_TABLES,
  describeSalesSchema,
  runBusinessQuestion,
  runCompareDesigns,
  type BusinessQuestion,
  type CompareScenario,
} from "../src/sales.js";

const ORIGIN = "https://learn-mcp-step-05.example.workers.dev";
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

interface RecordedQuery {
  sql: string;
  params: readonly SqlParam[];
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
    params.scope ?? "openid profile email sales:read",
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

  if (nextUrl.pathname === "/consent") {
    const consentQuery = nextUrl.search.slice(1);
    const consentPage = await SELF.fetch(nextUrl.toString(), {
      headers: { Cookie: cookieHeader },
    });
    expect(consentPage.status).toBe(200);
    expect(consentPage.headers.get("x-frame-options")).toBe("DENY");
    expect(consentPage.headers.get("cache-control")).toBe("no-store");
    const consentHtml = await consentPage.text();
    expect(consentHtml).toContain("sales database");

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
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    expect(dataLines.length).toBeGreaterThan(0);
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

let rpcId = 1;

async function mcpRequest<TResult = Record<string, unknown>>(
  method: string,
  params?: Record<string, unknown>,
  accessToken?: string,
): Promise<{ response: Response; payload: JsonRpcResponse<TResult> }> {
  const headers: Record<string, string> = {
    Host: new URL(ORIGIN).host,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const response = await SELF.fetch(MCP_RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId++,
      method,
      params,
    }),
  });
  return parseMcpResponse<TResult>(response);
}

/**
 * Deterministic in-memory SQL executor for Miniflare tests.
 * Records every SQL string and bound parameter list so tests can assert strict
 * tenant scoping (`$1 === caller.orgId`) and realistic 3NF / anomaly outputs.
 */
function createMockNeonExecutor(options?: {
  seededOrgIds?: Set<string>;
  failOnQuery?: boolean;
}): { executor: SqlExecutor; recorded: RecordedQuery[] } {
  const seededOrgIds = options?.seededOrgIds ?? new Set<string>();
  const recorded: RecordedQuery[] = [];

  const schemaColumns: SqlRow[] = [
    { table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "customers", column_name: "customer_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "customers", column_name: "name", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "customers", column_name: "email", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "customers", column_name: "city", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "categories", column_name: "org_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "categories", column_name: "category_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "categories", column_name: "name", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "products", column_name: "org_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "products", column_name: "product_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "products", column_name: "category_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "products", column_name: "catalog_price", data_type: "numeric", is_nullable: "NO", column_default: null },
    { table_name: "orders", column_name: "org_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "orders", column_name: "order_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "orders", column_name: "customer_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "orders", column_name: "order_date", data_type: "date", is_nullable: "NO", column_default: null },
    { table_name: "orders", column_name: "status", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "order_items", column_name: "org_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "order_items", column_name: "order_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "order_items", column_name: "line_number", data_type: "integer", is_nullable: "NO", column_default: null },
    { table_name: "order_items", column_name: "product_id", data_type: "text", is_nullable: "NO", column_default: null },
    { table_name: "order_items", column_name: "quantity", data_type: "integer", is_nullable: "NO", column_default: null },
    { table_name: "order_items", column_name: "unit_price", data_type: "numeric", is_nullable: "NO", column_default: null },
  ];

  const schemaConstraints: SqlRow[] = [
    { table_name: "customers", constraint_name: "customers_pkey", constraint_type: "PRIMARY KEY", column_name: "org_id", ordinal_position: 1, referenced_table: null, referenced_column: null },
    { table_name: "customers", constraint_name: "customers_pkey", constraint_type: "PRIMARY KEY", column_name: "customer_id", ordinal_position: 2, referenced_table: null, referenced_column: null },
    { table_name: "customers", constraint_name: "customers_org_email_key", constraint_type: "UNIQUE", column_name: "org_id", ordinal_position: 1, referenced_table: null, referenced_column: null },
    { table_name: "customers", constraint_name: "customers_org_email_key", constraint_type: "UNIQUE", column_name: "email", ordinal_position: 2, referenced_table: null, referenced_column: null },
    { table_name: "categories", constraint_name: "categories_pkey", constraint_type: "PRIMARY KEY", column_name: "org_id", ordinal_position: 1, referenced_table: null, referenced_column: null },
    { table_name: "categories", constraint_name: "categories_pkey", constraint_type: "PRIMARY KEY", column_name: "category_id", ordinal_position: 2, referenced_table: null, referenced_column: null },
    { table_name: "products", constraint_name: "products_pkey", constraint_type: "PRIMARY KEY", column_name: "org_id", ordinal_position: 1, referenced_table: null, referenced_column: null },
    { table_name: "products", constraint_name: "products_pkey", constraint_type: "PRIMARY KEY", column_name: "product_id", ordinal_position: 2, referenced_table: null, referenced_column: null },
    { table_name: "products", constraint_name: "products_category_fkey", constraint_type: "FOREIGN KEY", column_name: "org_id", ordinal_position: 1, referenced_table: "categories", referenced_column: "org_id" },
    { table_name: "products", constraint_name: "products_category_fkey", constraint_type: "FOREIGN KEY", column_name: "category_id", ordinal_position: 2, referenced_table: "categories", referenced_column: "category_id" },
    { table_name: "orders", constraint_name: "orders_pkey", constraint_type: "PRIMARY KEY", column_name: "org_id", ordinal_position: 1, referenced_table: null, referenced_column: null },
    { table_name: "orders", constraint_name: "orders_pkey", constraint_type: "PRIMARY KEY", column_name: "order_id", ordinal_position: 2, referenced_table: null, referenced_column: null },
    { table_name: "orders", constraint_name: "orders_customer_fkey", constraint_type: "FOREIGN KEY", column_name: "org_id", ordinal_position: 1, referenced_table: "customers", referenced_column: "org_id" },
    { table_name: "orders", constraint_name: "orders_customer_fkey", constraint_type: "FOREIGN KEY", column_name: "customer_id", ordinal_position: 2, referenced_table: "customers", referenced_column: "customer_id" },
    { table_name: "order_items", constraint_name: "order_items_pkey", constraint_type: "PRIMARY KEY", column_name: "org_id", ordinal_position: 1, referenced_table: null, referenced_column: null },
    { table_name: "order_items", constraint_name: "order_items_pkey", constraint_type: "PRIMARY KEY", column_name: "order_id", ordinal_position: 2, referenced_table: null, referenced_column: null },
    { table_name: "order_items", constraint_name: "order_items_pkey", constraint_type: "PRIMARY KEY", column_name: "line_number", ordinal_position: 3, referenced_table: null, referenced_column: null },
    { table_name: "order_items", constraint_name: "order_items_order_fkey", constraint_type: "FOREIGN KEY", column_name: "org_id", ordinal_position: 1, referenced_table: "orders", referenced_column: "org_id" },
    { table_name: "order_items", constraint_name: "order_items_order_fkey", constraint_type: "FOREIGN KEY", column_name: "order_id", ordinal_position: 2, referenced_table: "orders", referenced_column: "order_id" },
    { table_name: "order_items", constraint_name: "order_items_product_fkey", constraint_type: "FOREIGN KEY", column_name: "org_id", ordinal_position: 1, referenced_table: "products", referenced_column: "org_id" },
    { table_name: "order_items", constraint_name: "order_items_product_fkey", constraint_type: "FOREIGN KEY", column_name: "product_id", ordinal_position: 2, referenced_table: "products", referenced_column: "product_id" },
  ];

  const execute = async (
    sql: string,
    params: readonly SqlParam[],
  ): Promise<SqlRow[]> => {
      recorded.push({ sql, params });
      if (options?.failOnQuery) {
        throw new Error("Simulated Neon connection timeout (postgresql://secret:pw@host/db)");
      }

      if (sql === DESCRIBE_SCHEMA_COLUMNS_SQL) {
        return schemaColumns;
      }
      if (sql === DESCRIBE_SCHEMA_CONSTRAINTS_SQL) {
        return schemaConstraints;
      }
      if (sql === DESCRIBE_SCHEMA_COUNTS_SQL) {
        const orgId = String(params[0] ?? "");
        const hasData = seededOrgIds.size === 0 || seededOrgIds.has(orgId);
        return hasData
          ? [
              { table_name: "customers", row_count: 8 },
              { table_name: "categories", row_count: 4 },
              { table_name: "products", row_count: 10 },
              { table_name: "orders", row_count: 32 },
              { table_name: "order_items", row_count: 50 },
            ]
          : NORMALIZED_TABLES.map((table_name) => ({
              table_name,
              row_count: 0,
            }));
      }

      const orgId = String(params[0] ?? "");
      if (seededOrgIds.size > 0 && !seededOrgIds.has(orgId)) {
        return [];
      }

      const limit = typeof params[1] === "number" ? params[1] : 10;

      if (sql === BUSINESS_QUESTION_QUERIES.monthly_revenue.sql) {
        return [
          { month: "2025-01", order_count: 2, units_sold: 36, revenue: 1661.0 },
          { month: "2025-12", order_count: 5, units_sold: 68, revenue: 3892.0 },
        ];
      }
      if (sql === BUSINESS_QUESTION_QUERIES.top_products.sql) {
        return [
          {
            product_id: "prod_chai_bulk",
            sku: "SKU-CHAI-BULK",
            product_name: "Assam Black Tea Case (24x250g)",
            category_name: "Beverages",
            current_catalog_price: 84,
            units_sold: 77,
            revenue: 6212,
          },
          {
            product_id: "prod_basmati_25kg",
            sku: "SKU-BASMATI-25KG",
            product_name: "Aged Basmati Rice Sack (25kg)",
            category_name: "Pantry Staples",
            current_catalog_price: 48,
            units_sold: 120,
            revenue: 5532,
          },
        ].slice(0, limit);
      }
      if (sql === BUSINESS_QUESTION_QUERIES.best_customers.sql) {
        return [
          {
            customer_id: "cust_001",
            customer_name: "Karachi Foods Mart",
            city: "Karachi",
            order_count: 6,
            units_bought: 116,
            total_spend: 6060,
          },
        ].slice(0, limit);
      }
      if (sql === BUSINESS_QUESTION_QUERIES.revenue_by_category.sql) {
        return [
          {
            category_id: "cat_beverages",
            category_name: "Beverages",
            order_count: 15,
            units_sold: 171,
            revenue: 10204,
            revenue_share_pct: 45.2,
          },
        ];
      }
      if (sql === BUSINESS_QUESTION_QUERIES.revenue_by_city.sql) {
        return [
          { city: "Lahore", customer_count: 2, order_count: 10, revenue: 7746 },
          { city: "Karachi", customer_count: 1, order_count: 6, revenue: 6060 },
        ];
      }
      if (sql === BUSINESS_QUESTION_QUERIES.average_order_value.sql) {
        return [
          {
            month: "2025-01",
            order_count: 2,
            avg_order_value: 830.5,
            min_order_value: 785,
            max_order_value: 876,
          },
        ];
      }
      if (sql === BUSINESS_QUESTION_QUERIES.repeat_customers.sql) {
        return [
          {
            customer_id: "cust_001",
            customer_name: "Karachi Foods Mart",
            city: "Karachi",
            order_count: 6,
            first_order_date: "2025-01-08",
            last_order_date: "2025-12-16",
            lifetime_spend: 6060,
          },
        ].slice(0, limit);
      }
      if (sql === BUSINESS_QUESTION_QUERIES.price_history_drift.sql) {
        return [
          {
            product_id: "prod_chai_bulk",
            product_name: "Assam Black Tea Case (24x250g)",
            affected_lines: 4,
            affected_units: 32,
            min_historical_unit_price: 76,
            max_historical_unit_price: 76,
            current_catalog_price: 84,
            actual_historical_revenue: 2432,
            if_repriced_at_catalog: 2688,
            prevented_overstatement: 256,
          },
        ];
      }
      if (sql === BUSINESS_QUESTION_QUERIES.order_status_breakdown.sql) {
        return [
          { status: "completed", order_count: 26, units: 392, total_value: 20411 },
          { status: "cancelled", order_count: 2, units: 22, total_value: 776 },
        ];
      }
      if (sql === BUSINESS_QUESTION_QUERIES.recent_orders.sql) {
        return [
          {
            order_id: "ord_2025_032",
            order_date: "2025-12-28",
            status: "processing",
            customer_name: "Lahore Wholesale Depot",
            city: "Lahore",
            line_count: 1,
            order_total: 648,
          },
        ].slice(0, limit);
      }

      if (sql === COMPARE_SCENARIO_QUERIES.customer_city_conflicts.flatSql) {
        return [
          {
            customer_id: "cust_001",
            customer_name: "Karachi Foods Mart",
            distinct_cities: 2,
            cities_seen: "Hyderabad, Karachi",
            order_count: 6,
          },
          {
            customer_id: "cust_004",
            customer_name: "Crescent Grocers",
            distinct_cities: 2,
            cities_seen: "Lahore, Lahore Cantt",
            order_count: 4,
          },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.customer_city_conflicts.normalizedSql) {
        return [
          {
            customer_id: "cust_001",
            customer_name: "Karachi Foods Mart",
            distinct_cities: 1,
            canonical_city: "Karachi",
            order_count: 6,
          },
          {
            customer_id: "cust_004",
            customer_name: "Crescent Grocers",
            distinct_cities: 1,
            canonical_city: "Lahore",
            order_count: 4,
          },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.multi_product_cells.flatSql) {
        return [
          {
            flat_category_cell: "Beverages; Packaging & Supplies",
            spreadsheet_rows: 1,
            reported_total: 402,
          },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.multi_product_cells.normalizedSql) {
        return [
          { category_name: "Beverages", atomic_order_lines: 18, exact_revenue: 10204 },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.price_drift_accuracy.flatSql) {
        return [
          {
            calculation_method: "naive_current_catalog_price",
            order_lines: 48,
            total_revenue: 23667,
          },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.price_drift_accuracy.normalizedSql) {
        return [
          {
            calculation_method: "historical_order_item_unit_price",
            order_lines: 48,
            total_revenue: 23148,
          },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.delete_and_insert_anomalies.flatSql) {
        return [
          {
            product_id: "prod_gloves_box",
            product_name: "Food-Safe Nitrile Gloves (10x100)",
            category_name: "Cleaning & Hygiene",
            orders_referencing_product: 1,
            sole_order_id: "ord_2025_029",
          },
        ];
      }
      if (sql === COMPARE_SCENARIO_QUERIES.delete_and_insert_anomalies.normalizedSql) {
        return [
          {
            product_id: "prod_gloves_box",
            product_name: "Food-Safe Nitrile Gloves (10x100)",
            category_name: "Cleaning & Hygiene",
            catalog_price: 62,
            orders_referencing_product: 1,
          },
        ];
      }

      throw new Error(`Unexpected SQL in mock executor: ${sql}`);
  };

  const executor: SqlExecutor = {
    async query<TRow extends SqlRow = SqlRow>(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<TRow[]> {
      return (await execute(sql, params)) as TRow[];
    },
  };

  return { executor, recorded };
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  setTestSqlExecutorOverride(null);
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`DELETE FROM "oauthConsent"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthAccessToken"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthRefreshToken"`),
    env.AUTH_DB.prepare(`DELETE FROM "oauthClient"`),
    env.AUTH_DB.prepare(`DELETE FROM "verification"`),
    env.AUTH_DB.prepare(`DELETE FROM "invitation"`),
    env.AUTH_DB.prepare(`DELETE FROM "member"`),
    env.AUTH_DB.prepare(`DELETE FROM "organization"`),
    env.AUTH_DB.prepare(`DELETE FROM "session"`),
    env.AUTH_DB.prepare(`DELETE FROM "account"`),
    env.AUTH_DB.prepare(`DELETE FROM "user"`),
  ]);
});

afterEach(() => {
  setTestSqlExecutorOverride(null);
});

describe("Configuration & SQL query safety invariants", () => {
  it("fails closed on missing, malformed, or whitespace-containing DATABASE_URL", () => {
    expect(() => resolveDatabaseUrl({})).toThrow(/DATABASE_URL/);
    expect(() =>
      resolveDatabaseUrl({
        DATABASE_URL: "postgresql://USER:PASSWORD@HOST/neondb?sslmode=require",
      }),
    ).toThrow(/DATABASE_URL/);
    expect(() =>
      resolveDatabaseUrl({ DATABASE_URL: "https://example.com/db" }),
    ).toThrow(/postgres/);
    expect(() =>
      resolveDatabaseUrl({ DATABASE_URL: "postgresql:///neondb" }),
    ).toThrow(/hostname/i);
    expect(() =>
      resolveDatabaseUrl({
        DATABASE_URL: "postgresql://app:pw@host.neon.tech/neondb extra",
      }),
    ).toThrow(/DATABASE_URL/);
    expect(
      resolveDatabaseUrl({
        DATABASE_URL: "postgresql://app:secret@ep-demo.us-east-2.aws.neon.tech/neondb?sslmode=require",
      }),
    ).toContain("ep-demo.us-east-2.aws.neon.tech");
  });

  it("fails closed when sales query helpers are called without a verified orgId", async () => {
    const { executor } = createMockNeonExecutor();
    await expect(describeSalesSchema(executor, "   ", "Empty")).rejects.toThrow(
      /orgId/i,
    );
    await expect(
      runBusinessQuestion(executor, "", "Empty", "monthly_revenue"),
    ).rejects.toThrow(/orgId/i);
    await expect(
      runCompareDesigns(executor, " ", "Empty", "customer_city_conflicts"),
    ).rejects.toThrow(/orgId/i);
  });

  it("validates numbered Neon SQL migrations 0001-0004 (idempotency, arithmetic, anomalies, and composite org_id keys)", () => {
    const migrations = env.NEON_MIGRATIONS;
    expect(migrations.map((m) => m.name)).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_1nf.sql",
      "0003_2nf.sql",
      "0004_3nf.sql",
    ]);

    const [m1, m2, m3, m4] = migrations.map((m) => m.sql);

    // 0001: idempotent seed + exact quantity * unit_price arithmetic across all 45 rows.
    expect(m1).toContain("WHERE NOT EXISTS");
    const rowRe =
      /\('org_demo_stockroom',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',\s*([0-9.]+)\)/g;
    let match: RegExpExecArray | null;
    let flatRows = 0;
    let multiProductRows = 0;
    let atomicLines = 0;
    const customerCities = new Map<string, Set<string>>();
    while ((match = rowRe.exec(m1!)) !== null) {
      flatRows += 1;
      const custId = match[4]!;
      const city = match[7]!;
      const qtys = match[11]!.split(";").map((s) => Number(s.trim()));
      const prices = match[12]!.split(";").map((s) => Number(s.trim()));
      const reported = Number(match[13]!);
      expect(qtys.length).toBe(prices.length);
      if (qtys.length > 1) multiProductRows += 1;
      atomicLines += qtys.length;
      const computed = qtys.reduce((sum, q, idx) => sum + q * prices[idx]!, 0);
      expect(computed).toBeCloseTo(reported, 2);
      const cities = customerCities.get(custId) ?? new Set<string>();
      cities.add(city);
      customerCities.set(custId, cities);
    }
    expect(flatRows).toBe(45);
    expect(multiProductRows).toBe(4);
    expect(atomicLines).toBe(50);
    const conflictingCustomers = [...customerCities.values()].filter(
      (cities) => cities.size > 1,
    );
    expect(conflictingCustomers.length).toBe(2);

    // 0002: splits delimited multi-product cells into atomic typed 1NF rows.
    expect(m2).toContain("CREATE TABLE IF NOT EXISTS staging.sales_1nf");
    expect(m2).toContain("unnest(");
    expect(m2).toContain("string_to_array(");
    expect(m2).toContain("PRIMARY KEY (org_id, order_id, line_number)");

    // 0003: removes partial dependencies into 2NF staging tables.
    expect(m3).toContain("staging.orders_2nf");
    expect(m3).toContain("staging.products_2nf");
    expect(m3).toContain("staging.order_items_2nf");

    // 0004: creates all 5 3NF production tables with org_id in every PK and FK.
    for (const table of NORMALIZED_TABLES) {
      expect(m4).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
    }
    expect(m4).toContain("PRIMARY KEY (org_id, customer_id)");
    expect(m4).toContain("PRIMARY KEY (org_id, category_id)");
    expect(m4).toContain("PRIMARY KEY (org_id, product_id)");
    expect(m4).toContain("PRIMARY KEY (org_id, order_id)");
    expect(m4).toContain("PRIMARY KEY (org_id, order_id, line_number)");
    expect(m4).toContain("FOREIGN KEY (org_id, category_id)");
    expect(m4).toContain("FOREIGN KEY (org_id, customer_id)");
    expect(m4).toContain("FOREIGN KEY (org_id, order_id)");
    expect(m4).toContain("FOREIGN KEY (org_id, product_id)");
    expect(m4).toContain("COMMENT ON COLUMN public.order_items.unit_price");
  });

  it("keeps Step 04 fail-closed auth & CIMD SSRF protections intact", async () => {
    expect(() => resolveAuthConfig({ BETTER_AUTH_SECRET: "short" })).toThrow();
    await expect(
      workersCimdFetch("http://example.com/client.json"),
    ).rejects.toThrow(/HTTPS/i);
    await expect(
      workersCimdFetch("https://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow(/public/i);
  });

  it("enforces strictly read-only, tenant-parameterized SQL across all fixed queries", () => {
    const forbiddenWritePattern = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT)\b/i;

    for (const question of BUSINESS_QUESTIONS) {
      const sql = BUSINESS_QUESTION_QUERIES[question].sql;
      expect(sql).toMatch(/^(SELECT|WITH)\b/i);
      expect(sql).toContain("org_id = $1");
      expect(sql).not.toMatch(forbiddenWritePattern);
      if (BUSINESS_QUESTION_QUERIES[question].usesLimit) {
        expect(sql).toContain("LIMIT $2");
      }
    }

    for (const scenario of COMPARE_SCENARIOS) {
      const def = COMPARE_SCENARIO_QUERIES[scenario];
      for (const sql of [def.flatSql, def.normalizedSql]) {
        expect(sql).toMatch(/^(SELECT|WITH)\b/i);
        expect(sql).toContain("org_id = $1");
        expect(sql).not.toMatch(forbiddenWritePattern);
      }
    }
  });
});

describe("OAuth 2.1 protection & MCP tool discovery", () => {
  it("rejects unauthenticated /mcp calls with 401 and sales:read WWW-Authenticate challenge", async () => {
    const response = await SELF.fetch(MCP_RESOURCE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("sales:read");
    expect(challenge).not.toContain("notes:write");
  });

  it("publishes OAuth protected resource metadata with sales:read scope", async () => {
    const res = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      resource: string;
      scopes_supported: string[];
    };
    expect(body.resource).toBe(MCP_RESOURCE);
    expect(body.scopes_supported).toContain("sales:read");
    expect(body.scopes_supported).not.toContain("notes:read");
  });

  it("lists only the 3 read-only sales tools + list_company_members with strict schemas and annotations", async () => {
    const { executor } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Amina Tariq",
      email: "amina@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    const { response, payload } = await mcpRequest<{ tools: ListedTool[] }>(
      "tools/list",
      {},
      user.accessToken,
    );
    expect(response.status).toBe(200);
    expect(payload.error).toBeUndefined();

    const tools = payload.result?.tools ?? [];
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.inputSchema?.additionalProperties).toBe(false);
      expect(tool.outputSchema).toBeDefined();
    }
  });
});

describe("Read-only sales tools & tenant scoping", () => {
  it("runs describe_schema scoped to the verified caller's org_id", async () => {
    const { executor, recorded } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Bilal Ahmed",
      email: "bilal@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    const { response, payload } = await mcpRequest<
      ToolCallResult<{
        companyId: string;
        normalForm: string;
        tables: Array<{ name: string; primaryKey: string[]; rowCount: number }>;
        designNotes: string[];
      }>
    >(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      user.accessToken,
    );

    expect(response.status).toBe(200);
    expect(payload.result?.isError).toBeFalsy();
    const structured = payload.result?.structuredContent;
    expect(structured?.companyId).toBe(user.orgId);
    expect(structured?.normalForm).toBe("3NF");
    expect(structured?.tables.map((t) => t.name)).toEqual([...NORMALIZED_TABLES]);
    expect(structured?.tables[0]?.primaryKey).toEqual(["org_id", "customer_id"]);
    expect(structured?.tables[4]?.primaryKey).toEqual([
      "org_id",
      "order_id",
      "line_number",
    ]);
    expect(
      structured?.designNotes.some((n) => n.includes("order_items.unit_price")),
    ).toBe(true);

    const countQuery = recorded.find(
      (entry) => entry.sql === DESCRIBE_SCHEMA_COUNTS_SQL,
    );
    expect(countQuery?.params).toEqual([user.orgId]);
  });

  it("executes all 10 named business questions scoped strictly to caller.orgId", async () => {
    const { executor, recorded } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Sana Malik",
      email: "sana@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    for (const question of BUSINESS_QUESTIONS) {
      const beforeCount = recorded.length;
      const { response, payload } = await mcpRequest<
        ToolCallResult<{
          companyId: string;
          question: BusinessQuestion;
          rowCount: number;
          rows: Record<string, unknown>[];
        }>
      >(
        "tools/call",
        {
          name: "answer_business_question",
          arguments: { question, limit: 5 },
        },
        user.accessToken,
      );

      expect(response.status).toBe(200);
      expect(payload.result?.isError).toBeFalsy();
      expect(payload.result?.structuredContent?.companyId).toBe(user.orgId);
      expect(payload.result?.structuredContent?.question).toBe(question);
      expect(payload.result?.structuredContent?.rowCount).toBeGreaterThan(0);

      const lastQuery = recorded[beforeCount];
      expect(lastQuery?.params[0]).toBe(user.orgId);
      if (BUSINESS_QUESTION_QUERIES[question].usesLimit) {
        expect(lastQuery?.params[1]).toBe(5);
      }
    }
  });

  it("executes all 4 compare_designs scenarios and highlights anomalies", async () => {
    const { executor, recorded } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Omar Farooq",
      email: "omar@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    for (const scenario of COMPARE_SCENARIOS) {
      const beforeCount = recorded.length;
      const { response, payload } = await mcpRequest<
        ToolCallResult<{
          companyId: string;
          scenario: CompareScenario;
          anomalyType: string;
          flatDesign: { rowCount: number; rows: Record<string, unknown>[] };
          normalizedDesign: { rowCount: number; rows: Record<string, unknown>[] };
        }>
      >(
        "tools/call",
        {
          name: "compare_designs",
          arguments: { scenario },
        },
        user.accessToken,
      );

      expect(response.status).toBe(200);
      expect(payload.result?.isError).toBeFalsy();
      expect(payload.result?.structuredContent?.companyId).toBe(user.orgId);
      expect(payload.result?.structuredContent?.scenario).toBe(scenario);
      expect(payload.result?.structuredContent?.flatDesign.rowCount).toBeGreaterThan(0);
      expect(
        payload.result?.structuredContent?.normalizedDesign.rowCount,
      ).toBeGreaterThan(0);

      // Both flat and normalized queries must pass caller.orgId as $1.
      const slice = recorded.slice(beforeCount);
      expect(slice.length).toBe(2);
      expect(slice[0]?.params).toEqual([user.orgId]);
      expect(slice[1]?.params).toEqual([user.orgId]);
    }
  });

  it("rejects unrecognized arguments such as orgId or raw SQL via z.strictObject", async () => {
    const { executor, recorded } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Zara Khan",
      email: "zara@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    const injectedOrgCall = await mcpRequest<ToolCallResult>(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: {
          question: "top_products",
          orgId: "org_someone_else",
        },
      },
      user.accessToken,
    );
    expect(
      injectedOrgCall.payload.error || injectedOrgCall.payload.result?.isError,
    ).toBeTruthy();

    const rawSqlCall = await mcpRequest<ToolCallResult>(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: {
          question: "SELECT * FROM public.customers",
        },
      },
      user.accessToken,
    );
    expect(
      rawSqlCall.payload.error || rawSqlCall.payload.result?.isError,
    ).toBeTruthy();

    // No SQL query should ever have reached Neon.
    expect(recorded.length).toBe(0);
  });

  it("isolates Company A from Company B and shows a helpful seed note for unseeded companies", async () => {
    const companyA = await authenticateUserViaOAuth({
      name: "Company A Owner",
      email: "owner-a@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });
    const companyB = await authenticateUserViaOAuth({
      name: "Company B Owner",
      email: "owner-b@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });
    expect(companyA.orgId).not.toBe(companyB.orgId);

    const { executor } = createMockNeonExecutor({
      seededOrgIds: new Set([companyA.orgId]),
    });
    setTestSqlExecutorOverride(executor);

    const resA = await mcpRequest<
      ToolCallResult<{ rowCount: number; note?: string }>
    >(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "best_customers" } },
      companyA.accessToken,
    );
    expect(resA.payload.result?.structuredContent?.rowCount).toBeGreaterThan(0);

    const resB = await mcpRequest<
      ToolCallResult<{ rowCount: number; note?: string }>
    >(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "best_customers" } },
      companyB.accessToken,
    );
    expect(resB.payload.result?.isError).toBeFalsy();
    expect(resB.payload.result?.structuredContent?.rowCount).toBe(0);
    expect(resB.payload.result?.structuredContent?.note).toContain(
      `npm run db:seed-company -- ${companyB.orgId}`,
    );

    const schemaB = await mcpRequest<ToolCallResult<{ note?: string }>>(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      companyB.accessToken,
    );
    expect(schemaB.payload.result?.structuredContent?.note).toContain(
      `npm run db:seed-company -- ${companyB.orgId}`,
    );

    const compareB = await mcpRequest<ToolCallResult<{ note?: string }>>(
      "tools/call",
      {
        name: "compare_designs",
        arguments: { scenario: "price_drift_accuracy" },
      },
      companyB.accessToken,
    );
    expect(compareB.payload.result?.structuredContent?.note).toContain(
      `npm run db:seed-company -- ${companyB.orgId}`,
    );
  });

  it("binds the chosen company via /select-organization into every Neon SQL query", async () => {
    const first = await authenticateUserViaOAuth({
      name: "Multi Org Manager",
      email: "multi@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    const secondOrgId = "org_second_distributor";
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
      ).bind(secondOrgId, "Lahore Distributor Co", "lahore-distributor", now),
      env.AUTH_DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
      ).bind("mem_second_dist", secondOrgId, first.userId, "member", now),
    ]);

    const secondSession = await authenticateUserViaOAuth({
      name: "Multi Org Manager",
      email: "multi@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: secondOrgId,
    });
    expect(secondSession.orgId).toBe(secondOrgId);

    const { executor, recorded } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const call = await mcpRequest<ToolCallResult<{ companyId: string }>>(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "revenue_by_city" },
      },
      secondSession.accessToken,
    );
    expect(call.response.status).toBe(200);
    expect(call.payload.result?.isError).toBeFalsy();
    expect(call.payload.result?.structuredContent?.companyId).toBe(secondOrgId);
    expect(recorded[0]?.params).toEqual([secondOrgId]);
  });

  it("returns a clean recoverable error without leaking DATABASE_URL when Neon fails", async () => {
    const { executor } = createMockNeonExecutor({ failOnQuery: true });
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Error Test",
      email: "err@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    const { payload } = await mcpRequest<ToolCallResult>(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
      user.accessToken,
    );
    expect(payload.result?.isError).toBe(true);
    const errorText = payload.result?.content[0]?.text ?? "";
    expect(errorText).toContain("monthly_revenue");
    expect(errorText).not.toContain("postgresql://");
    expect(errorText).not.toContain("secret");
  });
});

describe("OAuth scope enforcement & live D1 role checks", () => {
  it("refuses tool calls when the token was granted without sales:read scope", async () => {
    const { executor, recorded } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const user = await authenticateUserViaOAuth({
      name: "Minimal Scope",
      email: "minimal@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
      scope: "openid profile email",
    });

    const { payload } = await mcpRequest<ToolCallResult>(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      user.accessToken,
    );
    expect(payload.result?.isError).toBe(true);
    expect(payload.result?.content[0]?.text).toContain("sales:read");
    expect(recorded.length).toBe(0);
  });

  it("enforces live D1 admin role and immediate removal revocation", async () => {
    const { executor } = createMockNeonExecutor();
    setTestSqlExecutorOverride(executor);

    const admin = await authenticateUserViaOAuth({
      name: "Admin User",
      email: "admin@stockroom-test.pk",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Creator starts as admin -> list_company_members succeeds.
    const okCall = await mcpRequest<
      ToolCallResult<{ companyId: string; count: number }>
    >(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      admin.accessToken,
    );
    expect(okCall.payload.result?.isError).toBeFalsy();
    expect(okCall.payload.result?.structuredContent?.companyId).toBe(admin.orgId);
    expect(okCall.payload.result?.structuredContent?.count).toBe(1);

    // Demote user to member in D1 -> next call is immediately forbidden.
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(admin.orgId, admin.userId)
      .run();

    const demotedCall = await mcpRequest<ToolCallResult>(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      admin.accessToken,
    );
    expect(demotedCall.payload.result?.isError).toBe(true);
    expect(demotedCall.payload.result?.content[0]?.text).toContain(
      "Admin role required",
    );

    // Remove user from the company in D1 -> /mcp itself returns HTTP 403.
    await env.AUTH_DB.prepare(
      `DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(admin.orgId, admin.userId)
      .run();

    const removedRes = await SELF.fetch(MCP_RESOURCE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    });
    expect(removedRes.status).toBe(403);
  });
});
