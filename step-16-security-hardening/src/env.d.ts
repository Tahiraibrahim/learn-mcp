// Augment the Cloudflare-generated Env types (`cf workers types`) with runtime secrets
// provided via `cf workers secrets update` (deployed) or `.dev.vars` (local dev), so
// `npm run typecheck` succeeds cleanly on any machine without `.dev.vars`.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    CONFIRM_SECRET?: string;
    EMBEDDER_MODE?: string;
    WEBHOOK_SIGNING_SECRET?: string;
  }
}

interface Env {
  BETTER_AUTH_SECRET: string;
  CONFIRM_SECRET?: string;
  EMBEDDER_MODE?: string;
  WEBHOOK_SIGNING_SECRET?: string;
}
