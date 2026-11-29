import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Reject ASCII control characters (newlines, tabs, NUL, DEL) while allowing
// international Unicode names.
const NO_CONTROL_CHARS = /^[^\u0000-\u001F\u007F]+$/;

// IANA timezone identifiers only use ASCII letters, digits, `/`, `_`, `+`, `-`.
const IANA_TIMEZONE_CHARS = /^[A-Za-z0-9_/+-]+$/;

const greetInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name must not be empty.")
    .max(100, "Name must be 100 characters or fewer.")
    .regex(NO_CONTROL_CHARS, "Name must not contain control characters or newlines.")
    .describe("The person's name to greet (1 to 100 single-line characters)."),
});

const greetOutputSchema = z.object({
  greeting: z.string().describe("The formatted greeting message."),
  name: z.string().describe("The normalized name that was greeted."),
});

const getTimeInputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1, "Timezone must not be empty when provided.")
    .max(64, "Timezone must be 64 characters or fewer.")
    .regex(
      IANA_TIMEZONE_CHARS,
      "Timezone must be a valid IANA identifier such as 'UTC' or 'America/New_York'.",
    )
    .optional()
    .describe(
      "Optional IANA timezone name such as 'UTC', 'America/New_York', or 'Asia/Karachi'. Defaults to 'UTC'.",
    ),
});

const getTimeOutputSchema = z.object({
  timezone: z.string().describe("The canonical IANA timezone identifier."),
  formatted: z
    .string()
    .describe("Human-readable current date and time in that timezone."),
  iso: z.string().describe("Current UTC timestamp in ISO-8601 format."),
});

/**
 * Builds a fresh McpServer instance for a single request.
 *
 * Creating the server inside a per-request factory keeps the Worker strictly
 * stateless so concurrent requests never share transport bindings or state.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet a user",
      description:
        "Return a friendly greeting for a person by name. Use this when the user asks to greet someone or verify the Stockroom MCP server responds. Does not return the current time — use get_time for that.",
      inputSchema: greetInputSchema,
      outputSchema: greetOutputSchema,
      annotations: {
        title: "Greet a user",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: {
          greeting,
          name,
        },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Return the current date and time in an optional IANA timezone (defaults to UTC). Use this when the user asks for the current time or a timestamp. Does not greet a user — use greet for that.",
      inputSchema: getTimeInputSchema,
      outputSchema: getTimeOutputSchema,
      annotations: {
        title: "Get current time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requestedTimezone = timezone ?? "UTC";
      const now = new Date();

      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: requestedTimezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${requestedTimezone}". Provide a valid IANA identifier such as "UTC", "America/New_York", "Europe/London", or "Asia/Karachi".`,
            },
          ],
        };
      }

      // Use the canonical IANA identifier (for example, "utc" -> "UTC").
      const canonicalTimezone = formatter.resolvedOptions().timeZone;
      const formatted = formatter.format(now);
      const iso = now.toISOString();

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${canonicalTimezone}: ${formatted} (${iso})`,
          },
        ],
        structuredContent: {
          timezone: canonicalTimezone,
          formatted,
          iso,
        },
      };
    },
  );

  return server;
}
