import { SELF, applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  forTenant,
  resolveHyperdriveBindingForTenant,
  setTestTenantTxOverride,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TenantTxRunner,
} from "../../src/db.js";
import {
  BUSINESS_QUESTION_QUERIES,
  COMPARE_SCENARIO_QUERIES,
  DESCRIBE_SCHEMA_COLUMNS_SQL,
  DESCRIBE_SCHEMA_CONSTRAINTS_SQL,
  DESCRIBE_SCHEMA_COUNTS_SQL,
  GET_COMPANY_SETTINGS_SQL,
  GET_ORDER_HEADER_SQL,
  GET_ORDER_ITEMS_SQL,
  LIST_CATALOG_PRODUCTS_SQL,
  LIST_CUSTOMERS_SQL,
  UPSERT_COMPANY_SETTINGS_SQL,
  validateBusinessQueryHasOrgFilter,
} from "../../src/sales.js";
import {
  assertValidTenantEnvelope,
  createTenantEnvelope,
  setTenantRouting,
  tenantCompanyObjectName,
  tenantKey,
  tenantObjectName,
  type TenantTier,
} from "../../src/tenant.js";

import {
  cosineSimilarity,
  deterministicEmbed,
  parsePgVector,
} from "../../src/embeddings.js";
import {
  DEACTIVATE_POLICY_PASSAGES_SQL,
  FIND_PRODUCTS_HYBRID_SQL,
  INSERT_POLICY_PASSAGE_SQL,
  SEARCH_SALES_POLICY_SQL,
  UPSERT_POLICY_DOCUMENT_SQL,
} from "../../src/retrieval.js";

const ORIGIN = "https://learn-mcp-step-17.example.workers.dev";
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
      client_name: "Tenancy Test Client",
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

let rpcCounter = 1000;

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

interface TieredOrder {
  orgId: string;
  orderId: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  orderDate: string;
  status: string;
  items: Array<{
    lineNumber: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
  }>;
}

interface TieredSettings {
  orgId: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  updatedAt: string;
}

interface RoutedCall {
  orgId: string;
  tier: TenantTier;
  databaseBinding: string;
  sql: string;
}

/**
 * Simulates two physically separated Postgres databases ("HYPERDRIVE" shared vs.
 * "HYPERDRIVE_ENTERPRISE" dedicated) with forced RLS per transaction.
 */
