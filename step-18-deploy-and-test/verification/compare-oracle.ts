import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface OracleCheckResult {
  id: string;
  passed: boolean;
  expected: string;
  actual: string;
  note?: string;
}

interface McpToolResponse {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const MONEY_EPSILON = 0.005;

export function moneyMatches(actual: number, expected: number): boolean {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= MONEY_EPSILON;
}

function getMonthRow(
  structured: Record<string, unknown> | undefined,
  month: string,
): { revenue: number; orderCount: number } | null {
  const rows = Array.isArray(structured?.rows) ? structured.rows : [];
  const match = rows.find(
    (r): r is Record<string, unknown> =>
      typeof r === "object" &&
      r !== null &&
      String((r as Record<string, unknown>).bucket ?? (r as Record<string, unknown>).month ?? "") === month,
  );
  if (!match) return null;
  return {
    revenue: Number(match.revenue ?? match.total_revenue ?? NaN),
    orderCount: Number(match.orderCount ?? match.order_count ?? NaN),
  };
}

/**
 * Evaluates a structured MCP response against an expected oracle rule.
 * Used both against a live deployed `/mcp` server and in `--self-test` mode
 * with the intentional mismatch canary (`CANARY-FAIL`).
 */
export function evaluateOracleCase(
  caseId: string,
  response: McpToolResponse,
): OracleCheckResult {
  const sc = response.structuredContent;

  switch (caseId) {
    case "ORA-01": {
      const oct = getMonthRow(sc, "2025-10");
      const ok = Boolean(oct && moneyMatches(oct.revenue, 1853.0) && oct.orderCount === 3);
      return {
        id: caseId,
        passed: ok,
        expected: "revenue=1853.00, orderCount=3",
        actual: oct ? `revenue=${oct.revenue.toFixed(2)}, orderCount=${oct.orderCount}` : "missing 2025-10 row",
      };
    }
    case "ORA-02": {
      const aug = getMonthRow(sc, "2025-08");
      const ok = Boolean(aug && moneyMatches(aug.revenue, 1868.0) && aug.orderCount === 2);
      return {
        id: caseId,
        passed: ok,
        expected: "revenue=1868.00, orderCount=2",
        actual: aug ? `revenue=${aug.revenue.toFixed(2)}, orderCount=${aug.orderCount}` : "missing 2025-08 row",
      };
    }
    case "ORA-03": {
      const dec = getMonthRow(sc, "2025-12");
      const ok = Boolean(dec && moneyMatches(dec.revenue, 3892.0) && dec.orderCount === 5);
      return {
        id: caseId,
        passed: ok,
        expected: "revenue=3892.00, orderCount=5",
        actual: dec ? `revenue=${dec.revenue.toFixed(2)}, orderCount=${dec.orderCount}` : "missing 2025-12 row",
      };
    }
    case "ORA-04": {
      const rows = Array.isArray(sc?.rows) ? sc.rows : [];
      const top = rows[0] as Record<string, unknown> | undefined;
      const topId = String(top?.product_id ?? top?.productId ?? "");
      const rev = Number(top?.revenue ?? top?.total_revenue ?? NaN);
      const ok = topId === "prod_chai_bulk" && moneyMatches(rev, 6212.0);
      return {
        id: caseId,
        passed: ok,
        expected: "product=prod_chai_bulk, revenue=6212.00",
        actual: top ? `product=${topId}, revenue=${rev.toFixed(2)}` : "no rows",
      };
    }
    case "ORA-05": {
      const rows = Array.isArray(sc?.rows) ? sc.rows : [];
      const top = rows[0] as Record<string, unknown> | undefined;
      const topId = String(top?.customer_id ?? top?.customerId ?? "");
      const rev = Number(top?.revenue ?? top?.total_revenue ?? NaN);
      const ok = topId === "cust_001" && moneyMatches(rev, 6060.0);
      return {
        id: caseId,
        passed: ok,
        expected: "customer=cust_001, revenue=6060.00",
        actual: top ? `customer=${topId}, revenue=${rev.toFixed(2)}` : "no rows",
      };
    }
    case "ORA-06": {
      const orders = Array.isArray(sc?.orders) ? (sc.orders as Array<Record<string, unknown>>) : [];
      const ok =
        Number(sc?.count) === 1 &&
        orders.length === 1 &&
        orders[0]?.orderId === "ord_2025_032" &&
        moneyMatches(Number(orders[0]?.orderTotal), 648.0);
      return {
        id: caseId,
        passed: ok,
        expected: "count=1, orderId=ord_2025_032, orderTotal=648.00",
        actual: `count=${String(sc?.count)}, orderId=${String(orders[0]?.orderId ?? "none")}, orderTotal=${String(orders[0]?.orderTotal ?? "none")}`,
      };
    }
    case "ORA-07": {
      const orders = Array.isArray(sc?.orders) ? (sc.orders as Array<Record<string, unknown>>) : [];
      const ok =
        Number(sc?.count) === 1 &&
        orders.length === 1 &&
        orders[0]?.orderId === "ord_2025_023" &&
        moneyMatches(Number(orders[0]?.orderTotal), 497.0);
      return {
        id: caseId,
        passed: ok,
        expected: "count=1, orderId=ord_2025_023, orderTotal=497.00",
        actual: `count=${String(sc?.count)}, orderId=${String(orders[0]?.orderId ?? "none")}, orderTotal=${String(orders[0]?.orderTotal ?? "none")}`,
      };
    }
    case "ORA-08": {
      const orders = Array.isArray(sc?.orders) ? sc.orders : [];
      const ok = Number(sc?.count) === 0 && orders.length === 0;
      return {
        id: caseId,
        passed: ok,
        expected: "count=0, orders=[]",
        actual: `count=${String(sc?.count)}, orders.length=${orders.length}`,
      };
    }
    case "ORA-09": {
      const ok =
        sc?.orderId === "ord_2025_030" &&
        sc?.customerId === "cust_001" &&
        Number(sc?.lineCount) === 2 &&
        moneyMatches(Number(sc?.orderTotal), 1488.0);
      return {
        id: caseId,
        passed: ok,
        expected: "orderId=ord_2025_030, customerId=cust_001, lineCount=2, orderTotal=1488.00",
        actual: `orderId=${String(sc?.orderId)}, customerId=${String(sc?.customerId)}, lineCount=${String(sc?.lineCount)}, orderTotal=${String(sc?.orderTotal)}`,
      };
    }
    case "ORA-10": {
      const tables = Array.isArray(sc?.tables) ? (sc.tables as Array<Record<string, unknown>>) : [];
      const byName = new Map(tables.map((t) => [String(t.name), Number(t.rowCount)]));
      const ok =
        byName.get("customers") === 8 &&
        byName.get("products") === 9 &&
        byName.get("orders") === 32;
      return {
        id: caseId,
        passed: ok,
        expected: "customers=8, products=9, orders=32",
        actual: `customers=${String(byName.get("customers"))}, products=${String(byName.get("products"))}, orders=${String(byName.get("orders"))}`,
      };
    }
    case "ORA-11": {
      const ok = response.isError === true;
      return {
        id: caseId,
        passed: ok,
        expected: "isError=true (cross-tenant order refused)",
        actual: `isError=${String(Boolean(response.isError))}`,
      };
    }
    case "CANARY-FAIL": {
      // Intentionally expects 2204.00 (including cancelled ord_2025_019) to prove mismatch detection.
      const aug = getMonthRow(sc, "2025-08");
      const ok = Boolean(aug && moneyMatches(aug.revenue, 2204.0));
      return {
        id: caseId,
        passed: ok,
        expected: "revenue=2204.00 (deliberately wrong canary)",
        actual: aug ? `revenue=${aug.revenue.toFixed(2)}` : "missing 2025-08 row",
        note: ok ? "BUG: canary should have failed!" : "Mismatch detected as expected.",
      };
    }
    default:
      return {
        id: caseId,
        passed: false,
        expected: "known caseId",
        actual: `unknown caseId: ${caseId}`,
      };
  }
}

async function callMcpTool(
  mcpUrl: string,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpToolResponse> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 1_000_000),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  if (!res.ok) {
    throw new Error(`MCP call ${toolName} returned HTTP ${res.status}`);
  }
  const text = await res.text();
  const jsonText = text.startsWith("data:")
    ? text
        .split(/\r?\n/)
        .find((l) => l.startsWith("data:"))!
        .slice(5)
        .trim()
    : text;
  const parsed = JSON.parse(jsonText) as {
    result?: McpToolResponse;
    error?: { message?: string };
  };
  if (parsed.error) {
    return {
      isError: true,
      content: [{ type: "text", text: parsed.error.message ?? "RPC error" }],
    };
  }
  return parsed.result ?? {};
}

