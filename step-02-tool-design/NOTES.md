# Step 02: Designing Good Tools — Notes

**Live `/mcp` URL:** https://learn-mcp-step-02.tahiraibrahim.workers.dev/mcp

**Done when:** `learn-mcp-step-02` is deployed to Cloudflare Workers with a Workers KV `NOTES` binding exposing `list_notes`, `get_note`, `create_note`, and `delete_note` (with tight Zod schemas, `structuredContent`, full tool annotations, and recoverable errors), includes the Bad vs. Good comparison (`src/bad-tool-example.ts` and `TOOL_DESIGN_COMPARISON.md`), passes `npm run typecheck` and `npm test`, works in Claude and ChatGPT with screenshots (`claude.png`, `chatgpt.png`), and is tagged `step-02-done` on your fork.

**Client testing note:** Testing on Claude web (`claude.ai`). I do not have a paid ChatGPT plan for Developer Mode yet, so ChatGPT custom MCP testing is deferred unless Developer Mode is available on my account.

---

## What This Server Exposes

- **Endpoint:** `/mcp` (Streamable HTTP via Cloudflare's stateless `createMcpHandler` from `agents/mcp/server` and MCP SDK v2 `@modelcontextprotocol/server`)
- **Storage:** Cloudflare Workers KV bound as `NOTES`
- **Tools:**
  - `list_notes` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`) — lists compact note summaries sorted newest first, with optional `account`, `category`, and `limit` (1–50, default 20) filters.
  - `get_note` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`) — fetches one full account note (including `body`) by exact note ID (`note_...`).
  - `create_note` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`) — creates and persists a new sales account note in KV and returns the saved record with its generated ID.
  - `delete_note` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`) — permanently deletes a note by exact note ID after checking existence, returning a recoverable error if missing.

---

## Why Workers KV Instead of Worker Memory

Cloudflare runs Workers across multiple isolates and edge locations. Any `Map` or array kept in module memory disappears on isolate recycle and diverges across concurrent instances, so a note created in one tool call could vanish on the next call.

Storing notes in Workers KV (`NOTES`) keeps the Worker strictly stateless while making saved notes readable from every copy of the Worker. KV is eventually consistent (updates can take up to ~60 seconds to propagate globally), which is a good fit for demo account notes; structured business records move to Neon Postgres in Step 05. Each note's compact summary is also stored in KV key metadata so `list_notes` stays within Workers subrequest limits without doing N separate `get()` calls.

---

## How Claude and ChatGPT Use Tool Annotations

Tool annotations tell the MCP host about side effects so it can choose safe permission defaults:

- **`readOnlyHint: true`** (`list_notes`, `get_note`): Signals that the tool does not modify state, allowing hosts like Claude and ChatGPT to auto-approve or streamline read calls.
- **`destructiveHint: true`** (`delete_note`): Signals permanent data deletion so hosts prompt the user with a prominent confirmation dialog before executing.
- **`idempotentHint`** (`true` on reads, `false` on create/delete): Tells hosts whether retrying a call on a transient error is safe without creating duplicate notes or failing on an already-deleted ID.
- **`openWorldHint: false`**: Indicates all four tools operate only on Stockroom's internal KV store rather than calling arbitrary external web endpoints.
- **`title`**: Gives users a clear human-readable action label in confirmation prompts.

---

## Security and Tenant-Isolation Scope (Step 02)

- **Pre-auth demo scope:** Authentication and multi-tenant company isolation arrive in Steps 4 and 7. Step 02 stores demo notes only and deliberately never accepts `userId`, `orgId`, or `tenantId` as tool input.
- **Ready for tenant scoping:** All KV keys are built through a single helper (`noteKvKey` in `src/notes.ts`), so Step 4/7 can scope keys under `org:<orgId>:...` in one place.
- **Input & output guardrails:** Every tool uses `z.strictObject(...)` (rejecting unknown/hallucinated keys early), validates length and control-character constraints on both write and read, delimits user-authored note bodies as data (`--- Note Body (user-authored data) ---`), and catches storage exceptions without leaking internal details.

---

## Bad vs. Good Tool Design Comparison

- Anti-pattern example (not registered on the live server): [`src/bad-tool-example.ts`](./src/bad-tool-example.ts)
- Side-by-side breakdown: [`TOOL_DESIGN_COMPARISON.md`](./TOOL_DESIGN_COMPARISON.md)

---

## Run Locally, Type-Check, and Test

```bash
cd step-02-tool-design
npm install
npm run typecheck   # runs: wrangler types && tsc (TypeScript 7, noEmit)
npm test            # runs: vitest run (Workers runtime via @cloudflare/vitest-plugin)
npm run dev         # local Worker at http://localhost:8787/mcp with simulated KV
```

To inspect locally with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, connect to `http://localhost:8787/mcp`, inspect **List Tools** (verify descriptions, schemas, and annotations), and test all four tools.

---

## Create KV Namespace and Deploy

Create the remote Workers KV namespace (once) and paste the returned `id` into `wrangler.jsonc` under `kv_namespaces`:

```bash
npx wrangler kv namespace create NOTES
```

Then deploy the Worker:

```bash
npm run deploy
```

Deployed live endpoint: https://learn-mcp-step-02.tahiraibrahim.workers.dev/mcp

---

## Five Realistic Prompts to Test Tool Selection in Claude and ChatGPT

Use these prompts in sequence to verify the model picks the right tool and parameters every time:

1. **Create a pricing note (`create_note`):**
   > "Save an account note for Karachi Foods under pricing: Ali called and wants our updated Q4 price list sent over on Friday."
2. **Create a second note in a different category (`create_note`):**
   > "Log a follow-up note for Lahore Traders: follow up with Sara next Tuesday about their bulk rice order delivery slot."
3. **List and filter notes (`list_notes`):**
   > "Show me all pricing notes we have for Karachi Foods."
4. **Read full note details (`get_note`):**
   > "Pull up the full text of that Karachi Foods pricing note."
5. **Delete a note and verify confirmation + error recovery (`delete_note`):**
   > "Delete the Lahore Traders follow-up note—and also try deleting note ID `note_00000000-0000-0000-0000-000000000000` so I can see how missing notes are handled."
