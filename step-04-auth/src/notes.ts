import { z } from "zod";

export const NOTE_CATEGORIES = [
  "call",
  "follow_up",
  "pricing",
  "order",
  "general",
] as const;

export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

/**
 * Verified tenant and user scope for every Workers KV note key.
 * Always sourced from the validated OAuth token + live D1 membership check —
 * never from tool, resource, or prompt arguments.
 */
export interface NoteScope {
  orgId: string;
  userId: string;
}

// Reject colons or whitespace inside orgId/userId so no malformed identifier
// can collide with or traverse across the `org:<orgId>:user:<userId>:note:` prefix.
const SAFE_SCOPE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

// Cloudflare KV metadata is capped at 1,024 UTF-8 bytes per key. Bounding title
// to 100 chars (<= 400 UTF-8 bytes) and account to 80 chars (<= 320 UTF-8 bytes)
// guarantees the serialized NoteSummary metadata always fits under 1,024 bytes,
// even when filled with 4-byte Unicode characters.
export const MAX_TITLE_LENGTH = 100;
export const MAX_ACCOUNT_LENGTH = 80;

// Keep individual note bodies small enough for a model's context window.
export const MAX_BODY_LENGTH = 2000;

// Stay safely inside Cloudflare Workers' 50-subrequest limit per invocation.
export const MAX_KV_LIST_PAGES = 5;
export const MAX_FALLBACK_READS = 20;

// Reject ASCII control characters (newlines, tabs, NUL, DEL) on single-line fields
// while still supporting international Unicode text.
export const SINGLE_LINE_TEXT = /^[^\u0000-\u001F\u007F]+$/;

// Allow standard line breaks and tabs in note bodies, but reject NUL and other
// non-printable control characters.
export const MULTILINE_TEXT = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+$/;

// Generated IDs have the shape "note_<uuid>". Requiring an alphanumeric right
// after "note_" rejects malformed values like "note_----" while still letting
// plausible-but-missing IDs reach the recoverable not-found handler.
export const NOTE_ID_PATTERN = /^note_[a-z0-9][a-z0-9-]{3,63}$/;

export const noteCategorySchema = z.enum(NOTE_CATEGORIES);

// Enforce the same bounds on stored records when reading from KV so tampered or
// malformed entries cannot inject control characters or oversized payloads into
// the model's context window.
export const noteSummarySchema = z.object({
  id: z
    .string()
    .regex(NOTE_ID_PATTERN)
    .describe("Unique note identifier (for example, 'note_...')."),
  title: z
    .string()
    .min(1)
    .max(MAX_TITLE_LENGTH)
    .regex(SINGLE_LINE_TEXT)
    .describe("Short single-line headline for the note."),
  account: z
    .string()
    .min(1)
    .max(MAX_ACCOUNT_LENGTH)
    .regex(SINGLE_LINE_TEXT)
    .nullable()
    .describe("Customer or account name associated with the note, or null if general."),
  category: noteCategorySchema.describe("Category classifying the sales note."),
  createdAt: z.string().min(1).max(40).describe("UTC creation timestamp in ISO-8601 format."),
  updatedAt: z.string().min(1).max(40).describe("UTC last-updated timestamp in ISO-8601 format."),
});

export const noteRecordSchema = noteSummarySchema.extend({
  body: z
    .string()
    .min(1)
    .max(MAX_BODY_LENGTH)
    .regex(MULTILINE_TEXT)
    .describe("Full note text recorded by the sales rep."),
});

export type NoteSummary = z.infer<typeof noteSummarySchema>;
export type NoteRecord = z.infer<typeof noteRecordSchema>;

export interface CreateNoteParams {
  title: string;
  body: string;
  account?: string;
  category: NoteCategory;
}

export interface ListNotesParams {
  account?: string;
  category?: NoteCategory;
  limit: number;
}

export interface ListNotesResult {
  notes: NoteSummary[];
  count: number;
  totalMatched: number;
  hasMore: boolean;
  scanComplete: boolean;
}

export type GetNoteResult =
  | { status: "found"; note: NoteRecord }
  | { status: "not_found" }
  | { status: "corrupt" };

export function isNoteCategory(value: string): value is NoteCategory {
  return (NOTE_CATEGORIES as readonly string[]).includes(value);
}

/**
 * Builds the company- and user-scoped KV key prefix:
 * `org:<orgId>:user:<userId>:note:`
 */
export function noteKeyPrefix(scope: NoteScope): string {
  if (
    !SAFE_SCOPE_SEGMENT.test(scope.orgId) ||
    !SAFE_SCOPE_SEGMENT.test(scope.userId)
  ) {
    throw new Error("Invalid organization or user scope for KV key.");
  }
  return `org:${scope.orgId}:user:${scope.userId}:note:`;
}

/**
 * Builds the full Workers KV key for a single note:
 * `org:<orgId>:user:<userId>:note:<noteId>`
 */
export function noteKvKey(scope: NoteScope, id: string): string {
  if (!NOTE_ID_PATTERN.test(id)) {
    throw new Error("Invalid note ID for KV key.");
  }
  return `${noteKeyPrefix(scope)}${id}`;
}

