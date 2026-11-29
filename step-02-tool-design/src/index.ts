import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.js";

// The handler is created once at module startup; it invokes the factory on
// every incoming request so no per-request state lives in module scope.
const mcpHandler = createMcpHandler(() => createServer(env.NOTES), {
  route: "/mcp",
});

export default {
  fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
