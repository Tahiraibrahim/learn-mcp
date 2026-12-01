# Step 04: Adding Authorization with Better Auth and D1 — Notes

**Live `/mcp` URL:** https://learn-mcp-step-04.tahiraibrahim.workers.dev/mcp

**Milestone 1 Project Defence Video:** https://youtu.be/B3ZrPOiUHDI

**Client verification:** Verified live OAuth sign-up (`/login`), `/consent`, `create_note`, `list_notes`, and `list_company_members` in `claude.ai` (`claude.png`).

**Done when:** `learn-mcp-step-04` is deployed to Cloudflare Workers with its own dedicated D1 auth database (`learn-mcp-step-04-auth`) and dedicated Workers KV namespace (`learn-mcp-step-04-NOTES`), protects `/mcp` with Better Auth 1.7 OAuth 2.1 (RFC 9728 + RFC 8414 discovery, CIMD preferred with public DCR fallback, RFC 8707 audience validation, and live D1 membership/role checks on every request), auto-creates a personal company on first sign-up, scopes every note key and `note://{id}` resource strictly to `org:<orgId>:user:<userId>:note:<noteId>`, enforces admin-only access on `list_company_members`, passes `npm run typecheck` and `npm test` (including isolation, 401/403, and live demotion/removal tests), works in Claude (and ChatGPT or MCP Inspector with documented client support) with cropped screenshots (`claude.png`, `chatgpt.png`), includes the Milestone 1 defence video link above, and is tagged `step-04-done` on your fork.

---

## Architecture Overview

| Layer | Technology / Binding | Purpose |
| --- | --- | --- |
| **Worker** | `learn-mcp-step-04` (`createMcpHandler` from `agents/mcp/server`, MCP SDK v2) | Stateless Streamable HTTP MCP server at `/mcp` plus OAuth 2.1 Authorization Server |
| **Auth Framework** | Better Auth `1.7.29` (`jwt`, `organization`, `@better-auth/mcp`, `@better-auth/cimd`) | Single OAuth 2.1 authorization server, JWKS signing, companies & roles, CIMD + DCR |
| **Auth Database** | Cloudflare D1 (`AUTH_DB`, `migrations/0001_better_auth.sql`) | Stores **auth data only**: users, sessions, accounts, JWKS, OAuth clients/tokens/consents, organizations, and members |
| **Notes Store** | Cloudflare Workers KV (`NOTES`, dedicated Step 04 namespace) | Stores per-user sales notes under `org:<orgId>:user:<userId>:note:<noteId>` |

### How Identity & Tenant Isolation Work End to End

1. **Discovery (`401` -> RFC 9728 -> RFC 8414):** An unauthenticated call to `/mcp` receives HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`. Clients read protected-resource metadata and follow `authorization_servers` to `<origin>/api/auth` (also served at root `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`).
2. **Sign-In, Company Selection, and Consent:** Better Auth redirects the browser to `/login` (email/password sign-in or sign-up). On a user's first sign-up/sign-in, `ensurePersonalCompanyForUser()` creates a personal company in D1 with role `admin`. If a user belongs to multiple companies, `postLogin` redirects to `/select-organization` so they pick which company to connect. Consent (`/consent`) records `referenceId = activeOrganizationId`.
3. **Token Binding (`org_id` + `aud`):** When the authorization code is exchanged at `/api/auth/oauth2/token`, Better Auth signs a JWT with `aud = <origin>/mcp` (RFC 8707) and our `customAccessTokenClaims` callback embeds `org_id = referenceId` after confirming membership. There is **no** `switch_company` tool, and no tool, resource, or prompt accepts `orgId` or `userId` as input (`z.strictObject` rejects any extra argument).
4. **Live Re-Check on Every Request:** `authenticateMcpRequest()` verifies the JWT signature (in-process against Better Auth's JWKS), issuer, exact `/mcp` audience, and expiry, then queries D1's `member` table for `(org_id, sub)` on **every** `/mcp` call. If a user was demoted from `admin` to `member` or removed from the company, the change takes effect immediately on the very next tool call without waiting for token expiration.
5. **Scoped Workers KV Keys:** All note reads, writes, lists, deletions, `note://{id}` resource reads, and ID completions pass through `noteKeyPrefix({ orgId, userId })` (`org:<orgId>:user:<userId>:note:`), so one user can never list, read, autocomplete, or delete another user's notes — even within the same company.

---

## Client Registration: CIMD vs. DCR

