import { McpServer } from "@modelcontextprotocol/server";
import type { TenantDb } from "./db.js";
import type { CallerContext } from "./tenant.js";
import { registerSalesTools } from "./tools.js";

/**
 * Builds a fresh McpServer instance bound to a single verified caller's
 * company (`orgId`), user (`userId`), and live D1 role.
 *
 * Creating the server inside a per-request factory keeps the Worker strictly
 * stateless so concurrent requests from different users or companies never
 * share transport bindings or tool closures.
 */
export function createServer(
  salesDb: TenantDb,
  authDb: D1Database,
  caller: CallerContext,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "1.0.0",
  });

  registerSalesTools(server, salesDb, authDb, caller);

  return server;
}
