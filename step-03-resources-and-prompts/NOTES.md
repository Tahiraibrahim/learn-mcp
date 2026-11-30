# Step 03: Resources and Prompts — Notes

**Live `/mcp` URL:** https://learn-mcp-step-03.tahiraibrahim.workers.dev/mcp

**Done when:** `learn-mcp-step-03` is deployed to Cloudflare Workers with its own dedicated Workers KV `NOTES` namespace, exposes the four notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`), publishes each note via the `note://{id}` resource template (with `resources/list`, `resources/read`, ID completion, and `notifications/resources/list_changed` on create/delete), offers the `summarize_notes` prompt with an optional `tag` argument, passes `npm run typecheck` and `npm test`, works in Claude and ChatGPT (or documents ChatGPT's current resource/prompt support + MCP Inspector verification) with screenshots (`claude.png`, `chatgpt.png`), and is tagged `step-03-done` on your fork.

**Client testing note:** Testing on Claude web (`claude.ai`). I do not have a paid ChatGPT plan for Developer Mode yet, so ChatGPT custom MCP testing is deferred unless Developer Mode is available on my account (MCP Inspector is used as the secondary verification target).

---

## The Three MCP Primitives and Who Controls Each

MCP separates server capabilities into three primitives based on **who decides when to use them**:

| Primitive | Controlled by | Wire methods | Role in Stockroom Notes (`learn-mcp-step-03`) |
| --- | --- | --- | --- |
| **Tools** | **Model** | `tools/list`, `tools/call` | Model-invoked actions and filtered queries (`list_notes`, `get_note`, `create_note`, `delete_note`) |
| **Resources** | **Host app / User** | `resources/list`, `resources/templates/list`, `resources/read`, `completion/complete` | Read-only data at fixed URIs (`note://{id}`) that a rep explicitly browses and attaches to chat context |
| **Prompts** | **User** | `prompts/list`, `prompts/get`, `completion/complete` | Named, parameterized message templates (`summarize_notes`) a manager picks from a menu/slash command to kick off a repeatable summary |

Keeping the tools alongside the resource template and prompt makes the same Workers KV notes reachable all three ways without duplicating storage or business logic.

---

## What This Server Exposes

- **Endpoint:** `/mcp` (Streamable HTTP via Cloudflare's stateless `createMcpHandler` from `agents/mcp/server` and MCP SDK v2 `@modelcontextprotocol/server`)
- **Storage:** Cloudflare Workers KV bound as `NOTES` (dedicated namespace for Step 03 so Step 02 remains isolated while graded)
- **Tools:**
  - `list_notes` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`)
  - `get_note` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`)
  - `create_note` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`) — triggers `mcpHandler.notify.resourcesChanged()` after saving
  - `delete_note` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`) — triggers `mcpHandler.notify.resourcesChanged()` after deleting
- **Resource Template & Resources:**
  - `note://{id}` (`account_note`, `mimeType: "text/plain"`)
  - `resources/list` enumerates up to 100 saved notes newest first from KV metadata (`uri`, human-readable `name`/`title`, category/account `description`, `mimeType`).
  - `resources/read` validates the note ID, reads the note from KV, and returns plain text with a clear `--- Note Body (user-authored data) ---` boundary. Missing notes throw `ResourceNotFoundError` (`-32602` with `data.uri` per MCP 2026-07-28).
  - `completion/complete` autocompletes `id` values for `note://{id}`.
