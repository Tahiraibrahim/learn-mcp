import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { SqlExecutor } from "./db.js";
import {
  BUSINESS_QUESTIONS,
  COMPARE_SCENARIOS,
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  describeSalesSchema,
  runBusinessQuestion,
  runCompareDesigns,
} from "./sales.js";
import {
  DEFAULT_COMPANY_MEMBERS_LIMIT,
  MAX_COMPANY_MEMBERS_LIMIT,
  hasScope,
  isCompanyAdmin,
  listCompanyMembers,
  type CallerContext,
} from "./tenant.js";

const scalarValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const resultRowSchema = z.record(z.string(), scalarValueSchema);

// Use z.strictObject on every tool input schema so unexpected arguments (such
// as a model trying to pass orgId, userId, or raw SQL) fail fast with a clear
// validation error instead of being silently stripped.
const describeSchemaInputSchema = z.strictObject({});

const describeSchemaOutputSchema = z.object({
  companyId: z.string().describe("Verified company ID from the caller's OAuth token."),
  companyName: z.string().describe("Display name of the caller's company."),
  normalForm: z.literal("3NF").describe("Normalization level of the production schema."),
  tables: z.array(
    z.object({
      name: z.string(),
      purpose: z.string(),
      rowCount: z.number().int(),
      primaryKey: z.array(z.string()),
      foreignKeys: z.array(
        z.object({
          constraintName: z.string(),
          columns: z.array(z.string()),
          referencesTable: z.string(),
          referencesColumns: z.array(z.string()),
        }),
      ),
      uniqueConstraints: z.array(z.array(z.string())),
      columns: z.array(
        z.object({
          name: z.string(),
          dataType: z.string(),
          nullable: z.boolean(),
          defaultValue: z.string().nullable(),
        }),
      ),
    }),
  ),
  designNotes: z.array(z.string()),
  note: z.string().optional(),
});

const answerBusinessQuestionInputSchema = z.strictObject({
  question: z
    .enum(BUSINESS_QUESTIONS)
    .describe(
      `Named business question to run as a fixed parameterized SQL query. Choices: ${BUSINESS_QUESTIONS.join(", ")}.`,
    ),
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(MAX_QUERY_LIMIT, `Limit must be ${MAX_QUERY_LIMIT} or fewer.`)
    .default(DEFAULT_QUERY_LIMIT)
    .describe(
      `Maximum rows to return for ranked/recent questions (top_products, best_customers, repeat_customers, recent_orders). Range: 1 to ${MAX_QUERY_LIMIT}, default ${DEFAULT_QUERY_LIMIT}.`,
    ),
});

const answerBusinessQuestionOutputSchema = z.object({
  companyId: z.string(),
  companyName: z.string(),
  question: z.enum(BUSINESS_QUESTIONS),
  description: z.string(),
  rowCount: z.number().int(),
  rows: z.array(resultRowSchema),
  note: z.string().optional(),
});

const compareDesignsInputSchema = z.strictObject({
  scenario: z
    .enum(COMPARE_SCENARIOS)
    .describe(
      `Comparison scenario to run against both staging.flat_sales and the 3NF tables. Choices: ${COMPARE_SCENARIOS.join(", ")}.`,
    ),
});

const compareDesignsOutputSchema = z.object({
  companyId: z.string(),
  companyName: z.string(),
  scenario: z.enum(COMPARE_SCENARIOS),
  anomalyType: z.string(),
  explanation: z.string(),
  flatDesign: z.object({
    table: z.string(),
    rowCount: z.number().int(),
    rows: z.array(resultRowSchema),
  }),
  normalizedDesign: z.object({
    tables: z.array(z.string()),
    rowCount: z.number().int(),
    rows: z.array(resultRowSchema),
  }),
  takeaway: z.string(),
  note: z.string().optional(),
});

const listCompanyMembersInputSchema = z.strictObject({
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(
      MAX_COMPANY_MEMBERS_LIMIT,
      `Limit must be ${MAX_COMPANY_MEMBERS_LIMIT} or fewer.`,
    )
    .default(DEFAULT_COMPANY_MEMBERS_LIMIT)
    .describe(
      `Maximum number of company members to return (1 to ${MAX_COMPANY_MEMBERS_LIMIT}, defaults to ${DEFAULT_COMPANY_MEMBERS_LIMIT}).`,
    ),
});

const listCompanyMembersOutputSchema = z.object({
  companyId: z.string().describe("Verified company ID from the caller's OAuth token."),
  companyName: z.string().describe("Display name of the caller's company."),
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
      joinedAt: z.string(),
    }),
  ),
  count: z.number().int(),
  hasMore: z.boolean(),
});

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function requireToolScope(caller: CallerContext, requiredScope: string) {
  if (!hasScope(caller, requiredScope)) {
    return toolError(
      `Forbidden (403): Missing required OAuth scope "${requiredScope}". Reconnect and authorize "${requiredScope}" to use this tool.`,
    );
  }
  return null;
}

/**
 * Registers the three read-only Stockroom sales tools backed by Neon Postgres
 * (`describe_schema`, `answer_business_question`, `compare_designs`) plus the
 * admin-only `list_company_members` tool backed by Better Auth's D1 database.
 */