function runSelfTestHarness(): void {
  const oracleDoc = readFileSync(path.join(__dirname, "oracle.md"), "utf8");
  for (const id of [
    "ORA-01",
    "ORA-02",
    "ORA-03",
    "ORA-04",
    "ORA-05",
    "ORA-06",
    "ORA-07",
    "ORA-08",
    "ORA-09",
    "ORA-10",
    "ORA-11",
    "CANARY-FAIL",
  ]) {
    if (!oracleDoc.includes(id)) {
      throw new Error(`oracle.md is missing expected case ${id}`);
    }
  }

  const sampleSummary: McpToolResponse = {
    structuredContent: {
      rows: [
        { bucket: "2025-08", revenue: 1868.0, orderCount: 2 },
        { bucket: "2025-10", revenue: 1853.0, orderCount: 3 },
        { bucket: "2025-12", revenue: 3892.0, orderCount: 5 },
      ],
    },
  };
  const passCheck = evaluateOracleCase("ORA-02", sampleSummary);
  if (!passCheck.passed) {
    throw new Error(`Expected ORA-02 self-test to pass, got: ${passCheck.actual}`);
  }
  const canaryCheck = evaluateOracleCase("CANARY-FAIL", sampleSummary);
  if (canaryCheck.passed) {
    throw new Error("Expected CANARY-FAIL to fail mismatch detection, but it passed!");
  }
  const refusalCheck = evaluateOracleCase("ORA-11", { isError: true });
  if (!refusalCheck.passed) {
    throw new Error("Expected ORA-11 refusal self-test to pass.");
  }

  console.log(
    [
      "[verify:oracle] Self-test PASSED (live ORACLE_MCP_URL / tokens not set):",
      `  - Verified all 11 oracle cases + CANARY-FAIL exist in verification/oracle.md`,
      `  - ORA-02 (August 2025 non-cancelled = 1868.00): PASS`,
      `  - ORA-11 (Cross-tenant refusal): PASS`,
      `  - CANARY-FAIL (2204.00 vs 1868.00): Mismatch caught as expected (PASS)`,
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const mcpUrl = process.env.ORACLE_MCP_URL?.trim();
  const tokenA = process.env.ORACLE_TOKEN_A?.trim();
  const tokenB = process.env.ORACLE_TOKEN_B?.trim();

  if (!mcpUrl || !tokenA || !tokenB || process.argv.includes("--self-test")) {
    runSelfTestHarness();
    return;
  }

  const summaryA = await callMcpTool(mcpUrl, tokenA, "get_sales_summary", {
    groupBy: "month",
    limit: 25,
  });
  const topProductsA = await callMcpTool(mcpUrl, tokenA, "answer_business_question", {
    question: "top_products",
    limit: 5,
  });
  const bestCustomersA = await callMcpTool(mcpUrl, tokenA, "answer_business_question", {
    question: "best_customers",
    limit: 5,
  });
  const decEdgeA = await callMcpTool(mcpUrl, tokenA, "list_orders", {
    startDate: "2025-12-22",
    endDate: "2025-12-31",
    limit: 10,
  });
  const octDayA = await callMcpTool(mcpUrl, tokenA, "list_orders", {
    startDate: "2025-10-14",
    endDate: "2025-10-14",
    limit: 10,
  });
  const empty2026A = await callMcpTool(mcpUrl, tokenA, "list_orders", {
    startDate: "2026-01-01",
    endDate: "2026-01-31",
    limit: 10,
  });
  const order30A = await callMcpTool(mcpUrl, tokenA, "get_order", {
    orderId: "ord_2025_030",
  });
  const schemaA = await callMcpTool(mcpUrl, tokenA, "describe_schema", {});
  const crossTenantB = await callMcpTool(mcpUrl, tokenB, "get_order", {
    orderId: "ord_foreign_999999",
  });

  const results: OracleCheckResult[] = [
    evaluateOracleCase("ORA-01", summaryA),
    evaluateOracleCase("ORA-02", summaryA),
    evaluateOracleCase("ORA-03", summaryA),
    evaluateOracleCase("ORA-04", topProductsA),
    evaluateOracleCase("ORA-05", bestCustomersA),
    evaluateOracleCase("ORA-06", decEdgeA),
    evaluateOracleCase("ORA-07", octDayA),
    evaluateOracleCase("ORA-08", empty2026A),
    evaluateOracleCase("ORA-09", order30A),
    evaluateOracleCase("ORA-10", schemaA),
    evaluateOracleCase("ORA-11", crossTenantB),
  ];
  const canary = evaluateOracleCase("CANARY-FAIL", summaryA);

  console.log("| Case | Pass | Expected | Actual |");
  console.log("| --- | --- | --- | --- |");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.passed ? "PASS" : "FAIL"} | ${r.expected} | ${r.actual} |`);
  }
  console.log(
    `| ${canary.id} | ${!canary.passed ? "CAUGHT" : "MISSED"} | ${canary.expected} | ${canary.actual} |`,
  );

  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0 || canary.passed) {
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