- **CIMD (preferred per MCP 2026-07-28):** Enabled via `@better-auth/cimd` (`metadataProfile: "mcp-2026-07-28"`), advertising `client_id_metadata_document_supported: true`. Clients identify themselves with an HTTPS URL pointing to their metadata JSON instead of creating database client rows on every connect. Our edge-safe `workersCimdFetch` enforces HTTPS-only, GET/HEAD-only, public host validation, and `redirect: "manual"`, paired with Cloudflare's `global_fetch_strictly_public` compatibility flag to prevent SSRF and DNS rebinding.
- **Public DCR (spec-allowed fallback):** Enabled via `allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`, and `clientRegistrationDefaultApplicationType: "infer"` so clients that still use RFC 7591 Dynamic Client Registration (such as older MCP Inspector releases or clients rolling out CIMD) connect smoothly, including `http://localhost` loopback callbacks for native/local test clients while keeping strict web redirect rules.
- **What Claude and ChatGPT use:** Claude supports both CIMD (`oauth_cimd`, preferred for directory connectors) and DCR (`oauth_dcr`) using callback `https://claude.ai/api/mcp/auth_callback`. ChatGPT custom MCP connectors historically use DCR and are adopting CIMD as the 2026-07-28 profile rolls out. Supporting CIMD first with public DCR fallback ensures all target clients work without manual client pre-registration.

---

## Single Sign-On (SSO) and Enterprise-Managed Authorization

Stockroom's larger customers ask for company-account sign-in (Okta, Microsoft Entra ID). Here is how the two enterprise models build on this Step 04 foundation without replacing our authorization rules:

1. **Company SSO (`@better-auth/sso` — interactive browser sign-in):**
   - Adding Better Auth's open-source `@better-auth/sso` plugin lets each customer company register its own OIDC or SAML identity provider linked to its `organization` record in D1.
   - When an employee connects from Claude or ChatGPT, the MCP OAuth flow still runs through our Worker's Better Auth server, but on `/login` the employee signs in via their company's IdP instead of a local password.
   - **Separation of concerns:** SSO proves *who* the person is (and stops access when IT disables their corporate account); our server still owns the MCP OAuth token, `org_id` binding, D1 membership/role checks (`admin` vs `member`), and tenant-scoped KV/database access.
2. **Enterprise-Managed Authorization (MCP Extension — admin-governed, zero consent screen):**
   - Unlike interactive SSO (where each employee clicks through a browser login and OAuth consent prompt), [Enterprise-Managed Authorization](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization) lets a company's IdP (e.g., Okta) authorize the MCP server once for approved employees.
   - At runtime, the AI host requests an Identity Assertion Authorization Grant (**ID-JAG**, RFC 7523 / OAuth Token Exchange) from the company's IdP and presents it directly to our auth server's token endpoint (`urn:ietf:params:oauth:grant-type:jwt-bearer`) — no user consent screen required.
   - **What our auth server would need to accept an ID-JAG:**
     1. Fetch and cache the company IdP's published JWKS (via an SSRF-safe transport) and verify the ID-JAG signature.
     2. Strictly validate `iss` (registered company IdP issuer), `aud` (our authorization server issuer), `resource` (our `/mcp` resource URL), `exp`/`iat`, and single-use `jti` replay protection.
     3. Map the verified `sub` (and verified `email` for linking existing accounts) to our local `user` and that IdP's bound `organization` (`orgId`) in D1, checking live company membership/role.
     4. Mint our own standard short-lived, resource-bound MCP access token (`aud = <origin>/mcp`, `org_id = <orgId>`) — never passing the IdP's assertion through to tools.
   - Better Auth 1.7 provides `extendOAuthProvider()` for custom extension grants and `consumeClientAssertion()` for single-use `jti` replay protection, which gives a clean hook to add an ID-JAG grant once we onboard an enterprise IdP.

---

## Security Review Summary (Step 04 Audit)

| Area | Check & Controls Implemented |
| --- | --- |
| **Token Validation & Scopes** | In-process JWKS signature verification via `requireMcpAuth`, strict `iss` (`<origin>/api/auth`), strict RFC 8707 `aud` (`<origin>/mcp`), expiry check, `challengeScopes: ["notes:read", "notes:write"]` on 401 challenges, and live D1 membership/role + OAuth scope enforcement on every `/mcp` call (`notes:read` for `list_notes`, `get_note`, `note://{id}` resources, and `list_company_members`; `notes:write` for `create_note` and `delete_note`). Tested with read-only, write-only, scope-less, and non-`/mcp` JWTs. |
| **Redirect URIs & CIMD SSRF** | Exact redirect URI matching enforced by Better Auth (tested against unregistered attacker `redirect_uri`); PKCE `S256` required. `workersCimdFetch` uses Better Auth's RFC 6890 / IANA `classifyHost` (IPv4, IPv6, IPv4-mapped IPv6, NAT64, 6to4, cloud metadata, trailing DNS dots), rejects single-label/`.local`/`.internal` FQDNs, enforces a 5-second timeout, and refuses redirects (`redirect: "manual"`), backed by Cloudflare's `global_fetch_strictly_public` flag. |
| **Secret Handling** | `BETTER_AUTH_SECRET` required to be >= 32 chars (fails closed otherwise); never committed (`.dev.vars` gitignored, `.dev.vars.example` placeholders only). `BETTER_AUTH_URL` explicitly configured and rejects the `YOUR_SUBDOMAIN` placeholder to prevent `Host`-header spoofing or misconfigured deploys. |
| **CORS & CSRF** | Wildcard `Access-Control-Allow-Origin: *` (no `Allow-Credentials`) applied only to public discovery, non-cookie OAuth protocol endpoints, and Bearer-authenticated `/mcp` (exposing `WWW-Authenticate` + `nosniff`). Cookie-authenticated endpoints (`/sign-in/*`, `/sign-up/*`, `/oauth2/consent`, `/oauth2/continue`, `/organization/*`) have NO wildcard CORS and enforce Better Auth `Origin` CSRF validation (tested with `Origin: https://evil.example` -> `403`). |
| **Auth HTML Pages & Notifications** | `/login`, `/select-organization`, and `/consent` verify signed `oauth_query` parameters, escape HTML and inline JSON (`<`/`>`/`&` escaped against `</script>` breakout), attach a fresh per-response CSP nonce (`script-src 'nonce-...'`, no `script-src 'unsafe-inline'`), and send `Cache-Control: no-store`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `frame-ancestors 'none'`. Removed cross-user `resources/list_changed` broadcast on the shared isolate bus so one user's writes never signal another user or company. |