function createTieredRouterMock(config: {
  sharedOrgId: string;
  dedicatedOrgId: string;
}) {
  const sharedOrders: TieredOrder[] = [
    {
      orgId: config.sharedOrgId,
      orderId: "ord_shared_001",
      customerId: "cust_shared_1",
      customerName: "Sindh Mini Mart",
      customerCity: "Karachi",
      orderDate: "2026-02-10",
      status: "completed",
      items: [
        {
          lineNumber: 1,
          productId: "prod_shared_tea",
          productName: "Assam Black Tea",
          quantity: 4,
          unitPrice: 80,
        },
      ],
    },
  ];

  const dedicatedOrders: TieredOrder[] = [
    {
      orgId: config.dedicatedOrgId,
      orderId: "ord_enterprise_999",
      customerId: "cust_ent_1",
      customerName: "Apex National Retail",
      customerCity: "Islamabad",
      orderDate: "2026-02-15",
      status: "shipped",
      items: [
        {
          lineNumber: 1,
          productId: "prod_ent_rice",
          productName: "Aged Basmati 25kg",
          quantity: 10,
          unitPrice: 50,
        },
      ],
    },
  ];

  const sharedSettings = new Map<string, TieredSettings>();
  const dedicatedSettings = new Map<string, TieredSettings>();
  const routedCalls: RoutedCall[] = [];

  interface TieredPolicyDoc {
    orgId: string;
    documentId: string;
    title: string;
    currentVersion: number;
  }
  interface TieredPolicyPassage {
    orgId: string;
    documentId: string;
    version: number;
    line: number;
    content: string;
    isActive: boolean;
    embedding: number[];
  }
  interface TieredProduct {
    orgId: string;
    productId: string;
    sku: string;
    name: string;
    categoryName: string;
    catalogPrice: number;
    description: string;
    embedding: number[];
  }

  const sharedPolicyDocs: TieredPolicyDoc[] = [
    {
      orgId: config.sharedOrgId,
      documentId: "discounts.md",
      title: "Alpha Distributors Discounts",
      currentVersion: 1,
    },
  ];
  const sharedPolicyPassages: TieredPolicyPassage[] = [
    {
      orgId: config.sharedOrgId,
      documentId: "discounts.md",
      version: 1,
      line: 4,
      content:
        "2. Discounts between 11% and 15% for new customers or bulk pallet orders require written regional manager sign-off.",
      isActive: true,
      embedding: deterministicEmbed(
        "2. Discounts between 11% and 15% for new customers or bulk pallet orders require written regional manager sign-off.",
      ),
    },
  ];
  const dedicatedPolicyDocs: TieredPolicyDoc[] = [
    {
      orgId: config.dedicatedOrgId,
      documentId: "discounts.md",
      title: "Beta Retail Discounts",
      currentVersion: 1,
    },
  ];
  const dedicatedPolicyPassages: TieredPolicyPassage[] = [
    {
      orgId: config.dedicatedOrgId,
      documentId: "discounts.md",
      version: 1,
      line: 5,
      content:
        "3. Beta Retail strictly caps all customer and seasonal discounts at 8% maximum; 10% or 15% discounts are never permitted.",
      isActive: true,
      embedding: deterministicEmbed(
        "3. Beta Retail strictly caps all customer and seasonal discounts at 8% maximum; 10% or 15% discounts are never permitted.",
      ),
    },
  ];

  const sharedProducts: TieredProduct[] = [
    {
      orgId: config.sharedOrgId,
      productId: "prod_shared_vaccine_cooler",
      sku: "SKU-SHARED-COLD",
      name: "Insulated Cold-Chain Vaccine Carrier",
      categoryName: "Cold Storage",
      catalogPrice: 120,
      description:
        "Insulated cold-storage carrier box for keeping vaccines chilled between 2C and 8C.",
      embedding: deterministicEmbed(
        "Insulated Cold-Chain Vaccine Carrier: Insulated cold-storage carrier box for keeping vaccines chilled between 2C and 8C.",
      ),
    },
  ];
  const dedicatedProducts: TieredProduct[] = [
    {
      orgId: config.dedicatedOrgId,
      productId: "prod_ent_rice_secret",
      sku: "SKU-ENT-RICE",
      name: "Enterprise Exclusive Jasmine Rice Pallet",
      categoryName: "Enterprise Staples",
      catalogPrice: 450,
      description:
        "Enterprise-only wholesale jasmine rice pallet stored in dedicated warehouse.",
      embedding: deterministicEmbed(
        "Enterprise Exclusive Jasmine Rice Pallet: Enterprise-only wholesale jasmine rice pallet stored in dedicated warehouse.",
      ),
    },
  ];

  const runner: TenantTxRunner = async <T>(
    orgId: string,
    fn: (tx: SqlExecutor) => Promise<T>,
    routing: { tier: TenantTier; databaseBinding: string } = {
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    },
  ): Promise<T> => {
    const isDedicated = routing.databaseBinding === "HYPERDRIVE_ENTERPRISE";
    const orderStore = isDedicated ? dedicatedOrders : sharedOrders;
    const settingsStore = isDedicated ? dedicatedSettings : sharedSettings;
    const policyDocStore = isDedicated ? dedicatedPolicyDocs : sharedPolicyDocs;
    const policyPassageStore = isDedicated
      ? dedicatedPolicyPassages
      : sharedPolicyPassages;
    const productStore = isDedicated ? dedicatedProducts : sharedProducts;

    const tx: SqlExecutor = {
      async query<TRow extends SqlRow = SqlRow>(
        sql: string,
        params: readonly SqlParam[] = [],
      ): Promise<TRow[]> {
        routedCalls.push({
          orgId,
          tier: routing.tier,
          databaseBinding: routing.databaseBinding,
          sql,
        });

        // Forced RLS visibility: only rows where row.orgId === active tx orgId.
        const visibleOrders = orderStore.filter((o) => o.orgId === orgId);

        if (sql === DESCRIBE_SCHEMA_COLUMNS_SQL) {
          return [
            {
              table_name: "orders",
              column_name: "org_id",
              data_type: "text",
              is_nullable: "NO",
              column_default: null,
            },
          ] as unknown as TRow[];
        }

        if (sql === DESCRIBE_SCHEMA_CONSTRAINTS_SQL) {
          return [
            {
              table_name: "orders",
              constraint_name: "orders_pkey",
              constraint_type: "PRIMARY KEY",
              column_name: "org_id",
              ordinal_position: 1,
              referenced_table: null,
              referenced_column: null,
            },
          ] as unknown as TRow[];
        }

        if (sql === DESCRIBE_SCHEMA_COUNTS_SQL) {
          const targetOrg = String(params[0]);
          const count = visibleOrders.filter((o) => o.orgId === targetOrg).length;
          return [
            { table_name: "customers", row_count: count },
            { table_name: "categories", row_count: count },
            { table_name: "products", row_count: count },
            { table_name: "orders", row_count: count },
            { table_name: "order_items", row_count: count },
          ] as unknown as TRow[];
        }

        if (sql === BUSINESS_QUESTION_QUERIES.top_products.sql) {
          const targetOrg = String(params[0]);
          return visibleOrders
            .filter((o) => o.orgId === targetOrg)
            .flatMap((o) =>
              o.items.map((item) => ({
                product_id: item.productId,
                sku: item.productId.toUpperCase(),
                product_name: item.productName,
                category_name: isDedicated ? "Enterprise Staples" : "Beverages",
                current_catalog_price: item.unitPrice,
                units_sold: item.quantity,
                revenue: item.quantity * item.unitPrice,
              })),
            ) as unknown as TRow[];
        }

        if (sql === BUSINESS_QUESTION_QUERIES.monthly_revenue.sql) {
          const targetOrg = String(params[0]);
          return visibleOrders
            .filter((o) => o.orgId === targetOrg)
            .map((o) => ({
              month: o.orderDate.slice(0, 7),
              order_count: 1,
              units_sold: o.items.reduce((s, i) => s + i.quantity, 0),
              revenue: o.items.reduce((s, i) => s + i.quantity * i.unitPrice, 0),
            })) as unknown as TRow[];
        }

        if (
          sql === COMPARE_SCENARIO_QUERIES.customer_city_conflicts.flatSql ||
          sql === COMPARE_SCENARIO_QUERIES.customer_city_conflicts.normalizedSql
        ) {
          const targetOrg = String(params[0]);
          return visibleOrders
            .filter((o) => o.orgId === targetOrg)
            .map((o) => ({
              customer_id: o.customerId,
              customer_name: o.customerName,
              canonical_city: o.customerCity,
              order_count: 1,
            })) as unknown as TRow[];
        }

        if (sql === GET_ORDER_HEADER_SQL) {
          const targetOrg = String(params[0]);
          const orderId = String(params[1]);
          const match = visibleOrders.find(
            (o) => o.orgId === targetOrg && o.orderId === orderId,
          );
          if (!match) return [];
          return [
            {
              order_id: match.orderId,
              order_date: match.orderDate,
              status: match.status,
              customer_id: match.customerId,
              customer_name: match.customerName,
              customer_city: match.customerCity,
            } as unknown as TRow,
          ];
        }

        if (sql === GET_ORDER_ITEMS_SQL) {
          const targetOrg = String(params[0]);
          const orderId = String(params[1]);
          const match = visibleOrders.find(
            (o) => o.orgId === targetOrg && o.orderId === orderId,
          );
          if (!match) return [];
          return match.items.map((item) => ({
            line_number: item.lineNumber,
            product_id: item.productId,
            product_name: item.productName,
            quantity: item.quantity,
            unit_price: item.unitPrice,
          })) as unknown as TRow[];
        }

        if (sql === GET_COMPANY_SETTINGS_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) return [];
          const row = settingsStore.get(targetOrg);
          if (!row) return [];
          return [
            {
              currency: row.currency,
              fiscal_year_start_month: row.fiscalYearStartMonth,
              sales_threshold: row.salesThreshold,
              updated_at: row.updatedAt,
            } as unknown as TRow,
          ];
        }

        if (sql === UPSERT_COMPANY_SETTINGS_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) {
            throw new Error(
              "new row violates row-level security policy for table company_settings",
            );
          }
          const saved: TieredSettings = {
            orgId: targetOrg,
            currency: String(params[1]),
            fiscalYearStartMonth: Number(params[2]),
            salesThreshold: Number(params[3]),
            updatedAt: "2026-12-05T17:00:00.000Z",
          };
          settingsStore.set(targetOrg, saved);
          return [
            {
              currency: saved.currency,
              fiscal_year_start_month: saved.fiscalYearStartMonth,
              sales_threshold: saved.salesThreshold,
              updated_at: saved.updatedAt,
            } as unknown as TRow,
          ];
        }

        if (sql.includes("FROM public.orders AS o")) {
          const targetOrg = String(params[0]);
          return visibleOrders
            .filter((o) => o.orgId === targetOrg)
            .map((o) => ({
              order_id: o.orderId,
              order_date: o.orderDate,
              status: o.status,
              customer_id: o.customerId,
              customer_name: o.customerName,
              customer_city: o.customerCity,
              line_count: o.items.length,
              order_total: o.items.reduce(
                (sum, i) => sum + i.quantity * i.unitPrice,
                0,
              ),
            })) as unknown as TRow[];
        }

        if (sql === LIST_CUSTOMERS_SQL) {
          const targetOrg = String(params[0]);
          const limitPlusOne = Number(params[1] ?? 51);
          const seen = new Map<string, { customerId: string; name: string; city: string }>();
          for (const o of visibleOrders) {
            if (o.orgId === targetOrg && !seen.has(o.customerId)) {
              seen.set(o.customerId, {
                customerId: o.customerId,
                name: o.customerName,
                city: o.customerCity,
              });
            }
          }
          return [...seen.values()].slice(0, limitPlusOne).map((c) => ({
            customer_id: c.customerId,
            name: c.name,
            email: `${c.customerId}@tenant.test`,
            city: c.city,
          })) as unknown as TRow[];
        }

        if (sql === LIST_CATALOG_PRODUCTS_SQL) {
          const targetOrg = String(params[0]);
          const limit = Number(params[1] ?? 100);
          return productStore
            .filter((p) => p.orgId === orgId && p.orgId === targetOrg)
            .slice(0, limit)
            .map((p) => ({
              product_id: p.productId,
              sku: p.sku,
              name: p.name,
              category_name: p.categoryName,
              catalog_price: p.catalogPrice,
            })) as unknown as TRow[];
        }

        if (sql.includes("FROM public.customers")) {
          const targetOrg = String(params[0]);
          const custId = String(params[1]);
          const found = visibleOrders.find(
            (o) => o.orgId === targetOrg && o.customerId === custId,
          );
          return found
            ? ([
                {
                  customer_id: found.customerId,
                  name: found.customerName,
                },
              ] as unknown as TRow[])
            : [];
        }

        if (sql.includes("SELECT order_id FROM public.orders")) {
          // Simulates a query missing WHERE org_id = $1 inside forced RLS:
          // only visibleOrders (caller's orgId) are ever visible.
          return visibleOrders.map((o) => ({
            order_id: o.orderId,
          })) as unknown as TRow[];
        }

        if (sql === SEARCH_SALES_POLICY_SQL) {
          const targetOrg = String(params[0]);
          const queryVec = parsePgVector(String(params[1] ?? ""));
          const topK = Number(params[2] ?? 3);
          return policyPassageStore
            .filter((p) => p.orgId === orgId && p.orgId === targetOrg && p.isActive)
            .map((p) => {
              const doc = policyDocStore.find(
                (d) => d.orgId === p.orgId && d.documentId === p.documentId,
              );
              return {
                document_id: p.documentId,
                title: doc?.title ?? p.documentId,
                line: p.line,
                content: p.content,
                similarity: cosineSimilarity(queryVec, p.embedding),
              };
            })
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, topK) as unknown as TRow[];
        }

        if (sql === FIND_PRODUCTS_HYBRID_SQL) {
          const targetOrg = String(params[0]);
          const queryVec = parsePgVector(String(params[1] ?? ""));
          const rawQuery = String(params[2] ?? "").trim();
          const topK = Number(params[3] ?? 5);
          const upperQ = rawQuery.toUpperCase();
          return productStore
            .filter((p) => p.orgId === orgId && p.orgId === targetOrg)
            .map((p) => {
              const vecSim = cosineSimilarity(queryVec, p.embedding);
              const skuBonus =
                p.sku.toUpperCase() === upperQ || p.productId.toUpperCase() === upperQ
                  ? 1.0
                  : 0.0;
              return {
                product_id: p.productId,
                sku: p.sku,
                name: p.name,
                category_name: p.categoryName,
                catalog_price: p.catalogPrice,
                description: p.description,
                vector_similarity: vecSim,
                fts_score: skuBonus,
                hybrid_score: Math.max(0, vecSim) * 0.65 + skuBonus,
              };
            })
            .sort((a, b) => b.hybrid_score - a.hybrid_score)
            .slice(0, topK) as unknown as TRow[];
        }

        if (sql === DEACTIVATE_POLICY_PASSAGES_SQL) {
          const targetOrg = String(params[0]);
          const docId = String(params[1] ?? "");
          for (const p of policyPassageStore) {
            if (p.orgId === orgId && p.orgId === targetOrg && p.documentId === docId) {
              p.isActive = false;
            }
          }
          return [];
        }

        if (sql === UPSERT_POLICY_DOCUMENT_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) {
            throw new Error(
              "new row violates row-level security policy for table policy_documents",
            );
          }
          const docId = String(params[1] ?? "");
          const title = String(params[2] ?? "");
          const existing = policyDocStore.find(
            (d) => d.orgId === targetOrg && d.documentId === docId,
          );
          if (existing) {
            existing.title = title;
            existing.currentVersion += 1;
            return [{ current_version: existing.currentVersion }] as unknown as TRow[];
          }
          policyDocStore.push({
            orgId: targetOrg,
            documentId: docId,
            title,
            currentVersion: 1,
          });
          return [{ current_version: 1 }] as unknown as TRow[];
        }

        if (sql === INSERT_POLICY_PASSAGE_SQL) {
          const targetOrg = String(params[0]);
          if (targetOrg !== orgId) {
            throw new Error(
              "new row violates row-level security policy for table policy_passages",
            );
          }
          policyPassageStore.push({
            orgId: targetOrg,
            documentId: String(params[1] ?? ""),
            version: Number(params[2] ?? 1),
            line: Number(params[3] ?? 1),
            content: String(params[4] ?? ""),
            isActive: true,
            embedding: parsePgVector(String(params[5] ?? "")),
          });
          return [];
        }

        return [];
      },
    };

    return fn(tx);
  };

  return { runner, routedCalls };
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
});

