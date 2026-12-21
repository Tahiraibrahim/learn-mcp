import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { createAuth, resolveAuthConfig } from "./auth.js";
import {
  OrgActionError,
  acceptInvitationForSignedInUser,
  getInvitationForAcceptPage,
} from "./org-service.js";
import {
  ensurePersonalCompanyForUser,
  getActiveOrganizationIdForSession,
  getUserMemberships,
} from "./tenant.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Safely embeds a string inside an inline `<script>` tag by escaping `<`, `>`,
 * `&`, and line separators so user-controlled query parameters cannot break
 * out of the script element.
 */
function serializeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function htmlResponse(html: string, nonce: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}

function renderShell(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0f172a;
      color: #e2e8f0;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 24px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    }
    h1 { margin: 0 0 8px; font-size: 1.35rem; }
    p.sub { margin: 0 0 18px; color: #94a3b8; font-size: 0.92rem; line-height: 1.45; }
    .tabs { display: flex; gap: 8px; margin-bottom: 16px; }
    .tab {
      flex: 1;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid #475569;
      background: transparent;
      color: #cbd5e1;
      font-weight: 600;
      cursor: pointer;
    }
    .tab.active { background: #2563eb; border-color: #2563eb; color: #ffffff; }
    label { display: block; margin: 12px 0 6px; font-size: 0.85rem; color: #cbd5e1; }
    input[type="text"], input[type="email"], input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #475569;
      background: #0f172a;
      color: #f8fafc;
      font-size: 0.95rem;
    }
    .btn {
      width: 100%;
      margin-top: 16px;
      padding: 10px 14px;
      border-radius: 8px;
      border: none;
      background: #2563eb;
      color: #ffffff;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
    }
    .btn.secondary { background: #334155; color: #e2e8f0; }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-row { display: flex; gap: 10px; margin-top: 18px; }
    .btn-row .btn { margin-top: 0; }
    .error, .success {
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 0.88rem;
      display: none;
    }
    .error {
      background: rgba(239, 68, 68, 0.16);
      border: 1px solid rgba(239, 68, 68, 0.45);
      color: #fecaca;
    }
    .success {
      background: rgba(34, 197, 94, 0.16);
      border: 1px solid rgba(34, 197, 94, 0.45);
      color: #bbf7d0;
    }
    .meta-box {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 12px 14px;
      margin: 12px 0;
      font-size: 0.88rem;
    }
    .meta-row { margin: 6px 0; }
    .meta-label { color: #94a3b8; }
    .org-option {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px;
      margin: 8px 0;
      border-radius: 8px;
      border: 1px solid #334155;
      background: #0f172a;
      cursor: pointer;
    }
    .badge {
      margin-left: auto;
      font-size: 0.75rem;
      padding: 2px 8px;
      border-radius: 999px;
      background: #1d4ed8;
      color: #eff6ff;
    }
    .hidden { display: none; }
    ul.scopes { margin: 8px 0 0; padding-left: 20px; color: #cbd5e1; }
  </style>
</head>
<body>
  <main class="card">
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function renderInvalidRequestPage(message: string, status = 400): Response {
  const nonce = generateCspNonce();
  return htmlResponse(
    renderShell(
      "Authorization error",
      `<h1>Unable to Continue</h1>
      <p class="sub">${escapeHtml(message)}</p>`,
    ),
    nonce,
    status,
  );
}

async function isSignedOAuthQueryValid(
  rawQuery: string,
  secret: string,
): Promise<boolean> {
  if (!rawQuery) {
    return false;
  }
  return verifyOAuthQueryParams(rawQuery, secret);
}

async function lookupClientDisplayName(
  db: D1Database,
  clientId: string | null,
): Promise<string> {
  if (!clientId) {
    return "MCP Client";
  }
  const row = await db
    .prepare(`SELECT "name" FROM "oauthClient" WHERE "clientId" = ? LIMIT 1`)
    .bind(clientId)
    .first<{ name: string | null }>();
  return row?.name?.trim() || clientId;
}

function sanitizeRelativeRedirect(rawNext: string | null): string | null {
  if (!rawNext) {
    return null;
  }
  const trimmed = rawNext.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

async function renderLoginPage(
  url: URL,
  rawQuery: string,
  secret: string,
  db: D1Database,
): Promise<Response> {
  const hasOAuthQuery = await isSignedOAuthQueryValid(rawQuery, secret);
  const nextPath = hasOAuthQuery
    ? null
    : sanitizeRelativeRedirect(url.searchParams.get("next"));
  const clientName = hasOAuthQuery
    ? await lookupClientDisplayName(db, url.searchParams.get("client_id"))
    : null;

  const subtitle = clientName
    ? `Sign in or create a Stockroom account to connect <strong>${escapeHtml(clientName)}</strong>.`
    : "Sign in or create your Stockroom account. A personal company is created automatically on first sign-up.";

  const nonce = generateCspNonce();
  return htmlResponse(
    renderShell(
      "Sign in",
      `<h1>Stockroom Sign In</h1>
      <p class="sub">${subtitle}</p>
      <div class="tabs" role="tablist">
        <button type="button" class="tab active" id="tab-signin">Sign in</button>
        <button type="button" class="tab" id="tab-signup">Create account</button>
      </div>
      <form id="auth-form">
        <div id="name-wrap" class="hidden">
          <label for="name">Full name</label>
          <input id="name" name="name" type="text" autocomplete="name" placeholder="Amina Khan" />
        </div>
        <label for="email">Work email</label>
        <input id="email" name="email" type="email" autocomplete="email" required placeholder="amina@stockroom.example" />
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required minlength="8" placeholder="At least 8 characters" />
        <button type="submit" class="btn" id="submit-btn">Sign in</button>
        <div class="error" id="error-box" role="alert"></div>
        <div class="success" id="success-box" role="status"></div>
      </form>
      <script nonce="${nonce}">
        const oauthQuery = ${serializeInlineJson(hasOAuthQuery ? rawQuery : "")};
        const nextPath = ${serializeInlineJson(nextPath ?? "")};
        let mode = "signin";
        const tabSignin = document.getElementById("tab-signin");
        const tabSignup = document.getElementById("tab-signup");
        const nameWrap = document.getElementById("name-wrap");
        const nameInput = document.getElementById("name");
        const submitBtn = document.getElementById("submit-btn");
        const errorBox = document.getElementById("error-box");
        const successBox = document.getElementById("success-box");

        function setMode(next) {
          mode = next;
          const isSignup = mode === "signup";
          tabSignin.classList.toggle("active", !isSignup);
          tabSignup.classList.toggle("active", isSignup);
          nameWrap.classList.toggle("hidden", !isSignup);
          nameInput.required = isSignup;
          submitBtn.textContent = isSignup ? "Create account" : "Sign in";
          errorBox.style.display = "none";
          successBox.style.display = "none";
        }
        tabSignin.addEventListener("click", () => setMode("signin"));
        tabSignup.addEventListener("click", () => setMode("signup"));

        document.getElementById("auth-form").addEventListener("submit", async (event) => {
          event.preventDefault();
          errorBox.style.display = "none";
          successBox.style.display = "none";
          submitBtn.disabled = true;
          try {
            const email = document.getElementById("email").value.trim();
            const password = document.getElementById("password").value;
            const name = nameInput.value.trim();
            const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
            const payload = mode === "signup" ? { name, email, password } : { email, password };
            if (oauthQuery) payload.oauth_query = oauthQuery;

            const res = await fetch(endpoint, {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              throw new Error(data.message || data.error_description || data.error || "Authentication failed.");
            }
            if (data.url && typeof data.url === "string") {
              window.location.assign(data.url);
              return;
            }
            if (nextPath) {
              window.location.assign(nextPath);
              return;
            }
            successBox.style.display = "block";
            successBox.textContent = "Signed in. You can now connect this MCP server from Claude or ChatGPT.";
          } catch (err) {
            errorBox.style.display = "block";
            errorBox.textContent = err instanceof Error ? err.message : "Authentication failed.";
          } finally {
            submitBtn.disabled = false;
          }
        });
      </script>`,
    ),
    nonce,
  );
}

async function renderSelectOrganizationPage(
  request: Request,
  rawQuery: string,
  origin: string,
  secret: string,
  workerEnv: Env,
): Promise<Response> {
  if (!(await isSignedOAuthQueryValid(rawQuery, secret))) {
    return renderInvalidRequestPage(
      "This authorization request is missing or has expired. Start the connection again from your MCP client.",
    );
  }

  const auth = createAuth(workerEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return Response.redirect(`${origin}/login?${rawQuery}`, 302);
  }

  let memberships = await getUserMemberships(workerEnv.AUTH_DB, session.user.id);
  if (memberships.length === 0) {
    memberships = [
      await ensurePersonalCompanyForUser(workerEnv.AUTH_DB, session.user),
    ];
  }

  const activeOrgId = await getActiveOrganizationIdForSession(
    workerEnv.AUTH_DB,
    session.session.id,
    (session.session as { activeOrganizationId?: string | null })
      .activeOrganizationId,
  );

  const optionsHtml = memberships
    .map((membership, index) => {
      const checked =
        membership.organizationId === activeOrgId ||
        (!activeOrgId && index === 0)
          ? "checked"
          : "";
      return `<label class="org-option">
        <input type="radio" name="organizationId" value="${escapeHtml(membership.organizationId)}" ${checked} />
        <span>${escapeHtml(membership.organizationName)}</span>
        <span class="badge">${escapeHtml(membership.role)}</span>
      </label>`;
    })
    .join("\n");

  const nonce = generateCspNonce();
  return htmlResponse(
    renderShell(
      "Choose a company",
      `<h1>Choose Your Company</h1>
      <p class="sub">Signed in as <strong>${escapeHtml(session.user.email)}</strong>. Pick which Stockroom company this MCP connection may access. Your token will stay pinned to that company.</p>
      <form id="org-form">
        ${optionsHtml}
        <button type="submit" class="btn" id="continue-btn">Continue</button>
        <div class="error" id="error-box" role="alert"></div>
      </form>
      <script nonce="${nonce}">
        const oauthQuery = ${serializeInlineJson(rawQuery)};
        const continueBtn = document.getElementById("continue-btn");
        const errorBox = document.getElementById("error-box");

        document.getElementById("org-form").addEventListener("submit", async (event) => {
          event.preventDefault();
          errorBox.style.display = "none";
          continueBtn.disabled = true;
          try {
            const selected = document.querySelector('input[name="organizationId"]:checked');
            if (!selected) throw new Error("Please select a company.");

            const setActiveRes = await fetch("/api/auth/organization/set-active", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              body: JSON.stringify({ organizationId: selected.value })
            });
            if (!setActiveRes.ok) {
              const errData = await setActiveRes.json().catch(() => ({}));
              throw new Error(errData.message || "Unable to select company.");
            }

            const contRes = await fetch("/api/auth/oauth2/continue", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery })
            });
            const contData = await contRes.json().catch(() => ({}));
            if (!contRes.ok || !contData.url) {
              throw new Error(contData.message || contData.error_description || "Unable to continue authorization.");
            }
            window.location.assign(contData.url);
          } catch (err) {
            errorBox.style.display = "block";
            errorBox.textContent = err instanceof Error ? err.message : "Selection failed.";
            continueBtn.disabled = false;
          }
        });
      </script>`,
    ),
    nonce,
  );
}

async function renderConsentPage(
  request: Request,
  url: URL,
  rawQuery: string,
  origin: string,
  secret: string,
  workerEnv: Env,
): Promise<Response> {
  if (!(await isSignedOAuthQueryValid(rawQuery, secret))) {
    return renderInvalidRequestPage(
      "This consent request is missing or has expired. Start the connection again from your MCP client.",
    );
  }

  const auth = createAuth(workerEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return Response.redirect(`${origin}/login?${rawQuery}`, 302);
  }

  // Match consentReferenceId() in src/auth.ts exactly so the company shown on
  // the consent screen is always the exact company bound into the issued token.
  const memberships = await getUserMemberships(
    workerEnv.AUTH_DB,
    session.user.id,
  );
  if (memberships.length === 0) {
    return renderInvalidRequestPage(
      "Your account does not belong to an active company. Contact your company admin or sign in again.",
      403,
    );
  }

  const activeOrgId = await getActiveOrganizationIdForSession(
    workerEnv.AUTH_DB,
    session.session.id,
    (session.session as { activeOrganizationId?: string | null })
      .activeOrganizationId,
  );
  const selectedCompany =
    memberships.find((m) => m.organizationId === activeOrgId) ??
    (memberships.length === 1 ? memberships[0] : undefined);

  if (!selectedCompany) {
    return Response.redirect(`${origin}/select-organization?${rawQuery}`, 302);
  }

  const clientName = await lookupClientDisplayName(
    workerEnv.AUTH_DB,
    url.searchParams.get("client_id"),
  );
  const scopes = (url.searchParams.get("scope") ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const scopesHtml =
    scopes.length > 0
      ? `<ul class="scopes">${scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>`
      : `<p class="sub" style="margin:6px 0 0;">Standard MCP access</p>`;

  const hasWriteScope = scopes.includes("sales:write");
  const accessSummary = hasWriteScope
    ? "read and write access to your Stockroom sales database"
    : "read-only access to your Stockroom sales database";

  const nonce = generateCspNonce();
  return htmlResponse(
    renderShell(
      "Authorize access",
      `<h1>Authorize MCP Access</h1>
      <p class="sub"><strong>${escapeHtml(clientName)}</strong> is requesting ${accessSummary}.</p>
      <div class="meta-box">
        <div class="meta-row"><span class="meta-label">Account:</span> ${escapeHtml(session.user.email)}</div>
        <div class="meta-row"><span class="meta-label">Company:</span> ${escapeHtml(selectedCompany.organizationName)} (${escapeHtml(selectedCompany.role)})</div>
        <div class="meta-row"><span class="meta-label">Requested scopes:</span>${scopesHtml}</div>
      </div>
      <div class="btn-row">
        <button type="button" class="btn secondary" id="deny-btn">Deny</button>
        <button type="button" class="btn" id="allow-btn">Allow</button>
      </div>
      <div class="error" id="error-box" role="alert"></div>
      <script nonce="${nonce}">
        const oauthQuery = ${serializeInlineJson(rawQuery)};
        const allowBtn = document.getElementById("allow-btn");
        const denyBtn = document.getElementById("deny-btn");
        const errorBox = document.getElementById("error-box");

        async function submitConsent(accept) {
          errorBox.style.display = "none";
          allowBtn.disabled = true;
          denyBtn.disabled = true;
          try {
            const res = await fetch("/api/auth/oauth2/consent", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              body: JSON.stringify({ accept, oauth_query: oauthQuery })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.url) {
              throw new Error(data.message || data.error_description || "Consent submission failed.");
            }
            window.location.assign(data.url);
          } catch (err) {
            errorBox.style.display = "block";
            errorBox.textContent = err instanceof Error ? err.message : "Consent submission failed.";
            allowBtn.disabled = false;
            denyBtn.disabled = false;
          }
        }

        allowBtn.addEventListener("click", () => submitConsent(true));
        denyBtn.addEventListener("click", () => submitConsent(false));
      </script>`,
    ),
    nonce,
  );
}

async function renderAcceptInvitationPage(
  request: Request,
  url: URL,
  origin: string,
  workerEnv: Env,
): Promise<Response> {
  const invitationId = url.searchParams.get("id")?.trim() ?? "";
  if (!invitationId) {
    return renderInvalidRequestPage(
      "Missing invitation ID. Ask your company admin for a fresh /accept-invitation link.",
      400,
    );
  }

  const auth = createAuth(workerEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    const nextUrl = `/accept-invitation?id=${encodeURIComponent(invitationId)}`;
    return Response.redirect(
      `${origin}/login?next=${encodeURIComponent(nextUrl)}`,
      302,
    );
  }

  const invitation = await getInvitationForAcceptPage(workerEnv, invitationId);
  if (!invitation) {
    return renderInvalidRequestPage("This invitation was not found.", 404);
  }

  if (invitation.status !== "pending") {
    return renderInvalidRequestPage(
      `This invitation is already ${invitation.status}.`,
      409,
    );
  }

  if (invitation.isExpired) {
    return renderInvalidRequestPage(
      "This invitation has expired. Ask your company admin for a new invitation.",
      410,
    );
  }

  const emailMatches =
    session.user.email.trim().toLowerCase() ===
    invitation.email.trim().toLowerCase();
  const isVerified = Boolean(session.user.emailVerified);
  const canAccept = emailMatches && isVerified;

  const warningMessage = !isVerified
    ? "Your account email is not verified yet. Because this server sends no email, unverified accounts cannot accept invitations."
    : !emailMatches
      ? `This invitation is for ${invitation.email}, but you are signed in as ${session.user.email}.`
      : null;

  const nonce = generateCspNonce();
  return htmlResponse(
    renderShell(
      "Accept invitation",
      `<h1>Join ${escapeHtml(invitation.organizationName)}</h1>
      <p class="sub">You have been invited to join <strong>${escapeHtml(invitation.organizationName)}</strong> as <strong>${escapeHtml(invitation.role)}</strong>.</p>
      <div class="meta-box">
        <div class="meta-row"><span class="meta-label">Invited email:</span> ${escapeHtml(invitation.email)}</div>
        <div class="meta-row"><span class="meta-label">Signed in as:</span> ${escapeHtml(session.user.email)} (${isVerified ? "verified" : "unverified"})</div>
        <div class="meta-row"><span class="meta-label">Expires:</span> ${escapeHtml(invitation.expiresAt)}</div>
      </div>
      ${
        warningMessage
          ? `<div class="error" style="display:block;" role="alert">${escapeHtml(warningMessage)}</div>`
          : `<button type="button" class="btn" id="accept-btn">Accept invitation</button>
             <div class="error" id="error-box" role="alert"></div>
             <div class="success" id="success-box" role="status"></div>`
      }
      ${
        canAccept
          ? `<script nonce="${nonce}">
        const invitationId = ${serializeInlineJson(invitation.id)};
        const acceptBtn = document.getElementById("accept-btn");
        const errorBox = document.getElementById("error-box");
        const successBox = document.getElementById("success-box");

        acceptBtn.addEventListener("click", async () => {
          errorBox.style.display = "none";
          successBox.style.display = "none";
          acceptBtn.disabled = true;
          try {
            const res = await fetch("/accept-invitation", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json", "Accept": "application/json" },
              body: JSON.stringify({ invitationId })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              throw new Error(data.error || "Unable to accept invitation.");
            }
            successBox.style.display = "block";
            successBox.textContent = "Joined " + data.organizationName + " as " + data.role + ". Reconnect your MCP client to choose this company.";
          } catch (err) {
            errorBox.style.display = "block";
            errorBox.textContent = err instanceof Error ? err.message : "Unable to accept invitation.";
            acceptBtn.disabled = false;
          }
        });
      </script>`
          : ""
      }`,
    ),
    nonce,
  );
}

async function handleAcceptInvitationPost(
  request: Request,
  workerEnv: Env,
): Promise<Response> {
  const config = resolveAuthConfig(workerEnv);
  const requestOrigin = request.headers.get("origin");
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (
    (requestOrigin && requestOrigin !== config.origin) ||
    secFetchSite === "cross-site"
  ) {
    return Response.json(
      { error: "Cross-origin invitation acceptance is not permitted." },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const auth = createAuth(workerEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return Response.json(
      { error: "Sign in before accepting an invitation." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  let body: { invitationId?: unknown };
  try {
    body = (await request.json()) as { invitationId?: unknown };
  } catch {
    return Response.json(
      { error: "Invalid JSON request body." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const invitationId =
    typeof body.invitationId === "string" ? body.invitationId.trim() : "";

  try {
    const result = await acceptInvitationForSignedInUser(
      workerEnv,
      invitationId,
      {
        id: session.user.id,
        email: session.user.email,
        emailVerified: Boolean(session.user.emailVerified),
      },
    );
    return Response.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof OrgActionError) {
      return Response.json(
        { error: error.message },
        { status: error.statusCode, headers: { "Cache-Control": "no-store" } },
      );
    }
    return Response.json(
      { error: "Unable to accept invitation right now." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/**
 * Handles `/login`, `/select-organization`, `/consent`, and `/accept-invitation`.
 */
export async function handleAuthPageRequest(
  request: Request,
  workerEnv: Env,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/accept-invitation" && request.method === "POST") {
    return handleAcceptInvitationPost(request, workerEnv);
  }

  if (request.method !== "GET") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: url.pathname === "/accept-invitation" ? "GET, POST" : "GET",
        "Cache-Control": "no-store",
      },
    });
  }

  const config = resolveAuthConfig(workerEnv);
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";

  if (url.pathname === "/login") {
    return renderLoginPage(url, rawQuery, config.secret, workerEnv.AUTH_DB);
  }
  if (url.pathname === "/select-organization") {
    return renderSelectOrganizationPage(
      request,
      rawQuery,
      config.origin,
      config.secret,
      workerEnv,
    );
  }
  if (url.pathname === "/accept-invitation") {
    return renderAcceptInvitationPage(request, url, config.origin, workerEnv);
  }
  return renderConsentPage(
    request,
    url,
    rawQuery,
    config.origin,
    config.secret,
    workerEnv,
  );
}
