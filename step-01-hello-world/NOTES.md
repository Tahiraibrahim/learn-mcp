# Step 01: Hello World — Notes

**Live `/mcp` URL:** https://learn-mcp-step-01.tahiraibrahim.workers.dev/mcp

**Done when:** `learn-mcp-step-01` is deployed to Cloudflare Workers with a working `/mcp` endpoint exposing `greet` and `get_time`, passes `npm run typecheck` and `npm test` (including 20 concurrent calls with no cross-request leakage), works in Claude and ChatGPT with screenshots (`claude.png`, `chatgpt.png`), and is tagged `step-01-done` on your fork.

**Client testing note:** Testing on Claude web (`claude.ai`). I do not have a paid ChatGPT plan for Developer Mode yet, so ChatGPT custom MCP testing is deferred unless Developer Mode is available on my account.

---

## What This Server Exposes

- **Endpoint:** `/mcp` (Streamable HTTP via Cloudflare's stateless `createMcpHandler` from `agents/mcp/server` and MCP SDK v2 `@modelcontextprotocol/server`)
- **Tools:**
  - `greet` — returns a personalized greeting for a required `name` string.
  - `get_time` — returns the current time in an optional IANA `timezone` (defaults to `UTC`).

---

## Run Locally

```bash
cd step-01-hello-world
npm install
npm run dev
```

The Worker starts at `http://localhost:8787`, serving MCP at `http://localhost:8787/mcp`.

To inspect locally with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, connect, then test **List Tools** and call `greet` and `get_time`.

---

## Type-Check and Test

```bash
npm run typecheck   # runs: wrangler types && tsc (TypeScript 7, noEmit)
npm test            # runs: vitest run (Workers runtime via @cloudflare/vitest-plugin)
```

The test suite includes a concurrency test that sends 20 concurrent `tools/call` requests to `greet` with distinct names and verifies each response returns only its own name.

### Why `McpServer` Is Created Inside the Factory

`createMcpHandler(createServer)` creates the HTTP handler once at module load, while `createServer()` builds a fresh `McpServer` instance on every request. If a single `McpServer` instance were shared in module scope across requests, concurrent requests would collide on the server's active transport binding (`server.connect(transport)`), causing connection errors or cross-request response/context leaks.

---

## Deploy

```bash
npx wrangler login
npm run deploy
```

Deployed live endpoint: https://learn-mcp-step-01.tahiraibrahim.workers.dev/mcp
