import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import {
  NOTE_ID_PATTERN,
  formatNoteDetailText,
  getNote,
  listNotes,
  noteResourceUri,
} from "./notes.js";

const MAX_LISTED_RESOURCES = 100;
const MAX_COMPLETION_RESULTS = 20;

/**
 * Registers the application/user-controlled `note://{id}` resource template.
 *
 * Exposes saved KV notes to `resources/templates/list`, `resources/list`,
 * `resources/read`, and `completion/complete` so reps can browse and attach
 * account notes directly to conversation context.
 */
export function registerNoteResources(
  server: McpServer,
  notesKv: KVNamespace,
): void {
  const noteResourceTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      try {
        const result = await listNotes(notesKv, { limit: MAX_LISTED_RESOURCES });
        return {
          resources: result.notes.map((note) => {
            const accountLabel = note.account ?? "General";
            const label = `${accountLabel}: ${note.title}`;
            return {
              uri: noteResourceUri(note.id),
              name: label,
              title: label,
              description: `${note.category} note for ${accountLabel} (updated ${note.updatedAt})`,
              mimeType: "text/plain",
            };
          }),
        };
      } catch {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Unable to list note resources from storage right now. Retry in a moment.",
        );
      }
    },
    complete: {
      id: async (value) => {
        try {
          const result = await listNotes(notesKv, { limit: MAX_LISTED_RESOURCES });
          const prefix = value.trim().toLowerCase();
          return result.notes
            .map((note) => note.id)
            .filter((id) => id.toLowerCase().startsWith(prefix))
            .slice(0, MAX_COMPLETION_RESULTS);
        } catch {
          return [];
        }
      },
    },
  });

  server.registerResource(
    "account_note",
    noteResourceTemplate,
    {
      title: "Stockroom account note",
      description:
        "Read a saved Stockroom sales account note as plain text by note ID (note://{id}) to attach directly to conversation context.",
      mimeType: "text/plain",
      // Explicit private, no-store cache hint so caller-scoped notes are never
      // shared across users or tenants by intermediate caches (Steps 4 and 7).
      cacheHint: {
        ttlMs: 0,
        cacheScope: "private",
      },
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const id = rawId?.trim() ?? "";

      if (!NOTE_ID_PATTERN.test(id)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Invalid note resource ID. Expected a URI matching note://note_<id> (lowercase letters, digits, and hyphens).",
        );
      }

      let outcome;
      try {
        outcome = await getNote(notesKv, id);
      } catch {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Unable to read note resource "${noteResourceUri(id)}" from storage right now. Retry in a moment.`,
        );
      }

      if (outcome.status === "not_found") {
        throw new ResourceNotFoundError(uri.href);
      }

      if (outcome.status === "corrupt") {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Note "${id}" could not be read because its stored record is malformed.`,
        );
      }

      return {
        contents: [
          {
            uri: noteResourceUri(outcome.note.id),
            mimeType: "text/plain",
            text: formatNoteDetailText(outcome.note),
          },
        ],
      };
    },
  );
}
