import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.js";

// The handler is created once at module startup; it invokes createServer() on
// every incoming request so no per-request state lives in module scope.
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
