import { McpServer } from "@modelcontextprotocol/server";
import { registerNotePrompts } from "./prompts.js";
import { registerNoteResources } from "./resources.js";
import { registerNoteTools } from "./tools.js";

export interface CreateServerOptions {
  /**
   * Called after a note is created or deleted so the HTTP handler can publish
   * `notifications/resources/list_changed` to open `subscriptions/listen` streams.
   */
  onResourcesChanged?: () => void;
}

/**
 * Builds a fresh McpServer instance for a single request.
 *
 * Creating the server inside a per-request factory keeps the Worker strictly
 * stateless so concurrent requests never share transport bindings or state.
 * Note data lives in Workers KV (NOTES), which every Worker isolate can read.
 */
export function createServer(
  notesKv: KVNamespace,
  options: CreateServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "1.0.0",
    },
    {
      // Explicitly keep list/read results private and uncached by default so
      // Step 4/7 per-user and per-tenant data never leaks through shared caches.
      cacheHints: {
        "resources/list": { ttlMs: 0, cacheScope: "private" },
        "resources/read": { ttlMs: 0, cacheScope: "private" },
      },
    },
  );

  // Wire all three MCP primitives over the same Workers KV notes store:
  registerNoteTools(server, notesKv, options.onResourcesChanged); // Model-controlled
  registerNoteResources(server, notesKv); // App / user-controlled
  registerNotePrompts(server); // User-controlled

  return server;
}
