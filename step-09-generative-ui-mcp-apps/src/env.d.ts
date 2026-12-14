// Augment the Wrangler-generated Env types with runtime secrets provided via
// `wrangler secret put` (deployed) or `.dev.vars` (local dev), so
// `npm run typecheck` succeeds cleanly on any machine without `.dev.vars`.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    EMBEDDER_MODE?: string;
  }
}

interface Env {
  BETTER_AUTH_SECRET: string;
  EMBEDDER_MODE?: string;
}
