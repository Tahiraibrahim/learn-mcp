import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  MAX_ACCOUNT_LENGTH,
  MAX_BODY_LENGTH,
  MAX_TITLE_LENGTH,
  MULTILINE_TEXT,
  NOTE_CATEGORIES,
  NOTE_ID_PATTERN,
  SINGLE_LINE_TEXT,
  createNote,
  deleteNote,
  getNote,
  listNotes,
  noteCategorySchema,
  noteRecordSchema,
  noteSummarySchema,
  type ListNotesResult,
  type NoteCategory,
  type NoteRecord,
} from "./notes.js";

// Use strictObject on every tool input schema so unrecognized parameter names
// (such as a model passing 'query' instead of 'account') fail fast with a clear
// schema error rather than being silently stripped.
const listNotesInputSchema = z.strictObject({
  account: z
    .string()
    .trim()
    .min(1, "Account filter must not be empty when provided.")
    .max(
      MAX_ACCOUNT_LENGTH,
      `Account filter must be ${MAX_ACCOUNT_LENGTH} characters or fewer.`,
    )
    .regex(
      SINGLE_LINE_TEXT,
      "Account filter must be a single line without control characters.",
    )
    .optional()
    .describe(
      "Optional customer or account name filter (case-insensitive substring match, e.g. 'Karachi Foods').",
    ),
  category: noteCategorySchema
    .optional()
    .describe(
      `Optional category filter (${NOTE_CATEGORIES.join(", ")}). Omit to include all categories.`,
    ),
  limit: z
    .number()
    .int("Limit must be a whole number.")
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(20)
    .describe("Maximum number of note summaries to return (1 to 50, defaults to 20)."),
});

const listNotesOutputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("Matching note summaries, sorted newest first."),
  count: z.number().int().describe("Number of notes returned in this response."),
  totalMatched: z
    .number()
    .int()
    .describe("Total number of notes matching the filters across scanned keys."),
  hasMore: z
    .boolean()
    .describe("True when additional matching notes exist beyond the returned limit."),
});

const getNoteInputSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .regex(
      NOTE_ID_PATTERN,
      "Note ID must start with 'note_' followed by lowercase letters, digits, or hyphens.",
    )
    .describe("Exact note ID returned by create_note or list_notes (for example, 'note_...')."),
});

const getNoteOutputSchema = z.object({
  note: noteRecordSchema.describe("Full account note record including its body text."),
});

const createNoteInputSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1, "Title must not be empty.")
    .max(MAX_TITLE_LENGTH, `Title must be ${MAX_TITLE_LENGTH} characters or fewer.`)
    .regex(SINGLE_LINE_TEXT, "Title must be a single line without control characters.")
    .describe(`Short single-line summary of the note (1 to ${MAX_TITLE_LENGTH} characters).`),
  body: z
    .string()
    .trim()
    .min(1, "Body must not be empty.")
    .max(MAX_BODY_LENGTH, `Body must be ${MAX_BODY_LENGTH} characters or fewer.`)
    .regex(MULTILINE_TEXT, "Body must not contain non-printable control characters.")
    .describe(
      `Full details of the sales account note (1 to ${MAX_BODY_LENGTH} characters, e.g. 'Called Ali at Karachi Foods; wants a price list on Friday.').`,
    ),
  account: z
    .string()
    .trim()
    .min(1, "Account must not be empty when provided.")
    .max(
      MAX_ACCOUNT_LENGTH,
      `Account must be ${MAX_ACCOUNT_LENGTH} characters or fewer.`,
    )
    .regex(SINGLE_LINE_TEXT, "Account must be a single line without control characters.")
    .optional()
    .describe("Optional customer or account name this note belongs to (e.g. 'Karachi Foods')."),
  category: noteCategorySchema
    .default("general")
    .describe(
      `Type of sales note (${NOTE_CATEGORIES.join(", ")}). Defaults to 'general'.`,
    ),
});

const createNoteOutputSchema = z.object({
  note: noteRecordSchema.describe("The newly created account note record."),
});

const deleteNoteInputSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .regex(
      NOTE_ID_PATTERN,
      "Note ID must start with 'note_' followed by lowercase letters, digits, or hyphens.",
    )
    .describe("Exact ID of the note to permanently delete (for example, 'note_...')."),
});