---

## Code Organization

- `migrations/0001_better_auth.sql` — Numbered Cloudflare D1 migration generated from Better Auth 1.7.29's exact schema (`user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, and OAuth provider tables/indexes).
- `src/tenant.ts` — Per-request `CallerContext` (`AsyncLocalStorage`), admin role check, atomic personal-company provisioning (`INSERT OR IGNORE`), and D1 live membership/company-member queries (with bounded `LIMIT` pagination).
- `src/auth.ts` — Auth config validation, `workersCimdFetch` SSRF guard, Better Auth `1.7.29` factory (`jwt`, `organization`, `@better-auth/mcp`, `@better-auth/cimd`), and `authenticateMcpRequest()`.
- `src/auth-pages.ts` — Hardened HTML pages for `/login`, `/select-organization`, and `/consent` (matching `consentReferenceId` company resolution).
- `src/notes.ts` — Scoped Workers KV persistence (`org:<orgId>:user:<userId>:note:<noteId>`), input bounds, and delimited plain-text note formatting.
- `src/tools.ts` — Four caller-scoped note tools (`list_notes`, `get_note`, `create_note`, `delete_note`) plus admin-only `list_company_members`.
- `src/resources.ts` — Caller-scoped `note://{id}` resource template with `cacheScope: "private"`.
- `src/prompts.ts` — `summarize_notes` prompt with optional `tag` argument.
- `src/server.ts` — Per-request `McpServer` factory bound to verified `CallerContext`.
- `src/index.ts` — Worker router serving discovery metadata, `/api/auth/*`, auth UI pages, and OAuth-protected `/mcp`.
- `test/server.test.ts` — Workers-runtime integration & security test suite.

---

## Local Verification Commands

```bash
cd step-04-auth
npm install
npm run typecheck   # runs: wrangler types && tsc (TypeScript 7, noEmit)
npm test            # runs: vitest run (Workers runtime + D1 migrations + KV)
```

For local dev (`npm run dev`), copy `.dev.vars.example` to `.dev.vars` (gitignored), set a random 32+ char `BETTER_AUTH_SECRET`, apply local D1 migrations (`npm run db:migrate:local`), and start `npm run dev`.

---

## Cloudflare Provisioning & Deploy Checklist (Run Only When Ready)

```bash
cd step-04-auth
# 1. Create dedicated Step 04 D1 database and KV namespace
npx wrangler d1 create learn-mcp-step-04-auth
npx wrangler kv namespace create learn-mcp-step-04-NOTES

# 2. Paste the real database_id, KV id, and your deployed BETTER_AUTH_URL into wrangler.jsonc
# 3. Apply D1 migrations to remote database
npm run db:migrate:remote

# 4. Set the production signing secret (never commit it)
npx wrangler secret put BETTER_AUTH_SECRET

# 5. Deploy the Worker
npm run deploy
```

### Client Sign-In Checklist (After Deploy)
1. **Claude (`claude.ai` / Claude Desktop):** Add `https://learn-mcp-step-04.tahiraibrahim.workers.dev/mcp` as a custom connector -> complete OAuth sign-up on `/login` and approve `/consent` -> test `create_note`, `list_notes`, `get_note`, `note://{id}` resource attachment, and `list_company_members` (succeeds as admin of your personal company). Save cropped screenshot as `claude.png`.
2. **ChatGPT / Secondary Verification:** Connect the same `/mcp` URL as a custom MCP server in ChatGPT (or MCP Inspector if Developer Mode is unavailable on your plan, documenting support status here) -> sign in and verify notes + `list_company_members`. Save cropped screenshot as `chatgpt.png`.
3. **Milestone 1 Project Defence (<= 5 min):** Record yourself walking through: (1) the deployed server working in Claude/ChatGPT, (2) one tool end to end (`create_note` or `list_company_members`), (3) one tenant-isolation decision (how `org_id` is pinned from the verified token and scopes `org:<orgId>:user:<userId>:note:<noteId>`), and (4) one change/fix you made during review. Add the link at the top of this file before tagging `step-04-done`.
