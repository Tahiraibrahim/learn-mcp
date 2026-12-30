import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  requireScopes,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantRouter } from "./db.js";
import { registerStockroomEvents } from "./events.js";
import { getOrder } from "./sales.js";
import { createServerRequestStateCodec } from "./security.js";
import { registerStockroomSkills } from "./skills.js";
import { registerStockroomTasks } from "./tasks.js";
import { hasScope, type TenantContext } from "./tenant.js";
import { instrumentMcpServerTools } from "./observability.js";
import { loadCompanySettingsWithCache, registerSalesTools } from "./tools.js";
import { registerStockroomUiResources } from "./widgets.js";

/**
 * Builds a fresh McpServer instance bound to a single verified caller's
 * company (`orgId`), user (`userId`), live D1 role, and isolation tier.
 *
 * Creating the server inside a per-request factory keeps the Worker strictly
 * stateless so concurrent requests from different users or companies never
 * share transport bindings or closures.
 */
export async function createServer(
  salesDb: TenantRouter,
  workerEnv: Env,
  caller: TenantContext,
): Promise<McpServer> {
  const requestStateCodec = await createServerRequestStateCodec(
    workerEnv,
    caller,
  );
  const server = new McpServer(
    {
      name: "learn-mcp-step-17",
      version: "1.0.0",
    },
    {
      requestState: {
        verify: requestStateCodec.verify,
      },
    },
  );

  instrumentMcpServerTools(server, caller);

  registerStockroomTasks(server, salesDb, workerEnv, caller);
  registerStockroomEvents(server, salesDb, workerEnv, caller);
  registerSalesTools(server, salesDb, workerEnv, caller);
  registerStockroomUiResources(server);
  registerStockroomSkills(server, salesDb, caller);

  // Tenant-scoped resources with private cache hints so no shared cache can
  // ever serve one company's resource response to another company.
  server.registerResource(
    "company_settings",
    "stockroom://company/settings",
    {
      title: "Company Settings",
      description:
        "Tenant-scoped reporting settings for the currently connected company.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
      scopeChallenge: requireScopes("sales:read"),
    },
    async (uri) => {
      if (!hasScope(caller, "sales:read")) {
        throw new Error('Forbidden (403): Missing required OAuth scope "sales:read".');
      }
      const settings = await loadCompanySettingsWithCache(
        salesDb,
        workerEnv.TENANT_KV,
        caller,
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(settings, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "sales_order",
    new ResourceTemplate("stockroom://orders/{orderId}", { list: undefined }),
    {
      title: "Sales Order",
      description:
        "Tenant-scoped sales order details. Cross-company or nonexistent order IDs fail identically.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
      scopeChallenge: requireScopes("sales:read"),
    },
    async (uri, variables) => {
      if (!hasScope(caller, "sales:read")) {
        throw new Error('Forbidden (403): Missing required OAuth scope "sales:read".');
      }
      const rawOrderId = variables.orderId;
      const orderId = Array.isArray(rawOrderId)
        ? (rawOrderId[0] ?? "")
        : (rawOrderId ?? "");
      try {
        const order = await salesDb.forTenant(caller, (tx) =>
          getOrder(tx, caller.orgId, caller.orgName, orderId),
        );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(order, null, 2),
            },
          ],
        };
      } catch {
        throw new ResourceNotFoundError(
          `Order "${orderId}" was not found for your company.`,
        );
      }
    },
  );

  // Tenant-scoped prompt: receives TenantContext from the request and never
  // accepts an orgId or userId argument.
  server.registerPrompt(
    "sales_briefing",
    {
      title: "Stockroom Sales Briefing",
      description:
        "Generate a sales briefing for your currently connected Stockroom company.",
      scopeChallenge: requireScopes("sales:read"),
      argsSchema: z.strictObject({
        focus: z
          .enum(["revenue", "orders", "customers"])
          .default("revenue")
          .describe("Area of your company's sales data to emphasize."),
      }),
    },
    ({ focus }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Prepare a concise ${focus} briefing for ${caller.orgName} (role: ${caller.role}) using get_company_settings, get_sales_summary, and list_orders. Never ask for or pass an orgId.`,
          },
        },
      ],
    }),
  );

  return server;
}
