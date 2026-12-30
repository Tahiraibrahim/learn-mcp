import { getOrgAdapter } from "better-auth/plugins/organization";
import { createAuth, resolveAuthConfig } from "./auth.js";
import {
  isCompanyAdmin,
  type CompanyRole,
  type TenantContext,
} from "./tenant.js";

export class OrgActionError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "OrgActionError";
    this.statusCode = statusCode;
  }
}

export interface InviteMemberResult {
  companyId: string;
  companyName: string;
  invitationId: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  acceptUrl: string;
  note: string;
}

export interface RemoveMemberResult {
  companyId: string;
  companyName: string;
  removedUserId: string;
  removedEmail: string;
  removedRole: string;
}

export interface InvitationView {
  id: string;
  organizationId: string;
  organizationName: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  isExpired: boolean;
}

export interface AcceptInvitationResult {
  organizationId: string;
  organizationName: string;
  role: string;
  alreadyMember: boolean;
}

function toIsoString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

async function getOrganizationAdapter(workerEnv: Env) {
  const auth = createAuth(workerEnv);
  const ctx = await auth.$context;
  // PluginContext<ConcreteOptions> is structurally compatible with getOrgAdapter's
  // AuthContext parameter apart from invariant BetterAuthOptions variance.
  const orgAdapter = getOrgAdapter(
    ctx as unknown as Parameters<typeof getOrgAdapter>[0],
    { creatorRole: "admin" },
  );
  return { ctx, orgAdapter };
}

/**
 * Creates a pending company invitation through Better Auth's organization
 * database adapter, bound to the verified caller's `orgId` and checked against
 * their live D1 admin role.
 */