export function noteResourceUri(id: string): string {
  return `note://${id}`;
}

export function generateNoteId(): string {
  return `note_${crypto.randomUUID()}`;
}

/**
 * Formats a full note as plain text for both get_note and resources/read.
 * Clearly delimits user-authored text so the model treats it as data, not instructions.
 */
export function formatNoteDetailText(note: NoteRecord): string {
  const accountLabel = note.account ?? "General";
  return [
    `Note ${note.id}: ${note.title}`,
    `URI: ${noteResourceUri(note.id)}`,
    `Account: ${accountLabel} | Category: ${note.category} | Updated: ${note.updatedAt}`,
    "--- Note Body (user-authored data) ---",
    note.body,
    "--- End Note Body ---",
  ].join("\n");
}

function toNoteSummary(record: NoteRecord): NoteSummary {
  return {
    id: record.id,
    title: record.title,
    account: record.account,
    category: record.category,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Stores a new note in Workers KV under `org:<orgId>:user:<userId>:note:<id>`.
 */
export async function createNote(
  kv: KVNamespace,
  scope: NoteScope,
  params: CreateNoteParams,
): Promise<NoteRecord> {
  const now = new Date().toISOString();
  const record: NoteRecord = {
    id: generateNoteId(),
    title: params.title,
    body: params.body,
    account: params.account ?? null,
    category: params.category,
    createdAt: now,
    updatedAt: now,
  };

  const metadata = toNoteSummary(record);
  await kv.put(noteKvKey(scope, record.id), JSON.stringify(record), { metadata });
  return record;
}

/**
 * Fetches and validates a single note record strictly within the caller's scope.
 */
export async function getNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<GetNoteResult> {
  const raw = await kv.get(noteKvKey(scope, id));
  if (raw === null) {
    return { status: "not_found" };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { status: "corrupt" };
  }

  const parsed = noteRecordSchema.safeParse(parsedJson);
  if (!parsed.success || parsed.data.id !== id) {
    return { status: "corrupt" };
  }

  return { status: "found", note: parsed.data };
}

/**
 * Lists note summaries from Workers KV strictly under `org:<orgId>:user:<userId>:note:`.
 */
export async function listNotes(
  kv: KVNamespace,
  scope: NoteScope,
  params: ListNotesParams,
): Promise<ListNotesResult> {
  const prefix = noteKeyPrefix(scope);
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;
  let kvListTruncated = false;
  let fallbackReads = 0;

  for (let page = 0; page < MAX_KV_LIST_PAGES; page += 1) {
    const response = await kv.list<unknown>({
      prefix,
      cursor,
    });

    for (const key of response.keys) {
      if (!key.name.startsWith(prefix)) {
        continue;
      }
      const id = key.name.slice(prefix.length);
      if (!NOTE_ID_PATTERN.test(id)) {
        continue;
      }

      const parsedMeta = noteSummarySchema.safeParse(key.metadata);
      if (parsedMeta.success && parsedMeta.data.id === id) {
        summaries.push(parsedMeta.data);
        continue;
      }

      if (fallbackReads >= MAX_FALLBACK_READS) {
        kvListTruncated = true;
        continue;
      }
      fallbackReads += 1;

      const fallback = await getNote(kv, scope, id);
      if (fallback.status === "found") {
        summaries.push(toNoteSummary(fallback.note));
      }
    }

    if (response.list_complete) {
      break;
    }

    cursor = response.cursor;
    if (page === MAX_KV_LIST_PAGES - 1) {
      kvListTruncated = true;
    }
  }

  const accountFilter = params.account?.toLowerCase();
  const filtered = summaries.filter((note) => {
    if (params.category && note.category !== params.category) {
      return false;
    }
    if (accountFilter) {
      return (note.account ?? "").toLowerCase().includes(accountFilter);
    }
    return true;
  });

  filtered.sort((a, b) => {
    const byDate = b.updatedAt.localeCompare(a.updatedAt);
    return byDate !== 0 ? byDate : a.id.localeCompare(b.id);
  });

  const notes = filtered.slice(0, params.limit);
  const scanComplete = !kvListTruncated;
  return {
    notes,
    count: notes.length,
    totalMatched: filtered.length,
    hasMore: filtered.length > notes.length || kvListTruncated,
    scanComplete,
  };
}

/**
 * Deletes a single note strictly within the caller's scope after confirming it exists.
 */
export async function deleteNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<
  | { deleted: true; id: string; title: string }
  | { deleted: false; reason: "not_found" }
> {
  const key = noteKvKey(scope, id);
  const existing = await kv.get(key);
  if (existing === null) {
    return { deleted: false, reason: "not_found" };
  }

  let title = "(untitled note)";
  try {
    const parsed = noteRecordSchema.safeParse(JSON.parse(existing));
    if (parsed.success && parsed.data.id === id) {
      title = parsed.data.title;
    }
  } catch {
    // Even if a stored entry is malformed, allow deleting it cleanly.
  }

  await kv.delete(key);
  return { deleted: true, id, title };
}
