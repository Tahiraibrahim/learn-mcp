import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DEFAULT_COMPANY_MEMBERS_LIMIT,
  MAX_COMPANY_MEMBERS_LIMIT,
  hasScope,
  isCompanyAdmin,
  listCompanyMembers,
  type CallerContext,
} from "./tenant.js";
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
  formatNoteDetailText,
  getNote,
  listNotes,
  noteCategorySchema,
  noteRecordSchema,
  noteResourceUri,
  noteSummarySchema,
  type ListNotesResult,
  type NoteCategory,
  type NoteScope,
} from "./notes.js";

// Use strictObject on every tool input schema so unrecognized parameter names
// (such as a model attempting to pass orgId or userId) fail fast with a clear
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
    .describe(
      "Number of matching notes found across scanned KV keys (partial lower bound when scanComplete is false).",
    ),
  hasMore: z
    .boolean()
    .describe("True when additional matching notes exist beyond the returned limit or the KV scan was truncated."),
  scanComplete: z
    .boolean()
    .describe(
      "True when all KV keys under your scope were scanned; false when page or fallback-read caps truncated the scan.",
    ),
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

const companyMemberOutputSchema = z.object({
  userId: z.string().describe("Member's user identifier."),
  name: z.string().describe("Member's display name."),
  email: z.string().describe("Member's email address."),
  role: z.string().describe("Member's current company role (e.g. 'admin' or 'member')."),
  joinedAt: z.string().describe("Timestamp when the member joined the company."),
});

const listCompanyMembersOutputSchema = z.object({
  companyId: z.string().describe("Verified company (organization) identifier."),
  companyName: z.string().describe("Display name of the verified company."),
  members: z
    .array(companyMemberOutputSchema)
    .describe("Active members belonging to the caller's company."),
  count: z.number().int().describe("Number of members returned in this response."),
  hasMore: z
    .boolean()
    .describe("True when additional members exist in this company beyond the returned limit."),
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
    return `- ${note.id} (${noteResourceUri(note.id)}) | ${accountLabel} | ${note.category} | ${note.title}`;
  });
  const truncationNote = !result.scanComplete
    ? " Scan was truncated by Workers KV limits; totalMatched is a partial count of scanned keys."
    : "";
  const moreNote = result.hasMore
    ? " Additional notes exist; narrow with account/category filters or increase limit (max 50)."
    : "";

  return `Showing ${result.count} of ${result.totalMatched} scanned matching account note(s):${truncationNote}${moreNote}\n${lines.join("\n")}`;
}

function requireToolScope(
  caller: CallerContext,
  requiredScope: "notes:read" | "notes:write",
) {
  if (hasScope(caller, requiredScope)) {
    return null;
  }
  return toolError(
    `Forbidden (403): Missing required OAuth scope "${requiredScope}". Reconnect and authorize "${requiredScope}" to use this tool.`,
  );
}

/**
 * Registers the four caller-scoped notes tools plus the admin-only
 * `list_company_members` tool on the MCP server.
 */
export function registerNoteTools(
  server: McpServer,
  notesKv: KVNamespace,
  authDb: D1Database,
  caller: CallerContext,
): void {
  const scope: NoteScope = {
    orgId: caller.orgId,
    userId: caller.userId,
  };

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List your own saved Stockroom account notes in your current company as compact summaries (ID, title, account, category, timestamps) sorted newest first, optionally filtered by account name or category. Requires the notes:read OAuth scope. Check scanComplete to see whether counts reflect a complete KV scan or a partial scan capped by Workers subrequest limits.",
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
      const scopeErr = requireToolScope(caller, "notes:read");
      if (scopeErr) return scopeErr;

      try {
        const result = await listNotes(notesKv, scope, { account, category, limit });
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
        "Fetch one of your own Stockroom account notes with its full body text by exact note ID (for example, 'note_...'). Does not search by keyword, title, or account name — use list_notes to find matching note IDs.",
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
      const scopeErr = requireToolScope(caller, "notes:read");
      if (scopeErr) return scopeErr;

      try {
        const outcome = await getNote(notesKv, scope, id);

        if (outcome.status === "not_found") {
          return toolError(
            `Note "${id}" was not found. Call list_notes to see your existing note IDs.`,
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
        "Create and save a new Stockroom sales account note scoped to your signed-in account and company, and publish it as a private note://{id} resource. Returns the saved note and its generated ID for follow-up calls.",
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
      const scopeErr = requireToolScope(caller, "notes:write");
      if (scopeErr) return scopeErr;

      try {
        const note = await createNote(notesKv, scope, {
          title,
          body,
          account,
          category,
        });
        const accountSuffix = note.account ? ` for ${note.account}` : "";

        return {
          content: [
            {
              type: "text",
              text: `Saved note ${note.id}${accountSuffix} (${note.category}): "${note.title}" (resource: ${noteResourceUri(note.id)}).`,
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
        "Permanently delete one of your own Stockroom account notes by exact note ID. Returns confirmation with the deleted note's ID and title.",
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
      const scopeErr = requireToolScope(caller, "notes:write");
      if (scopeErr) return scopeErr;

      try {
        const outcome = await deleteNote(notesKv, scope, id);
        if (!outcome.deleted) {
          return toolError(
            `Note "${id}" was not found, so nothing was deleted. Call list_notes to verify your existing note IDs.`,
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

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "Admin-only tool that lists active members (name, email, role, join date) of your currently connected Stockroom company. The company is read from your verified OAuth token (never from arguments) and your admin role is checked live against the database.",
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
      const scopeErr = requireToolScope(caller, "notes:read");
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
