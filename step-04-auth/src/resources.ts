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
  type NoteScope,
} from "./notes.js";
import { hasScope, type CallerContext } from "./tenant.js";

const MAX_LISTED_RESOURCES = 100;
const MAX_COMPLETION_RESULTS = 20;

function assertNotesReadScope(caller: CallerContext): void {
  if (!hasScope(caller, "notes:read")) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      'Forbidden (403): Missing required OAuth scope "notes:read". Reconnect and authorize "notes:read" to access note resources.',
    );
  }
}

/**
 * Registers the caller-scoped `note://{id}` resource template.
 *
 * Every `resources/list`, `resources/read`, and `completion/complete` call
 * requires the `notes:read` OAuth scope, is scoped strictly to
 * `org:<orgId>:user:<userId>:note:`, and is marked `cacheScope: "private"` so
 * one user's notes never leak to another user or company.
 */
export function registerNoteResources(
  server: McpServer,
  notesKv: KVNamespace,
  caller: CallerContext,
): void {
  const scope: NoteScope = {
    orgId: caller.orgId,
    userId: caller.userId,
  };

  const noteResourceTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      assertNotesReadScope(caller);

      try {
        const result = await listNotes(notesKv, scope, {
          limit: MAX_LISTED_RESOURCES,
        });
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
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error;
        }
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Unable to list note resources from storage right now. Retry in a moment.",
        );
      }
    },
    complete: {
      id: async (value) => {
        if (!hasScope(caller, "notes:read")) {
          return [];
        }

        try {
          const result = await listNotes(notesKv, scope, {
            limit: MAX_LISTED_RESOURCES,
          });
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
        "Read one of your own saved Stockroom sales account notes as plain text by note ID (note://{id}) to attach directly to conversation context. Requires notes:read scope.",
      mimeType: "text/plain",
      cacheHint: {
        ttlMs: 0,
        cacheScope: "private",
      },
    },
    async (uri, variables) => {
      assertNotesReadScope(caller);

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
        outcome = await getNote(notesKv, scope, id);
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
