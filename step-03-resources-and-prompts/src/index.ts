import { env } from "cloudflare:workers";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.js";

// The handler is created once at module startup; it invokes the factory on
// every incoming request so no per-request state lives in module scope.
// Passing notify.resourcesChanged lets create_note and delete_note publish
// notifications/resources/list_changed to any open subscriptions/listen stream
// attached to this handler instance.
const mcpHandler: StatelessMcpHandler = createMcpHandler(
  () =>
    createServer(env.NOTES, {
      onResourcesChanged: () => mcpHandler.notify.resourcesChanged(),
    }),
  {
    route: "/mcp",
  },
);

export default {
  fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
