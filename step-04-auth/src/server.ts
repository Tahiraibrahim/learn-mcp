import { McpServer } from "@modelcontextprotocol/server";
import { registerNotePrompts } from "./prompts.js";
import { registerNoteResources } from "./resources.js";
import type { CallerContext } from "./tenant.js";
import { registerNoteTools } from "./tools.js";

/**
 * Builds a fresh McpServer instance bound to a single verified caller's
 * company (`orgId`), user (`userId`), and live D1 role.
 *
 * Creating the server inside a per-request factory keeps the Worker strictly
 * stateless so concurrent requests from different users or companies never
 * share transport bindings, tool closures, or cached resource responses.
 */
export function createServer(
  notesKv: KVNamespace,
  authDb: D1Database,
  caller: CallerContext,
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "1.0.0",
    },
    {
      cacheHints: {
        "resources/list": { ttlMs: 0, cacheScope: "private" },
        "resources/read": { ttlMs: 0, cacheScope: "private" },
      },
    },
  );

  registerNoteTools(server, notesKv, authDb, caller);
  registerNoteResources(server, notesKv, caller);
  registerNotePrompts(server);

  return server;
}