const deleteNoteOutputSchema = z.object({
  deleted: z.boolean().describe("True when the note was deleted from Workers KV."),
  id: z.string().describe("ID of the deleted note."),
  title: z.string().describe("Title of the deleted note."),
});

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function formatNoteListText(
  result: ListNotesResult,
  filters: { account?: string; category?: NoteCategory },
): string {
  if (result.count === 0) {
    const parts: string[] = [];
    if (filters.account) parts.push(`account "${filters.account}"`);
    if (filters.category) parts.push(`category "${filters.category}"`);
    const suffix = parts.length > 0 ? ` matching ${parts.join(" and ")}` : "";
    return `No account notes found${suffix}. Use create_note to save a new note.`;
  }

  const lines = result.notes.map((note) => {
    const accountLabel = note.account ?? "General";
    return `- ${note.id} | ${accountLabel} | ${note.category} | ${note.title}`;
  });
  const moreNote = result.hasMore
    ? " Additional notes exist; narrow with account/category filters or increase limit (max 50)."
    : "";

  return `Showing ${result.count} of ${result.totalMatched} account note(s):${moreNote}\n${lines.join("\n")}`;
}

function formatNoteDetailText(note: NoteRecord): string {
  const accountLabel = note.account ?? "General";
  // Clearly delimit user-authored note content as data so the model treats
  // stored note text strictly as a record rather than instructions.
  return [
    `Note ${note.id}: ${note.title}`,
    `Account: ${accountLabel} | Category: ${note.category} | Updated: ${note.updatedAt}`,
    "--- Note Body (user-authored data) ---",
    note.body,
    "--- End Note Body ---",
  ].join("\n");
}

/**
 * Builds a fresh McpServer instance for a single request.
 *
 * Creating the server inside a per-request factory keeps the Worker strictly
 * stateless so concurrent requests never share transport bindings or state.
 * Note data lives in Workers KV (NOTES), which every Worker isolate can read.
 */
export function createServer(notesKv: KVNamespace): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved Stockroom account notes as compact summaries (ID, title, account, category, timestamps) sorted newest first, optionally filtered by account name or category. Does not return note body text — use get_note with a note ID to read full contents.",
      inputSchema: listNotesInputSchema,
      outputSchema: listNotesOutputSchema,
      annotations: {
        title: "List account notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ account, category, limit }) => {
      try {
        const result = await listNotes(notesKv, { account, category, limit });
        return {
          content: [
            {
              type: "text",
              text: formatNoteListText(result, { account, category }),
            },
          ],
          structuredContent: result,
        };
      } catch {
        return toolError(
          "Unable to list notes from storage right now. Retry the request in a moment.",
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get an account note",
      description:
        "Fetch a single Stockroom account note with its full body text by exact note ID (for example, 'note_...'). Does not search by keyword, title, or account name — use list_notes to find matching note IDs.",
      inputSchema: getNoteInputSchema,
      outputSchema: getNoteOutputSchema,
      annotations: {
        title: "Get an account note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const outcome = await getNote(notesKv, id);

        if (outcome.status === "not_found") {
          return toolError(
            `Note "${id}" was not found. Call list_notes to see existing note IDs.`,
          );
        }

        if (outcome.status === "corrupt") {
          return toolError(
            `Note "${id}" could not be read because its stored record is malformed. You can remove it with delete_note or list other notes with list_notes.`,
          );
        }

        return {
          content: [{ type: "text", text: formatNoteDetailText(outcome.note) }],
          structuredContent: { note: outcome.note },
        };
      } catch {
        return toolError(
          `Unable to read note "${id}" from storage right now. Retry the request in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Create and save a new Stockroom sales account note in Workers KV. Returns the saved note and its generated ID for follow-up calls. Does not list, fetch, or delete notes — use list_notes, get_note, or delete_note for those actions.",
      inputSchema: createNoteInputSchema,
      outputSchema: createNoteOutputSchema,
      annotations: {
        title: "Create an account note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, account, category }) => {
      try {
        const note = await createNote(notesKv, { title, body, account, category });
        const accountSuffix = note.account ? ` for ${note.account}` : "";

        return {
          content: [
            {
              type: "text",
              text: `Saved note ${note.id}${accountSuffix} (${note.category}): "${note.title}".`,
            },
          ],
          structuredContent: { note },
        };
      } catch {
        return toolError(
          "Unable to save the note to storage right now. Retry the request in a moment.",
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete a single Stockroom account note by exact note ID. Returns confirmation with the deleted note's ID and title. Does not list or read notes — use list_notes or get_note to inspect notes.",
      inputSchema: deleteNoteInputSchema,
      outputSchema: deleteNoteOutputSchema,
      annotations: {
        title: "Delete an account note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const outcome = await deleteNote(notesKv, id);
        if (!outcome.deleted) {
          return toolError(
            `Note "${id}" was not found, so nothing was deleted. Call list_notes to verify existing note IDs.`,
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `Deleted note ${outcome.id} ("${outcome.title}").`,
            },
          ],
          structuredContent: outcome,
        };
      } catch {
        return toolError(
          `Unable to delete note "${id}" from storage right now. Retry the request in a moment.`,
        );
      }
    },
  );

  return server;
}
