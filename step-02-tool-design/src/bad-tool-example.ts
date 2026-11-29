import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * ANTI-PATTERN EXAMPLE — NOT registered on the live server.
 *
 * This file intentionally illustrates common MCP tool-design mistakes so it
 * can be compared side-by-side with the production notes toolset in src/server.ts.
 * See TOOL_DESIGN_COMPARISON.md for the breakdown.
 */
const inMemoryNotes = new Map<string, string>(); // Anti-pattern: lost across Worker isolates.

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "do_notes", // Anti-pattern: vague verb, combines read/write/delete in one tool.
    {
      // Anti-pattern: missing title, missing description, missing outputSchema,
      // and missing annotations (readOnlyHint, destructiveHint, idempotentHint).
      inputSchema: z.object({
        action: z.string(), // Anti-pattern: unconstrained string instead of enum or separate tools.
        data: z.string().optional(), // Anti-pattern: ambiguous untyped payload with no limits or .describe().
        id: z.string().optional(), // Anti-pattern: no format constraint or guidance on where IDs come from.
      }),
    },
    async ({ action, data, id }) => {
      if (action === "add") {
        const key = String(Math.random());
        inMemoryNotes.set(key, data ?? "");
        // Anti-pattern: bare confirmation without returning the generated ID or structuredContent.
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "get") {
        const found = inMemoryNotes.get(id ?? "");
        if (!found) {
          // Anti-pattern: throwing a raw exception crashes with an opaque error
          // instead of returning a recoverable MCP tool error with next steps.
          throw new Error("missing");
        }
        return { content: [{ type: "text", text: found }] };
      }

      if (action === "remove") {
        // Anti-pattern: silently succeeds even when nothing was deleted, and
        // has no destructiveHint annotation so the host cannot warn the user.
        inMemoryNotes.delete(id ?? "");
        return { content: [{ type: "text", text: "done" }] };
      }

      // Anti-pattern: opaque failure that does not list valid actions.
      throw new Error("bad action");
    },
  );
}