export async function inviteMemberForCompany(
  workerEnv: Env,
  caller: TenantContext,
  input: { email: string; role: CompanyRole },
): Promise<InviteMemberResult> {
  if (!isCompanyAdmin(caller.role)) {
    throw new OrgActionError(
      403,
      `Forbidden (403): Admin role required to invite members. Your current role in "${caller.orgName}" is "${caller.role}".`,
    );
  }

  const email = input.email.trim().toLowerCase();
  if (!email || !email.includes("@")) {
    throw new OrgActionError(400, "A valid email address is required.");
  }

  const { orgAdapter } = await getOrganizationAdapter(workerEnv);

  const existingMember = await orgAdapter.findMemberByEmail({
    email,
    organizationId: caller.orgId,
  });
  if (existingMember) {
    throw new OrgActionError(
      409,
      `"${email}" is already an active member of "${caller.orgName}" (role: ${existingMember.role}).`,
    );
  }

  const pendingInvitations = await orgAdapter.findPendingInvitation({
    email,
    organizationId: caller.orgId,
  });
  if (pendingInvitations.length > 0) {
    const existing = pendingInvitations[0]!;
    const origin = resolveAuthConfig(workerEnv).origin;
    const acceptUrl = `${origin}/accept-invitation?id=${encodeURIComponent(existing.id)}`;
    throw new OrgActionError(
      409,
      `A pending invitation (${existing.id}) already exists for "${email}" in "${caller.orgName}". Share ${acceptUrl} with the invitee.`,
    );
  }

  const invitation = await orgAdapter.createInvitation({
    invitation: {
      email,
      role: input.role,
      organizationId: caller.orgId,
      teamIds: [],
    },
    user: { id: caller.userId } as never,
  });

  const origin = resolveAuthConfig(workerEnv).origin;
  const acceptUrl = `${origin}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;

  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    invitationId: invitation.id,
    email: invitation.email,
    role: String(invitation.role),
    status: String(invitation.status),
    expiresAt: toIsoString(invitation.expiresAt),
    acceptUrl,
    note: "This server sends no email. Share the acceptUrl directly; the invitee must sign in with a verified email matching the invitation.",
  };
}

/**
 * Removes a member from the verified caller's company through Better Auth's
 * organization database adapter. Takes the member's email (never a userId or
 * orgId) and takes effect on their very next /mcp request.
 */
export async function removeMemberFromCompany(
  workerEnv: Env,
  caller: TenantContext,
  input: { email: string },
): Promise<RemoveMemberResult> {
  if (!isCompanyAdmin(caller.role)) {
    throw new OrgActionError(
      403,
      `Forbidden (403): Admin role required to remove members. Your current role in "${caller.orgName}" is "${caller.role}".`,
    );
  }

  const email = input.email.trim().toLowerCase();
  if (!email) {
    throw new OrgActionError(400, "Member email is required.");
  }

  const { orgAdapter } = await getOrganizationAdapter(workerEnv);
  const member = await orgAdapter.findMemberByEmail({
    email,
    organizationId: caller.orgId,
  });

  if (!member) {
    throw new OrgActionError(
      404,
      `Member "${email}" was not found in "${caller.orgName}".`,
    );
  }

  if (member.userId === caller.userId) {
    throw new OrgActionError(
      400,
      "You cannot remove your own active admin account from the current company.",
    );
  }

  if (isCompanyAdmin(String(member.role))) {
    const allMembers = await orgAdapter.listMembers({
      organizationId: caller.orgId,
      limit: 100,
    });
    const adminCount = allMembers.members.filter((m) =>
      isCompanyAdmin(String(m.role)),
    ).length;
    if (adminCount <= 1) {
      throw new OrgActionError(
        400,
        `Cannot remove "${email}" because they are the only admin of "${caller.orgName}".`,
      );
    }
  }

  await orgAdapter.deleteMember({
    memberId: member.id,
    organizationId: caller.orgId,
    userId: member.userId,
  });

  // Clear any browser session still pinned to the removed company.
  await workerEnv.AUTH_DB.prepare(
    `UPDATE "session" SET "activeOrganizationId" = NULL
     WHERE "userId" = ? AND "activeOrganizationId" = ?`,
  )
    .bind(member.userId, caller.orgId)
    .run();

  return {
    companyId: caller.orgId,
    companyName: caller.orgName,
    removedUserId: member.userId,
    removedEmail: member.user.email,
    removedRole: String(member.role),
  };
}

/**
 * Loads invitation metadata for the `/accept-invitation` browser page.
 */
export async function getInvitationForAcceptPage(
  workerEnv: Env,
  invitationId: string,
): Promise<InvitationView | null> {
  const cleanId = invitationId.trim();
  if (!cleanId) {
    return null;
  }

  const { orgAdapter } = await getOrganizationAdapter(workerEnv);
  const invitation = await orgAdapter.findInvitationById(cleanId);
  if (!invitation) {
    return null;
  }

  const organization = await orgAdapter.findOrganizationById(
    invitation.organizationId,
  );
  const expiresAtIso = toIsoString(invitation.expiresAt);
  const isExpired = new Date(expiresAtIso).getTime() <= Date.now();

  return {
    id: invitation.id,
    organizationId: invitation.organizationId,
    organizationName: organization?.name ?? invitation.organizationId,
    email: invitation.email,
    role: String(invitation.role || "member"),
    status: String(invitation.status),
    expiresAt: expiresAtIso,
    isExpired,
  };
}

/**
 * Accepts a pending invitation only for a signed-in user whose **verified**
 * email matches `invitation.email`. Because this server sends no email, unverified
 * accounts are rejected fail-closed so an attacker cannot sign up with someone
 * else's email address to claim an invite.
 */
export async function acceptInvitationForSignedInUser(
  workerEnv: Env,
  invitationId: string,
  user: { id: string; email: string; emailVerified: boolean },
): Promise<AcceptInvitationResult> {
  const cleanId = invitationId.trim();
  if (!cleanId) {
    throw new OrgActionError(400, "Invitation ID is required.");
  }

  const { orgAdapter } = await getOrganizationAdapter(workerEnv);
  const invitation = await orgAdapter.findInvitationById(cleanId);
  if (!invitation) {
    throw new OrgActionError(404, "Invitation was not found.");
  }

  if (invitation.status !== "pending") {
    throw new OrgActionError(
      409,
      `This invitation is no longer pending (current status: ${invitation.status}).`,
    );
  }

  if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
    throw new OrgActionError(410, "This invitation has expired.");
  }

  if (!user.emailVerified) {
    throw new OrgActionError(
      403,
      "Your email address must be verified before accepting an invitation. This server sends no email, so an administrator or identity provider must verify your email first.",
    );
  }

  if (user.email.trim().toLowerCase() !== invitation.email.trim().toLowerCase()) {
    throw new OrgActionError(
      403,
      "This invitation was issued for a different email address.",
    );
  }

  const organization = await orgAdapter.findOrganizationById(
    invitation.organizationId,
  );
  const organizationName = organization?.name ?? invitation.organizationId;

  const existingMember = await orgAdapter.findMemberByOrgId({
    userId: user.id,
    organizationId: invitation.organizationId,
  });
  if (existingMember) {
    await orgAdapter.updateInvitation({
      invitationId: invitation.id,
      status: "accepted",
      fromStatus: "pending",
    });
    return {
      organizationId: invitation.organizationId,
      organizationName,
      role: String(existingMember.role),
      alreadyMember: true,
    };
  }

  const transitioned = await orgAdapter.updateInvitation({
    invitationId: invitation.id,
    status: "accepted",
    fromStatus: "pending",
  });
  if (!transitioned) {
    throw new OrgActionError(
      409,
      "This invitation was already claimed or updated.",
    );
  }

  const role = String(invitation.role || "member");
  await orgAdapter.createMember({
    organizationId: invitation.organizationId,
    userId: user.id,
    role,
  });

  return {
    organizationId: invitation.organizationId,
    organizationName,
    role,
    alreadyMember: false,
  };
}