- **Prompt:**
  - `summarize_notes` with optional string argument `tag` (autocompleting Stockroom's categories: `call`, `follow_up`, `pricing`, `order`, `general`, and also accepting any account name or topic keyword).
  - Returns a user prompt message instructing the model to filter/discover notes with `list_notes`, read matching notes via `note://{id}` resources (with `get_note` as fallback for hosts that don't expose resource reads to the model), and produce a structured manager summary.

---

## Why `notifications/resources/list_changed` Only Reaches Clients on the Same Handler

When `create_note` or `delete_note` runs, our server calls `mcpHandler.notify.resourcesChanged()`. Inside `createMcpHandler`, `notify` publishes onto the handler's default in-process `InMemoryServerEventBus`.

- **Who receives it:** Only clients that currently hold an open MCP 2026-07-28 `subscriptions/listen` SSE stream (`notifications: { resourcesListChanged: true }`) connected to **that exact Worker isolate and handler instance**.
- **Who does not receive it:** Clients connected to a different Cloudflare edge isolate, clients using legacy 2025 stateless HTTP requests (no open listen stream), or clients that reconnect later.
- **Why this is fine for Step 03:** Cloudflare Workers are stateless and distributed across many isolates. Most MCP hosts re-fetch `resources/list` when a user opens the attachment picker anyway, and this step is meant to teach the MCP notification contract without prematurely adding stateful coordination. When cross-isolate fan-out or strongly consistent live subscriptions are actually required, Cloudflare **Durable Objects** (Step 11) or a shared pub/sub bus (`ServerEventBus`) provide the single coordination point.

---

## Why MCP Prompts Are Rarely Used Today vs. Skills Over MCP (Step 10)

MCP prompts remain part of the specification (not deprecated), so knowing how they work is essential—especially for older or custom clients—but in real production servers they have largely fallen out of use in favor of **Skills served over MCP** (built in Step 10):

| Dimension | MCP Prompt (`prompts/get`, Step 03) | Skill over MCP (`skill://` resource, Step 10) |
| --- | --- | --- |
| **Who picks it** | **The user** must know the prompt exists and manually invoke it from a slash menu or prompt picker. | **The model** discovers the skill catalog and loads the right skill automatically when user intent matches. |
| **When it loads** | Only when explicitly clicked/typed by a human, inserting canned user messages into the chat. | On demand (progressive disclosure): the model sees concise skill metadata upfront and reads the full `skill://` resource via `resources/read` only when needed. |
| **Client portability** | Uneven: many clients hide prompts in nested menus or do not expose prompt pickers at all (especially across web, mobile, and third-party hosts). | Works everywhere: skills are built on standard resources/tools and natural-language requests ("summarize this week's pricing notes"), so users never need special prompt UI chrome. |
| **Richness & governance** | Flat string-only arguments and a short message template. | Full procedural playbooks, reference templates, checklists, and tenant-scoped (`org:<orgId>`) company workflows. |

---

## Whole-Server Review: Tool, Resource, or Prompt?

Reviewing every feature in `learn-mcp-step-03` against the MCP primitive decision rules:

| Feature | Current Primitive | Why This Primitive Fits | Should Anything Move? |
| --- | --- | --- | --- |
| `create_note` | **Tool** | Mutates state in Workers KV and requires model-extracted structured fields (`title`, `body`, `account`, `category`). Side effects always belong in tools. | **Stay as Tool.** |
| `delete_note` | **Tool** | Destructive state mutation (`destructiveHint: true`) requiring explicit user confirmation in the host UI. | **Stay as Tool** (add elicitation confirmation in Step 16). |
| `list_notes` | **Tool** | Parameterized, dynamic filtering (`account`, `category`, `limit`) that the model calls on demand during reasoning. Resources cannot take arbitrary query filters cleanly. | **Stay as Tool.** |
| `get_note` | **Tool** | Lets the model fetch a full note by ID on demand during a multi-step tool workflow, even in clients that don't let the model directly call `resources/read`. | **Keep as Tool** alongside the resource so model-driven workflows remain portable across all clients (including ChatGPT and clients with limited resource support). |
| `note://{id}` (`account_note`) | **Resource / Resource Template** | Read-only reference data with a stable address that a rep can browse and attach directly to a conversation before asking a question. | **Stay as Resource Template.** In Step 04/07, scope listed and readable URIs strictly to the authenticated user/tenant and return `cacheScope: "private"`. |
| `summarize_notes` | **Prompt** | One-click repeatable manager workflow ("summarize the week's notes") with an optional string `tag` filter. | **Good for Step 03**, but in production (Step 10) this recurring sales-summary playbook is better delivered as a **Skill over MCP** (`skill://summarize-notes`) so managers can simply ask in plain English without hunting for a prompt picker. |

---

## Security and Tenant-Isolation Scope (Step 03)

- **Pre-auth demo scope:** Authentication and multi-tenant company isolation arrive in Steps 4 and 7. Step 03 stores demo notes only and never accepts `orgId`, `userId`, or `tenantId` as input on any tool, resource, or prompt.
- **Ready for tenant scoping:** All KV keys go through `noteKvKey` (`src/notes.ts`), and `resources/list` + `resources/read` explicitly advertise `cacheHint: { ttlMs: 0, cacheScope: "private" }` so future per-user/per-company notes are never shared through intermediate caches.
- **Prompt & data boundaries:** Every tool and prompt schema uses `z.strictObject(...)`, KV records are validated for bounds and key/ID consistency on read, note bodies are delimited as `--- Note Body (user-authored data) ---` in both `get_note` and `resources/read`, and `summarize_notes` JSON-escapes user-provided `tag` values as literal filter data while forbidding mutating tools.
- **No secrets or cross-step coupling:** Dedicated KV namespace for Step 03 (isolated from Step 02), no secrets committed (`.dev.vars.example` only), and sanitized internal storage errors.

---

## Code Organization

Each file in `src/` maps cleanly to one responsibility so a reader can trace all three MCP primitives at a glance:

- `src/index.ts` — Cloudflare Worker entry point wiring `createMcpHandler` at `/mcp` and forwarding `mcpHandler.notify.resourcesChanged()`.
- `src/server.ts` — Per-request `McpServer` factory setting private cache hints and composing all three primitives.
- `src/notes.ts` — Workers KV persistence, Zod schemas, `noteKvKey`, `noteResourceUri`, and delimited plain-text note formatting.
- `src/tools.ts` — **Primitive 1 (Tools):** `list_notes`, `get_note`, `create_note`, and `delete_note`.
- `src/resources.ts` — **Primitive 2 (Resources):** `note://{id}` resource template (`resources/list`, `resources/read`, and ID autocompletion).
- `src/prompts.ts` — **Primitive 3 (Prompts):** `summarize_notes` prompt with optional `tag` argument and category autocompletion.

---

## Run Locally, Type-Check, and Test

```bash
cd step-03-resources-and-prompts
npm install
npm run typecheck   # runs: wrangler types && tsc (TypeScript 7, noEmit)
npm test            # runs: vitest run (Workers runtime via @cloudflare/vitest-plugin)
npm run dev         # local Worker at http://localhost:8787/mcp with simulated KV
```

---

## Testing in MCP Inspector, Claude, and ChatGPT

### 1. MCP Inspector (local or deployed)
```bash
npx @modelcontextprotocol/inspector
```
1. Choose **Streamable HTTP** and connect to `http://localhost:8787/mcp` (or the deployed `https://learn-mcp-step-03.tahiraibrahim.workers.dev/mcp`).
2. **Tools tab:** Call `create_note` twice (for example, a `pricing` note for `Karachi Foods` and a `follow_up` note for `Lahore Traders`).
3. **Resources tab:**
   - Click **List Templates** to verify `note://{id}` (`account_note`, `text/plain`).
   - Click **List Resources** to verify each saved note appears as `note://note_...`.
   - Click a note resource to run `resources/read` and verify the plain-text note output.
4. **Prompts tab:**
   - Click **List Prompts** to verify `summarize_notes` and its optional `tag` argument.
   - Run `summarize_notes` with `tag: "pricing"` and again with `tag` left blank to inspect the returned prompt messages.

### 2. Claude (`claude.ai` / Claude Desktop)
1. Add your deployed Step 03 `/mcp` URL as a custom connector in **Settings → Connectors**.
2. Create 2–3 notes in chat so KV has real Stockroom notes.
3. **Attach a note as a resource:** Click the **+** (Attach / Add from connector) menu in the chat composer, pick your Step 03 Stockroom connector, select a `note://...` account note resource, and ask Claude a question about it.
4. **Run the `summarize_notes` prompt:** Open the connector's prompts / slash menu (`+` → connector prompts or `/summarize_notes`), optionally enter `pricing` or `Karachi Foods` for `tag`, and run it.
5. Save screenshot(s) as `claude.png` (cropping out any private info).

### 3. ChatGPT (Custom MCP Server)
- Connect the deployed `/mcp` URL under ChatGPT's custom MCP connector settings (if available on your plan).
- Test attaching a resource and invoking `summarize_notes`. If ChatGPT does not surface MCP resources or prompts in its UI yet, record the observed behavior here and capture your verification in `chatgpt.png` (or from MCP Inspector as noted in the Step 03 checklist).

---

## Create Dedicated KV Namespace and Deploy

```bash
cd step-03-resources-and-prompts
npx wrangler kv namespace create learn-mcp-step-03-NOTES
# Paste the returned id into wrangler.jsonc under kv_namespaces[0].id (binding: "NOTES")
npm run deploy
```

Deployed live endpoint: https://learn-mcp-step-03.tahiraibrahim.workers.dev/mcp