afterEach(() => {
  setTestTenantTxOverride(null);
});

describe("Tenant helpers & Hyperdrive tier router unit invariants", () => {
  it("builds tenantKey, tenantObjectName, and TenantEnvelope safely and fails closed on bad segments", () => {
    const ctx = { orgId: "org_alpha_1", userId: "user_123" };
    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha_1:settings");
    expect(tenantKey(ctx, "cache", "summary")).toBe(
      "org:org_alpha_1:cache:summary",
    );
    expect(tenantObjectName(ctx)).toBe("org:org_alpha_1:user:user_123");
    expect(tenantObjectName(ctx, "draft")).toBe(
      "org:org_alpha_1:user:user_123:draft",
    );
    expect(tenantCompanyObjectName(ctx, "rate-limit")).toBe(
      "org:org_alpha_1:rate-limit",
    );

    const envelope = createTenantEnvelope(ctx, "req_abc");
    expect(assertValidTenantEnvelope(envelope)).toEqual({
      orgId: "org_alpha_1",
      userId: "user_123",
      requestId: "req_abc",
    });

    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/orgId/i);
    expect(() => tenantKey({ orgId: "org:evil" }, "settings")).toThrow(
      /delimiter/i,
    );
    expect(() => tenantKey(ctx)).toThrow(/at least one/i);
    expect(() => tenantObjectName({ orgId: "org_1", userId: " " })).toThrow(
      /userId/i,
    );
  });

  it("routes shared vs. dedicated Hyperdrive bindings and blocks dedicated tenants from shared binding", () => {
    const fakeEnv = {
      HYPERDRIVE: {
        connectionString: "postgresql://stockroom_app:pw@shared.neon.local/neondb",
      },
      HYPERDRIVE_ENTERPRISE: {
        connectionString:
          "postgresql://stockroom_app:pw@enterprise.neon.local/neondb",
      },
    };

    expect(
      resolveHyperdriveBindingForTenant(fakeEnv, {
        tier: "shared",
        databaseBinding: "HYPERDRIVE",
      }),
    ).toMatchObject({ bindingName: "HYPERDRIVE" });

    expect(
      resolveHyperdriveBindingForTenant(fakeEnv, {
        tier: "dedicated",
        databaseBinding: "HYPERDRIVE_ENTERPRISE",
      }),
    ).toMatchObject({ bindingName: "HYPERDRIVE_ENTERPRISE" });

    expect(() =>
      resolveHyperdriveBindingForTenant(fakeEnv, {
        tier: "dedicated",
        databaseBinding: "HYPERDRIVE",
      }),
    ).toThrow(/shared Hyperdrive binding/i);

    expect(() =>
      resolveHyperdriveBindingForTenant(fakeEnv, {
        tier: "shared",
        databaseBinding: "HYPERDRIVE_ENTERPRISE",
      }),
    ).toThrow(/Shared tenant must route through the shared Hyperdrive binding/i);
  });

  it("rejects mismatched tier/binding pairs in setTenantRouting", async () => {
    await expect(
      setTenantRouting(env.AUTH_DB, "org_bad_shared", "shared", "HYPERDRIVE_ENTERPRISE"),
    ).rejects.toThrow(/shared tier must use/i);
    await expect(
      setTenantRouting(env.AUTH_DB, "org_bad_dedicated", "dedicated", "HYPERDRIVE"),
    ).rejects.toThrow(/dedicated tier cannot share/i);
  });
});