export function registerSalesTools(
  server: McpServer,
  salesDb: SqlExecutor,
  authDb: D1Database,
  caller: CallerContext,
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspect the normalized 3NF Stockroom sales schema in Neon Postgres (customers, categories, products, orders, order_items): returns columns, data types, composite (org_id, ...) primary and foreign keys, unique constraints, live row counts for your signed-in company, and normalization notes. Use answer_business_question for sales metrics or compare_designs to see flat-spreadsheet anomalies.",
      inputSchema: describeSchemaInputSchema,
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        title: "Describe sales database schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const scopeErr = requireToolScope(caller, "sales:read");
      if (scopeErr) return scopeErr;

      try {
        const result = await describeSalesSchema(
          salesDb,
          caller.orgId,
          caller.orgName,
        );
        const lines = result.tables.map((table) => {
          const pk = table.primaryKey.join(", ");
          const fks =
            table.foreignKeys.length > 0
              ? ` | FKs: ${table.foreignKeys
                  .map(
                    (fk) =>
                      `(${fk.columns.join(", ")}) -> ${fk.referencesTable}(${fk.referencesColumns.join(", ")})`,
                  )
                  .join("; ")}`
              : "";
          return `- ${table.name} (${table.rowCount} rows) | PK: (${pk})${fks}`;
        });
        const summary = [
          `Stockroom 3NF sales schema for ${caller.orgName} (${result.tables.length} tables):`,
          ...lines,
          "",
          "Key design notes:",
          ...result.designNotes.map((note) => `- ${note}`),
          ...(result.note ? ["", result.note] : []),
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: result,
        };
      } catch {
        return toolError(
          "Unable to read the sales database schema right now. Verify Neon connectivity and migrations, then retry.",
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Run one of ten fixed, parameterized read-only SQL queries against your signed-in company's normalized 3NF sales tables in Neon Postgres: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, repeat_customers, price_history_drift, order_status_breakdown, or recent_orders. Never accepts arbitrary SQL. Use describe_schema for table structure or compare_designs to see flat-spreadsheet anomalies.",
      inputSchema: answerBusinessQuestionInputSchema,
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: {
        title: "Answer a sales business question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const scopeErr = requireToolScope(caller, "sales:read");
      if (scopeErr) return scopeErr;

      try {
        const result = await runBusinessQuestion(
          salesDb,
          caller.orgId,
          caller.orgName,
          question,
          limit,
        );
        const header = `${result.question} for ${caller.orgName} (${result.rowCount} row${result.rowCount === 1 ? "" : "s"}): ${result.description}`;
        const body =
          result.rows.length > 0
            ? JSON.stringify(result.rows, null, 2)
            : (result.note ?? "No rows matched.");

        return {
          content: [{ type: "text", text: `${header}\n${body}` }],
          structuredContent: result,
        };
      } catch {
        return toolError(
          `Unable to run business question "${question}" against Neon right now. Retry in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs. 3NF schema",
      description:
        "Compare the messy staging.flat_sales spreadsheet (or a naive 3NF catalog lookup) against the production 3NF sales tables for your signed-in company on one of four scenarios: customer_city_conflicts (update anomaly where one customer has two cities), multi_product_cells (1NF violation), price_drift_accuracy (historical order_items.unit_price copy-on-purpose vs. current products.catalog_price), or delete_and_insert_anomalies. Use answer_business_question for standard sales reporting.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        title: "Compare flat spreadsheet vs. 3NF schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ scenario }) => {
      const scopeErr = requireToolScope(caller, "sales:read");
      if (scopeErr) return scopeErr;

      try {
        const result = await runCompareDesigns(
          salesDb,
          caller.orgId,
          caller.orgName,
          scenario,
        );
        const summary = [
          `Design comparison (${result.scenario} — ${result.anomalyType}) for ${caller.orgName}:`,
          result.explanation,
          "",
          `Flat (${result.flatDesign.table}, ${result.flatDesign.rowCount} rows):`,
          JSON.stringify(result.flatDesign.rows, null, 2),
          "",
          `Normalized (${result.normalizedDesign.tables.join(", ")}, ${result.normalizedDesign.rowCount} rows):`,
          JSON.stringify(result.normalizedDesign.rows, null, 2),
          "",
          `Takeaway: ${result.takeaway}`,
          ...(result.note ? ["", result.note] : []),
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: result,
        };
      } catch {
        return toolError(
          `Unable to run design comparison "${scenario}" against Neon right now. Retry in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Admin-only tool that lists active members (name, email, role, join date) of your currently connected Stockroom company from Better Auth's D1 database. The company is read from your verified OAuth token (never from arguments) and your admin role is checked live against D1.",
      inputSchema: listCompanyMembersInputSchema,
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        title: "List company members (admin only)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      const scopeErr = requireToolScope(caller, "sales:read");
      if (scopeErr) return scopeErr;

      if (!isCompanyAdmin(caller.role)) {
        return toolError(
          `Forbidden (403): Admin role required to call list_company_members. Your current role in "${caller.orgName}" is "${caller.role}".`,
        );
      }

      try {
        const result = await listCompanyMembers(authDb, caller.orgId, limit);
        const lines = result.members.map(
          (member) =>
            `- ${member.name} <${member.email}> | role: ${member.role} | userId: ${member.userId}`,
        );
        const moreNote = result.hasMore
          ? " Additional members exist beyond the requested limit."
          : "";
        const summary =
          result.count === 0
            ? `No members found in ${caller.orgName}.`
            : `Members of ${caller.orgName} (${result.count}):${moreNote}\n${lines.join("\n")}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            companyId: caller.orgId,
            companyName: caller.orgName,
            members: result.members,
            count: result.count,
            hasMore: result.hasMore,
          },
        };
      } catch {
        return toolError(
          "Unable to list company members right now. Retry the request in a moment.",
        );
      }
    },
  );
}