describe("Cross-tenant isolation suite (shared tier vs. dedicated tier)", () => {
  it("isolates Company A (shared) from Company B (dedicated) across tools, resources, prompts, KV, switching, and removal", async () => {
    const companyAUser = await authenticateUserViaOAuth({
      name: "Shared Admin",
      email: "shared-admin@distributor.test",
      password: "StrongPassword!123",
      mode: "signup",
    });

    const companyBUser = await authenticateUserViaOAuth({
      name: "Enterprise Admin",
      email: "ent-admin@retailer.test",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Promote Company B to the dedicated enterprise tier in D1 `tenants`.
    await setTenantRouting(
      env.AUTH_DB,
      companyBUser.orgId,
      "dedicated",
      "HYPERDRIVE_ENTERPRISE",
    );

    const { runner, routedCalls } = createTieredRouterMock({
      sharedOrgId: companyAUser.orgId,
      dedicatedOrgId: companyBUser.orgId,
    });
    setTestTenantTxOverride(runner);

    // 1. Verify Company A routes to HYPERDRIVE (shared) and Company B routes to HYPERDRIVE_ENTERPRISE (dedicated).
    const ordersA = await mcpCall<
      ToolCallResult<{ companyId: string; orders: Array<{ orderId: string }> }>
    >(
      "tools/call",
      { name: "list_orders", arguments: {} },
      companyAUser.accessToken,
    );
    expect(ordersA.payload.result?.isError).toBeFalsy();
    expect(
      ordersA.payload.result?.structuredContent?.orders.map((o) => o.orderId),
    ).toEqual(["ord_shared_001"]);

    const ordersB = await mcpCall<
      ToolCallResult<{ companyId: string; orders: Array<{ orderId: string }> }>
    >(
      "tools/call",
      { name: "list_orders", arguments: {} },
      companyBUser.accessToken,
    );
    expect(ordersB.payload.result?.isError).toBeFalsy();
    expect(
      ordersB.payload.result?.structuredContent?.orders.map((o) => o.orderId),
    ).toEqual(["ord_enterprise_999"]);

    expect(
      routedCalls.some(
        (c) =>
          c.orgId === companyAUser.orgId &&
          c.tier === "shared" &&
          c.databaseBinding === "HYPERDRIVE",
      ),
    ).toBe(true);
    expect(
      routedCalls.some(
        (c) =>
          c.orgId === companyBUser.orgId &&
          c.tier === "dedicated" &&
          c.databaseBinding === "HYPERDRIVE_ENTERPRISE",
      ),
    ).toBe(true);

    // Every remaining sales & org tool enforces tenant isolation across shared vs. dedicated.
    const schemaA = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      companyAUser.accessToken,
    );
    expect(schemaA.payload.result?.isError).toBeFalsy();
    expect(schemaA.payload.result?.content[0]?.text).toContain(
      "Shared Admin's Company",
    );

    const topA = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "top_products", limit: 5 },
      },
      companyAUser.accessToken,
    );
    expect(topA.payload.result?.content[0]?.text).toContain("Assam Black Tea");
    expect(topA.payload.result?.content[0]?.text).not.toContain(
      "Aged Basmati 25kg",
    );

    const compareB = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "compare_designs",
        arguments: { scenario: "customer_city_conflicts" },
      },
      companyBUser.accessToken,
    );
    expect(compareB.payload.result?.content[0]?.text).toContain(
      "Apex National Retail",
    );
    expect(compareB.payload.result?.content[0]?.text).not.toContain(
      "Sindh Mini Mart",
    );

    const summaryA = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "get_sales_summary", arguments: { groupBy: "month", limit: 5 } },
      companyAUser.accessToken,
    );
    expect(summaryA.payload.result?.content[0]?.text).toContain("320");
    expect(summaryA.payload.result?.content[0]?.text).not.toContain("500");

    const membersA = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      companyAUser.accessToken,
    );
    expect(membersA.payload.result?.isError).toBeFalsy();
    expect(membersA.payload.result?.content[0]?.text).toContain(
      "shared-admin@distributor.test",
    );
    expect(membersA.payload.result?.content[0]?.text).not.toContain(
      "ent-admin@retailer.test",
    );

    // 2. Guessed order IDs & cross-tenant order/customer IDs fail identically.
    const guessedCrossOrder = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "get_order", arguments: { orderId: "ord_enterprise_999" } },
      companyAUser.accessToken,
    );
    expect(guessedCrossOrder.payload.result?.isError).toBe(true);

    const missingOrder = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "get_order", arguments: { orderId: "ord_does_not_exist" } },
      companyAUser.accessToken,
    );
    expect(missingOrder.payload.result?.isError).toBe(true);
    expect(
      guessedCrossOrder.payload.result?.content[0]?.text.replace(
        "ord_enterprise_999",
        "<ID>",
      ),
    ).toBe(
      missingOrder.payload.result?.content[0]?.text.replace(
        "ord_does_not_exist",
        "<ID>",
      ),
    );

    const crossCustomerOrder = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_ent_1",
          items: [{ productId: "prod_shared_tea", quantity: 1 }],
        },
      },
      companyAUser.accessToken,
    );
    expect(crossCustomerOrder.payload.result?.isError).toBe(true);
    expect(crossCustomerOrder.payload.result?.content[0]?.text).toContain(
      "was not found for your company",
    );

    // 3. Cross-tenant resource URIs and prompt arguments fail closed.
    const crossResource = await mcpCall(
      "resources/read",
      { uri: "stockroom://orders/ord_enterprise_999" },
      companyAUser.accessToken,
    );
    expect(crossResource.payload.error).toBeDefined();

    const ownResource = await mcpCall<{
      contents: Array<{ uri: string; text: string }>;
    }>(
      "resources/read",
      { uri: "stockroom://orders/ord_shared_001" },
      companyAUser.accessToken,
    );
    expect(ownResource.payload.error).toBeUndefined();
    expect(ownResource.payload.result?.contents[0]?.text).toContain(
      "ord_shared_001",
    );

    const ownPrompt = await mcpCall<{
      messages: Array<{ content: { text: string } }>;
    }>(
      "prompts/get",
      { name: "sales_briefing", arguments: { focus: "orders" } },
      companyAUser.accessToken,
    );
    expect(ownPrompt.payload.error).toBeUndefined();
    expect(ownPrompt.payload.result?.messages[0]?.content.text).toContain(
      "Shared Admin's Company",
    );

    const badPromptArgs = await mcpCall(
      "prompts/get",
      {
        name: "sales_briefing",
        arguments: { focus: "orders", orgId: companyBUser.orgId },
      },
      companyAUser.accessToken,
    );
    expect(badPromptArgs.payload.error).toBeDefined();

    // 4. Reject any tool argument passing orgId / org_id / userId / user_id (z.strictObject).
    for (const [toolName, badArgs] of [
      ["list_orders", { orgId: companyBUser.orgId }],
      ["list_orders", { org_id: companyBUser.orgId }],
      ["get_company_settings", { userId: companyBUser.userId }],
      [
        "invite_member",
        {
          email: "x@example.test",
          role: "member",
          user_id: companyBUser.userId,
        },
      ],
    ] as const) {
      const rejected = await mcpCall<ToolCallResult>(
        "tools/call",
        { name: toolName, arguments: badArgs },
        companyAUser.accessToken,
      );
      expect(
        rejected.payload.error !== undefined ||
          rejected.payload.result?.isError === true,
      ).toBe(true);
    }

    // 5. KV cache isolation: settings cached under org:<orgId>:settings never leak across tenants.
    const updateB = await mcpCall<
      ToolCallResult<{ companyId: string; currency: string; cacheKey: string }>
    >(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "PKR",
          fiscalYearStartMonth: 7,
          salesThreshold: 5000,
        },
      },
      companyBUser.accessToken,
    );
    expect(updateB.payload.result?.isError).toBeFalsy();
    expect(updateB.payload.result?.structuredContent?.cacheKey).toBe(
      `org:${companyBUser.orgId}:settings`,
    );

    const readB1 = await mcpCall<
      ToolCallResult<{ currency: string; cacheHit: boolean; cacheKey: string }>
    >(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      companyBUser.accessToken,
    );
    expect(readB1.payload.result?.structuredContent?.currency).toBe("PKR");
    expect(readB1.payload.result?.structuredContent?.cacheHit).toBe(false);

    const readB2 = await mcpCall<
      ToolCallResult<{ currency: string; cacheHit: boolean; cacheKey: string }>
    >(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      companyBUser.accessToken,
    );
    expect(readB2.payload.result?.structuredContent?.currency).toBe("PKR");
    expect(readB2.payload.result?.structuredContent?.cacheHit).toBe(true);

    // Company A still sees its own default USD settings and never reads Company B's KV key.
    const readA = await mcpCall<
      ToolCallResult<{ currency: string; cacheHit: boolean; cacheKey: string }>
    >(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      companyAUser.accessToken,
    );
    expect(readA.payload.result?.structuredContent?.currency).toBe("USD");
    expect(readA.payload.result?.structuredContent?.cacheKey).toBe(
      `org:${companyAUser.orgId}:settings`,
    );

    // Updating Company A clears only Company A's KV key; Company B's KV cache stays warm.
    await mcpCall(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "EUR",
          fiscalYearStartMonth: 1,
          salesThreshold: 2500,
        },
      },
      companyAUser.accessToken,
    );
    expect(
      await env.TENANT_KV.get(`org:${companyAUser.orgId}:settings`),
    ).toBeNull();
    const rawKvB = await env.TENANT_KV.get<{ currency: string }>(
      `org:${companyBUser.orgId}:settings`,
      "json",
    );
    expect(rawKvB?.currency).toBe("PKR");

    const settingsResA = await mcpCall<{
      contents: Array<{ uri: string; text: string }>;
    }>(
      "resources/read",
      { uri: "stockroom://company/settings" },
      companyAUser.accessToken,
    );
    expect(settingsResA.payload.error).toBeUndefined();
    expect(settingsResA.payload.result?.contents[0]?.text).toContain("EUR");
    expect(settingsResA.payload.result?.contents[0]?.text).not.toContain("PKR");

    const settingsResB = await mcpCall<{
      contents: Array<{ uri: string; text: string }>;
    }>(
      "resources/read",
      { uri: "stockroom://company/settings" },
      companyBUser.accessToken,
    );
    expect(settingsResB.payload.error).toBeUndefined();
    expect(settingsResB.payload.result?.contents[0]?.text).toContain("PKR");
    expect(settingsResB.payload.result?.contents[0]?.text).not.toContain("EUR");

    const readB3 = await mcpCall<
      ToolCallResult<{ currency: string; cacheHit: boolean }>
    >(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      companyBUser.accessToken,
    );
    expect(readB3.payload.result?.structuredContent?.currency).toBe("PKR");
    expect(readB3.payload.result?.structuredContent?.cacheHit).toBe(true);

    // 6. Planted bug: query with WHERE org_id = $1 removed is caught by static check AND still blocked by RLS.
    const plantedBugSql =
      "SELECT order_id FROM public.orders ORDER BY order_date DESC;";
    expect(() =>
      validateBusinessQueryHasOrgFilter({
        name: "planted_missing_where",
        sql: plantedBugSql,
      }),
    ).toThrow(/missing an explicit org_id = \$1/i);

    const rlsBlockedRows = await forTenant(
      {},
      {
        orgId: companyAUser.orgId,
        tier: "shared",
        databaseBinding: "HYPERDRIVE",
      },
      (tx) => tx.query<{ order_id: string }>(plantedBugSql),
    );
    expect(rlsBlockedRows.map((r) => r.order_id)).toEqual(["ord_shared_001"]);

    // 7. Trying to switch to a company the user does not belong to fails.
    const unauthorizedSwitch = await SELF.fetch(
      `${ORIGIN}/api/auth/organization/set-active`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: ORIGIN,
          Cookie: companyAUser.cookieHeader,
        },
        body: JSON.stringify({ organizationId: companyBUser.orgId }),
      },
    );
    expect(unauthorizedSwitch.ok).toBe(false);

    // 8. Invitation -> verified email check -> member role limits -> immediate removal revocation.
    const inviteRes = await mcpCall<
      ToolCallResult<{ invitationId: string; acceptUrl: string }>
    >(
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: "teammate@retailer.test", role: "member" },
      },
      companyBUser.accessToken,
    );
    expect(inviteRes.payload.result?.isError).toBeFalsy();
    const invitationId =
      inviteRes.payload.result?.structuredContent?.invitationId ?? "";
    expect(invitationId).toBeTruthy();

    // Sign up teammate@retailer.test (starts unverified: emailVerified = 0).
    const teammatePersonal = await authenticateUserViaOAuth({
      name: "Teammate",
      email: "teammate@retailer.test",
      password: "StrongPassword!123",
      mode: "signup",
    });

    // Unverified user must be refused when trying to accept the invitation.
    const unverifiedAccept = await SELF.fetch(`${ORIGIN}/accept-invitation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: teammatePersonal.cookieHeader,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(unverifiedAccept.status).toBe(403);

    // Wrong verified user must also be refused.
    await env.AUTH_DB.prepare(
      `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`,
    )
      .bind(companyAUser.userId)
      .run();
    const wrongEmailAccept = await SELF.fetch(`${ORIGIN}/accept-invitation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: companyAUser.cookieHeader,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(wrongEmailAccept.status).toBe(403);

    // Verify teammate's email in D1 -> acceptance now succeeds.
    await env.AUTH_DB.prepare(
      `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`,
    )
      .bind(teammatePersonal.userId)
      .run();

    const acceptPageGet = await SELF.fetch(
      `${ORIGIN}/accept-invitation?id=${encodeURIComponent(invitationId)}`,
      { headers: { Cookie: teammatePersonal.cookieHeader } },
    );
    expect(acceptPageGet.status).toBe(200);

    // Cross-origin CSRF attempt on POST /accept-invitation is blocked with 403.
    const csrfAccept = await SELF.fetch(`${ORIGIN}/accept-invitation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: "https://evil.example",
        Cookie: teammatePersonal.cookieHeader,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(csrfAccept.status).toBe(403);

    const verifiedAccept = await SELF.fetch(`${ORIGIN}/accept-invitation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: teammatePersonal.cookieHeader,
      },
      body: JSON.stringify({ invitationId }),
    });
    expect(verifiedAccept.status).toBe(200);

    // Reconnect as teammate selecting Enterprise Company B.
    const teammateInB = await authenticateUserViaOAuth({
      name: "Teammate",
      email: "teammate@retailer.test",
      password: "StrongPassword!123",
      mode: "signin",
      selectOrgId: companyBUser.orgId,
    });
    expect(teammateInB.orgId).toBe(companyBUser.orgId);

    // list_my_companies lists both companies and explains reconnect-to-switch.
    const myCompanies = await mcpCall<
      ToolCallResult<{ count: number; activeCompanyId: string }>
    >(
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      teammateInB.accessToken,
    );
    expect(myCompanies.payload.result?.structuredContent?.count).toBe(2);
    expect(
      myCompanies.payload.result?.structuredContent?.activeCompanyId,
    ).toBe(companyBUser.orgId);

    // Live role promotion & demotion without re-issuing the token:
    // Promote teammate to admin in D1 -> list_company_members succeeds on existing token.
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'admin' WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(teammatePersonal.userId, companyBUser.orgId)
      .run();

    const promotedMembers = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      teammateInB.accessToken,
    );
    expect(promotedMembers.payload.result?.isError).toBeFalsy();

    // Demote teammate back to member in D1 -> same token is refused on ALL 4 admin tools.
    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`,
    )
      .bind(teammatePersonal.userId, companyBUser.orgId)
      .run();

    const memberUpdateRefused = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "USD",
          fiscalYearStartMonth: 1,
          salesThreshold: 100,
        },
      },
      teammateInB.accessToken,
    );
    expect(memberUpdateRefused.payload.result?.isError).toBe(true);
    expect(memberUpdateRefused.payload.result?.content[0]?.text).toContain(
      "Forbidden (403)",
    );

    const memberInviteRefused = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: "another@retailer.test", role: "member" },
      },
      teammateInB.accessToken,
    );
    expect(memberInviteRefused.payload.result?.isError).toBe(true);
    expect(memberInviteRefused.payload.result?.content[0]?.text).toContain(
      "Forbidden (403)",
    );

    const memberRemoveRefused = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "remove_member",
        arguments: { email: "ent-admin@retailer.test" },
      },
      teammateInB.accessToken,
    );
    expect(memberRemoveRefused.payload.result?.isError).toBe(true);
    expect(memberRemoveRefused.payload.result?.content[0]?.text).toContain(
      "Forbidden (403)",
    );

    const memberListMembersRefused = await mcpCall<ToolCallResult>(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      teammateInB.accessToken,
    );
    expect(memberListMembersRefused.payload.result?.isError).toBe(true);
    expect(
      memberListMembersRefused.payload.result?.content[0]?.text,
    ).toContain("Forbidden (403)");

    // Admin B removes teammate (with sealed confirmation) -> teammate loses access on their very next /mcp call.
    const removePrompt = await mcpCall<
      ToolCallResult<{
        confirmationRequired: boolean;
        confirmationToken: string;
        expectedConfirmation: string;
      }>
    >(
      "tools/call",
      {
        name: "remove_member",
        arguments: { email: "teammate@retailer.test" },
      },
      companyBUser.accessToken,
    );
    expect(removePrompt.payload.result?.structuredContent?.confirmationRequired).toBe(true);

    const removeRes = await mcpCall<ToolCallResult<{ removedEmail: string }>>(
      "tools/call",
      {
        name: "remove_member",
        arguments: {
          email: "teammate@retailer.test",
          confirmationToken:
            removePrompt.payload.result?.structuredContent?.confirmationToken,
          confirmationText:
            removePrompt.payload.result?.structuredContent?.expectedConfirmation,
        },
      },
      companyBUser.accessToken,
    );
    expect(removeRes.payload.result?.isError).toBeFalsy();
    expect(removeRes.payload.result?.structuredContent?.removedEmail).toBe(
      "teammate@retailer.test",
    );

    const afterRemoval = await mcpCall(
      "tools/call",
      { name: "list_orders", arguments: {} },
      teammateInB.accessToken,
    );
    expect(afterRemoval.response.status).toBe(403);
  }, 20_000);

  it("isolates search_sales_policy, find_products, and add_policy_document across Company A (shared) and Company B (dedicated)", async () => {
    const companyA = await authenticateUserViaOAuth({
      name: "Alpha Policy Lead",
      email: "alpha-policy@distributor.test",
      password: "StrongPassword!123",
      mode: "signup",
    });
    const companyB = await authenticateUserViaOAuth({
      name: "Beta Policy Lead",
      email: "beta-policy@retailer.test",
      password: "StrongPassword!123",
      mode: "signup",
    });

    await setTenantRouting(
      env.AUTH_DB,
      companyB.orgId,
      "dedicated",
      "HYPERDRIVE_ENTERPRISE",
    );

    const { runner } = createTieredRouterMock({
      sharedOrgId: companyA.orgId,
      dedicatedOrgId: companyB.orgId,
    });
    setTestTenantTxOverride(runner);

    // Same discount question returns each company's own discount policy and never crosses tenants.
    const policyA = await mcpCall<
      ToolCallResult<{
        abstained: boolean;
        passages: Array<{ documentId: string; line: number; content: string }>;
      }>
    >(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "Can I give a 15% discount to a new customer?" },
      },
      companyA.accessToken,
    );
    expect(policyA.payload.result?.isError).toBeFalsy();
    expect(policyA.payload.result?.structuredContent?.abstained).toBe(false);
    expect(JSON.stringify(policyA.payload.result)).toContain("11% and 15%");
    expect(JSON.stringify(policyA.payload.result)).not.toContain("Beta Retail");

    const policyB = await mcpCall<
      ToolCallResult<{
        abstained: boolean;
        passages: Array<{ documentId: string; line: number; content: string }>;
      }>
    >(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "Can I give a 15% discount to a new customer?" },
      },
      companyB.accessToken,
    );
    expect(policyB.payload.result?.isError).toBeFalsy();
    expect(policyB.payload.result?.structuredContent?.abstained).toBe(false);
    expect(JSON.stringify(policyB.payload.result)).toContain("8% maximum");
    expect(JSON.stringify(policyB.payload.result)).not.toContain("11% and 15%");

    // Product search in Company B never leaks Company A's vaccine carrier (even with exact SKU).
    const prodB = await mcpCall<
      ToolCallResult<{ products: Array<{ productId: string }> }>
    >(
      "tools/call",
      {
        name: "find_products",
        arguments: { query: "SKU-SHARED-COLD" },
      },
      companyB.accessToken,
    );
    expect(JSON.stringify(prodB.payload.result)).not.toContain(
      "prod_shared_vaccine_cooler",
    );

    // Company A admin updates discounts.md (with sealed confirmation) -> Company B's 8% cap stays untouched.
    const updateAPrompt = await mcpCall<
      ToolCallResult<{
        confirmationRequired: boolean;
        confirmationToken: string;
        expectedConfirmation: string;
      }>
    >(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "discounts.md",
          title: "Alpha Revised Discounts",
          content: "1. Alpha now allows 18% VIP partner discounts.\n",
        },
      },
      companyA.accessToken,
    );
    expect(updateAPrompt.payload.result?.structuredContent?.confirmationRequired).toBe(true);

    const updateA = await mcpCall<ToolCallResult<{ version: number }>>(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "discounts.md",
          title: "Alpha Revised Discounts",
          content: "1. Alpha now allows 18% VIP partner discounts.\n",
          confirmationToken:
            updateAPrompt.payload.result?.structuredContent?.confirmationToken,
          confirmationText:
            updateAPrompt.payload.result?.structuredContent?.expectedConfirmation,
        },
      },
      companyA.accessToken,
    );
    expect(updateA.payload.result?.isError).toBeFalsy();
    expect(updateA.payload.result?.structuredContent?.version).toBe(2);

    const verifyBAfterA = await mcpCall<ToolCallResult>(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "Can I give a 15% discount to a new customer?" },
      },
      companyB.accessToken,
    );
    expect(JSON.stringify(verifyBAfterA.payload.result)).toContain("8% maximum");
    expect(JSON.stringify(verifyBAfterA.payload.result)).not.toContain("18%");
  }, 20_000);

  it("isolates open_order_form and list_customers across Company A (shared) and Company B (dedicated)", async () => {
    const companyA = await authenticateUserViaOAuth({
      name: "Alpha Form User",
      email: "alpha-form@distributor.test",
      password: "StrongPassword!123",
      mode: "signup",
    });
    const companyB = await authenticateUserViaOAuth({
      name: "Beta Form User",
      email: "beta-form@retailer.test",
      password: "StrongPassword!123",
      mode: "signup",
    });

    await setTenantRouting(
      env.AUTH_DB,
      companyB.orgId,
      "dedicated",
      "HYPERDRIVE_ENTERPRISE",
    );

    const { runner, routedCalls } = createTieredRouterMock({
      sharedOrgId: companyA.orgId,
      dedicatedOrgId: companyB.orgId,
    });
    setTestTenantTxOverride(runner);

    const formA = await mcpCall<
      ToolCallResult<{
        companyId: string;
        customers: Array<{ customerId: string; name: string }>;
        products: Array<{ productId: string; sku: string }>;
      }>
    >(
      "tools/call",
      { name: "open_order_form", arguments: {} },
      companyA.accessToken,
    );
    expect(formA.payload.result?.isError).toBeFalsy();
    expect(formA.payload.result?.structuredContent?.companyId).toBe(companyA.orgId);
    expect(formA.payload.result?.structuredContent?.customers.map((c) => c.customerId)).toEqual([
      "cust_shared_1",
    ]);
    expect(formA.payload.result?.structuredContent?.products.map((p) => p.productId)).toEqual([
      "prod_shared_vaccine_cooler",
    ]);
    expect(JSON.stringify(formA.payload.result)).not.toContain("Apex National Retail");
    expect(JSON.stringify(formA.payload.result)).not.toContain("prod_ent_rice_secret");

    const formB = await mcpCall<
      ToolCallResult<{
        companyId: string;
        customers: Array<{ customerId: string; name: string }>;
        products: Array<{ productId: string; sku: string }>;
      }>
    >(
      "tools/call",
      { name: "open_order_form", arguments: {} },
      companyB.accessToken,
    );
    expect(formB.payload.result?.isError).toBeFalsy();
    expect(formB.payload.result?.structuredContent?.companyId).toBe(companyB.orgId);
    expect(formB.payload.result?.structuredContent?.customers.map((c) => c.customerId)).toEqual([
      "cust_ent_1",
    ]);
    expect(formB.payload.result?.structuredContent?.products.map((p) => p.productId)).toEqual([
      "prod_ent_rice_secret",
    ]);
    expect(JSON.stringify(formB.payload.result)).not.toContain("Sindh Mini Mart");
    expect(JSON.stringify(formB.payload.result)).not.toContain("prod_shared_vaccine_cooler");

    const custB = await mcpCall<
      ToolCallResult<{ customers: Array<{ customerId: string }> }>
    >(
      "tools/call",
      { name: "list_customers", arguments: {} },
      companyB.accessToken,
    );
    expect(custB.payload.result?.isError).toBeFalsy();
    expect(custB.payload.result?.structuredContent?.customers.map((c) => c.customerId)).toEqual([
      "cust_ent_1",
    ]);

    expect(
      routedCalls.some(
        (c) => c.orgId === companyA.orgId && c.databaseBinding === "HYPERDRIVE",
      ),
    ).toBe(true);
    expect(
      routedCalls.some(
        (c) =>
          c.orgId === companyB.orgId &&
          c.databaseBinding === "HYPERDRIVE_ENTERPRISE",
      ),
    ).toBe(true);
  }, 20_000);
});
