/**
 * Workspace member + invitation management.
 *
 * Invitations are unique-per-recipient single-use links with an expiry
 * (7 days default). The owner generates an invite, gets the raw token
 * exactly once, and shares the URL `/accept-invite?token=…` via whatever
 * channel they like. The recipient signs in (or signs up first), then
 * POSTs the token to /tenant/invitations/accept.
 *
 * Role rules:
 *   - OWNER: invite anyone in any role, remove anyone, change anyone's
 *     role. There must always be at least one OWNER per Tenant.
 *   - ADMIN: invite, remove and re-role **MEMBERs only**. Anything touching an
 *     ADMIN or an OWNER requires OWNER (`ensureCanManage`), an ADMIN cannot
 *     invite a second ADMIN, and gets 403 TENANT_ROLE_INSUFFICIENT if they try.
 *     Note this is stricter than the end-user-side `Organization` rules, where an
 *     org ADMIN may manage other ADMINs.
 *   - MEMBER: read-only.
 */

import { ALL_SCOPES, invalidScopes } from '../../lib/operator-scopes.js';
import type {
  ApplicationGrant,
  ApplicationGrantRole,
  TenantInvitation,
  TenantMembership,
  TenantMembershipKind,
  TenantRole,
} from '@prisma/client';
import { SUPPORT_GRANT_ROLES, isSupportGrantRole } from '@rekey.dev/shared-types';
import { invalidateMembershipAuth } from '../../lib/operator-auth-cache.js';
import { lockMembership } from './membership-lock.js';
import { supportPortalOnly } from '../../lib/support-membership.js';
import { holdsSecondFactor } from '../../lib/support-access.js';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import {
  generateInvitationToken,
  hashInvitationToken,
  defaultInvitationExpiry,
} from '../../lib/tenant-invitations.js';
import {
  issueTenantAccessToken,
} from '../../lib/tenant-jwt.js';
import { issueTenantRefreshToken } from '../../lib/tenant-refresh-tokens.js';
import { operatorSessionEndedMeanwhile } from '../../lib/session-refusals.js';
import { resolveNewTenantLimits } from '../../lib/tenant-limits.js';
import { env } from '../../config/env.js';
import { withSavepoint } from '../../lib/savepoint.js';
import { mailInvitation } from './invitation-mail.js';
import {
  applyInvitationGrants,
  assertInvitationGrants,
  membershipKindFor,
  type InvitationAppGrant,
} from './invitation-grants.js';
import { assertOperatorVerifiedForCredential } from '../tenant-auth/operator-confirmation.js';

/**
 * Deployment policy for CREATING another workspace (`WORKSPACE_CREATION`).
 *
 * Read live from `process.env` with the boot-validated value as the fallback,
 * matching `operatorSignupMode`, capturing it at module load would make the
 * gate untestable in-process, and an out-of-range live value must never quietly
 * widen the gate, so the boot value (which a typo would have crashed on) wins.
 */
export function workspaceCreationMode(): 'open' | 'disabled' {
  const raw = process.env.WORKSPACE_CREATION;
  return raw === 'open' || raw === 'disabled' ? raw : env.WORKSPACE_CREATION;
}

/**
 * Throw when this deployment does not allow an operator to create another
 * workspace.
 *
 * Why creation and nothing else: a workspace is the unit a deployment sizes
 * itself against (see `DEFAULT_TENANT_LIMITS`), and a ceiling per workspace is
 * worth nothing if any signed-in operator, including someone invited into a
 * team, can mint a fresh workspace with a fresh ceiling. Switching, listing,
 * renaming, leaving and everything else stay open, so an operator who already
 * belongs to several is completely unaffected.
 *
 * Default is 'open', i.e. exactly today's behaviour; a self-host that never
 * sets the variable never sees this.
 */
export function assertWorkspaceCreationAllowed(): void {
  if (workspaceCreationMode() !== 'disabled') return;
  throw new RekeyError({
    statusCode: 403,
    code: 'WORKSPACE_CREATION_DISABLED',
    message: 'Creating additional workspaces is disabled on this deployment.',
    fix:
      'Contact the deployment administrator to have a workspace created for you. ' +
      'Your existing workspaces are unaffected, you can still switch between them, ' +
      'invite members, and manage applications as usual.',
  });
}

/**
 * Throw when the account is a support agent and nothing else: it has
 * memberships, and every one of them is of kind SUPPORT. Such an account was
 * added to help customers in a support portal, and a workspace of its own
 * would be a way round that with the same sign-in.
 *
 * Beside the `WORKSPACE_CREATION` gate, in the service, for the same reason
 * that one is: it holds for any caller, not only the one HTTP route. The
 * session middleware already refuses the route for a session whose ACTIVE
 * membership is SUPPORT; this also covers an account that is a support agent
 * in every workspace it belongs to, whichever one is active.
 */
export async function assertNotSupportOnlyAccount(tenantUserId: string): Promise<void> {
  const memberships = await prisma.tenantMembership.findMany({
    where: { tenantUserId },
    select: { kind: true },
  });
  if (memberships.length > 0 && memberships.every((m) => m.kind === 'SUPPORT')) throw supportPortalOnly();
}

export interface MemberGrantRow {
  applicationId: string;
  applicationName: string;
  applicationSlug: string;
  role: ApplicationGrantRole;
  createdAt: Date;
}

export interface MemberRow {
  membershipId: string;
  tenantUserId: string;
  email: string;
  name: string | null;
  role: TenantRole;
  /**
   * STANDARD: a member of the workspace, who uses the operator panel and API.
   * SUPPORT: added for the support portal only. Always a MEMBER holding
   * support-level grants and nothing else, and refused on every operator
   * route outside its own account and its Applications.
   */
  kind: TenantMembershipKind;
  joinedAt: Date;
  /**
   * Per-application grants (roadmap #8). Only meaningful for MEMBER roles,
   * OWNER/ADMIN have implicit access to every Application. A MEMBER with an
   * empty list can access no Application at all (unless `legacyWorkspaceRead`).
   */
  grants: MemberGrantRow[];
  /**
   * The member's scopes as STORED, `null` when unrestricted. What the editor
   * shows. The resolved set (lineage applied, reads implied) is what `/me`
   * returns and what the gate reads; this is the admin-facing raw value.
   */
  scopes: string[] | null;
  /**
   * True only for MEMBER memberships grandfathered by the 2.0.0-rc.3 backfill:
   * they keep the pre-grants workspace-wide READ over every Application.
   *
   * Reported so an owner can actually find them, the old behaviour was
   * invisible in the API, indistinguishable from "a member with no access
   * yet". Setting any grant on the membership clears it permanently.
   */
  legacyWorkspaceRead: boolean;
  /**
   * The account has an authenticator app or a passkey, which is what an
   * Application's `requireMfa` support rule asks for (`holdsSecondFactor`).
   * Like the grants, sent to owners and admins only.
   */
  hasSecondFactor: boolean;
}

export interface InvitationRow {
  id: string;
  email: string;
  role: TenantRole;
  /**
   * The kind of membership it creates for someone not yet in the workspace,
   * decided when the invitation was sent and unchanged by a resend. SUPPORT
   * invites a support agent. Someone already in the workspace when they
   * accept keeps the kind they have.
   */
  kind: TenantMembershipKind;
  expiresAt: Date;
  createdAt: Date;
  invitedById: string;
  // Status is derived: revoked > accepted > expired > pending.
  status: 'pending' | 'accepted' | 'expired' | 'revoked';
  /** The app grants a MEMBER gets on joining. Always empty for OWNER and ADMIN. */
  appGrants: InvitationAppGrant[];
}

type InvitationWithGrants = TenantInvitation & { appGrants: InvitationAppGrant[] };

const withGrants = { appGrants: { select: { applicationId: true, role: true } } } as const;

function deriveStatus(inv: TenantInvitation): InvitationRow['status'] {
  if (inv.revokedAt) return 'revoked';
  if (inv.acceptedAt) return 'accepted';
  if (inv.expiresAt <= new Date()) return 'expired';
  return 'pending';
}

function shapeInvitation(inv: InvitationWithGrants): InvitationRow {
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    kind: inv.kind,
    expiresAt: inv.expiresAt,
    createdAt: inv.createdAt,
    invitedById: inv.invitedById,
    status: deriveStatus(inv),
    appGrants: inv.appGrants.map((g) => ({ applicationId: g.applicationId, role: g.role })),
  };
}

/** What a membership is read with to build its `MemberRow`. */
const memberRowInclude = {
  tenantUser: {
    select: {
      email: true,
      name: true,
      mfaCredential: { select: { enrolledAt: true } },
      _count: { select: { webauthnCredentials: true } },
    },
  },
  applicationGrants: {
    include: { application: { select: { id: true, name: true, slug: true } } },
    orderBy: { createdAt: 'asc' },
  },
} as const;

type MembershipForRow = TenantMembership & {
  tenantUser: {
    email: string;
    name: string | null;
    mfaCredential: { enrolledAt: Date | null } | null;
    _count: { webauthnCredentials: number };
  };
  applicationGrants: Array<ApplicationGrant & { application: { id: string; name: string; slug: string } }>;
};

function shapeMember(r: MembershipForRow): MemberRow {
  return {
    membershipId: r.id,
    tenantUserId: r.tenantUserId,
    email: r.tenantUser.email,
    name: r.tenantUser.name,
    role: r.role,
    kind: r.kind,
    joinedAt: r.createdAt,
    legacyWorkspaceRead: r.legacyWorkspaceRead,
    hasSecondFactor: holdsSecondFactor(
      r.tenantUser.mfaCredential?.enrolledAt ?? null,
      r.tenantUser._count.webauthnCredentials,
    ),
    // Scopes narrow a MEMBER only; mirror /me so a row promoted before
    // promotion cleared scopes does not show a restriction nothing enforces.
    scopes: r.role === 'MEMBER' && r.scopesRestricted ? r.scopes : null,
    // Grants survive role changes but are only consulted while the role is
    // MEMBER, promoting to ADMIN leaves them inert, demoting re-arms them.
    grants: r.applicationGrants.map((g) => ({
      applicationId: g.application.id,
      applicationName: g.application.name,
      applicationSlug: g.application.slug,
      role: g.role,
      createdAt: g.createdAt,
    })),
  };
}

function membershipNotFound(): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'MEMBERSHIP_NOT_FOUND',
    message: 'Membership not found in this workspace.',
    fix: 'List members to see what exists.',
  });
}

/** Permission helper. Throws if `actor` cannot manage `target` role. */
export function ensureCanManage(actor: TenantRole, target: TenantRole): void {
  if (actor === 'OWNER') return;
  if (actor === 'ADMIN' && target === 'MEMBER') return;
  throw new RekeyError({
    statusCode: 403,
    code: 'TENANT_ROLE_INSUFFICIENT',
    message: `Your role (${actor}) cannot manage members with role ${target}.`,
    fix: 'Ask an OWNER to perform this action.',
  });
}

export const tenantWorkspacesService = {
  async listMembers(
    tenantId: string,
    opts: { take?: number; skip?: number } = {},
  ): Promise<MemberRow[]> {
    const rows = await prisma.tenantMembership.findMany({
      where: { tenantId },
      include: memberRowInclude,
      orderBy: { createdAt: 'asc' },
      ...(opts.take !== undefined && { take: opts.take }),
      ...(opts.skip !== undefined && { skip: opts.skip }),
    });
    return rows.map(shapeMember);
  },

  /** Total memberships in the workspace, ignoring take/skip. */
  async countMembers(tenantId: string): Promise<number> {
    return prisma.tenantMembership.count({ where: { tenantId } });
  },

  // ---------- Per-application grants (roadmap #8) ----------
  //
  // Grants attach to a MEMBER membership and scope what that member can do
  // per Application. OWNER/ADMIN never need them (implicit full access), so
  // setting one on a non-MEMBER membership is rejected, it would silently
  // do nothing and mislead the operator.

  async loadMembershipOrThrow(tenantId: string, membershipId: string): Promise<TenantMembership> {
    const membership = await prisma.tenantMembership.findUnique({
      where: { id: membershipId },
    });
    if (!membership || membership.tenantId !== tenantId) throw membershipNotFound();
    return membership;
  },

  async listMemberGrants(args: {
    tenantId: string;
    membershipId: string;
    take?: number;
    skip?: number;
  }): Promise<{ items: MemberGrantRow[]; total: number }> {
    await this.loadMembershipOrThrow(args.tenantId, args.membershipId);
    const where = { tenantMembershipId: args.membershipId };
    const [grants, total] = await Promise.all([
      prisma.applicationGrant.findMany({
        where,
        include: { application: { select: { id: true, name: true, slug: true } } },
        orderBy: { createdAt: 'asc' },
        ...(args.take !== undefined && { take: args.take }),
        ...(args.skip !== undefined && { skip: args.skip }),
      }),
      prisma.applicationGrant.count({ where }),
    ]);
    return {
      items: grants.map((g) => ({
        applicationId: g.application.id,
        applicationName: g.application.name,
        applicationSlug: g.application.slug,
        role: g.role,
        createdAt: g.createdAt,
      })),
      total,
    };
  },

  /** Upsert one grant, (membership, application) is unique, so re-setting changes the role. */
  async setMemberGrant(args: {
    tenantId: string;
    membershipId: string;
    applicationId: string;
    role: ApplicationGrantRole;
  }): Promise<MemberGrantRow> {
    const { membership, app, grant } = await prisma.$transaction(async (tx) => {
      // Locked first, and the role and kind read under the lock: a role change
      // or a conversion to support agent on the same membership waits for
      // this, or this waits for it and sees what it wrote.
      const membership = await lockMembership(tx, args.membershipId);
      if (!membership || membership.tenantId !== args.tenantId) throw membershipNotFound();
      if (membership.role !== 'MEMBER') {
        throw new RekeyError({
          statusCode: 400,
          code: 'APP_GRANT_MEMBER_ONLY',
          message: `Per-application grants only apply to MEMBER roles. This membership is ${membership.role} and already has full access to every Application.`,
          fix: 'Change the member role to MEMBER first (PATCH /api/v1/tenant/workspace/members/:id), then add grants.',
        });
      }
      // A support membership holds support levels only. Any other level would
      // give it the Application's configuration through the very routes the
      // kind lets it reach. The reverse stays allowed: a workspace member may
      // also hold a support level and help in the portal.
      if (membership.kind === 'SUPPORT' && !isSupportGrantRole(args.role)) {
        throw new RekeyError({
          statusCode: 409,
          code: 'SUPPORT_MEMBERSHIP_GRANT_ROLE',
          message: `This member's panel access is support portal only, so they can hold only the Support and Senior support levels (${SUPPORT_GRANT_ROLES.join(', ')}), not ${args.role}.`,
          fix: 'Make them a workspace member first (PUT /api/v1/tenant/workspace/members/:id/kind with { "kind": "STANDARD" }), then set this level.',
        });
      }
      const app = await tx.application.findUnique({
        where: { id: args.applicationId },
        select: { id: true, tenantId: true, name: true, slug: true },
      });
      if (!app || app.tenantId !== args.tenantId) {
        throw new RekeyError({
          statusCode: 404,
          code: 'APPLICATION_NOT_FOUND',
          message: `Application "${args.applicationId}" not found in this workspace.`,
          fix: 'List applications via GET /api/v1/tenant/applications.',
        });
      }
      const grant = await tx.applicationGrant.upsert({
        where: {
          tenantMembershipId_applicationId: {
            tenantMembershipId: args.membershipId,
            applicationId: args.applicationId,
          },
        },
        create: {
          tenantMembershipId: args.membershipId,
          applicationId: args.applicationId,
          role: args.role,
        },
        update: { role: args.role },
      });
      // Setting a grant is the documented one-way door out of the
      // grandfathered pre-grants blanket read. It used to be implicit
      // ("grants.length > 0 wins"), which meant REMOVING the last grant put
      // the member back on workspace-wide read, a de-scoping action that
      // widened access. Now the flag is cleared for good on the way in, so
      // removing the last grant leaves the member with nothing, which is what
      // the operator was asking for.
      await tx.tenantMembership.update({
        where: { id: args.membershipId },
        data: { legacyWorkspaceRead: false },
      });
      return { membership, app, grant };
    });
    invalidateMembershipAuth({ operatorId: membership.tenantUserId, membershipId: membership.id });
    return {
      applicationId: app.id,
      applicationName: app.name,
      applicationSlug: app.slug,
      role: grant.role,
      createdAt: grant.createdAt,
    };
  },

  async removeMemberGrant(args: {
    tenantId: string;
    membershipId: string;
    applicationId: string;
  }): Promise<void> {
    const membership = await this.loadMembershipOrThrow(args.tenantId, args.membershipId);
    const deleted = await prisma.applicationGrant.deleteMany({
      where: { tenantMembershipId: args.membershipId, applicationId: args.applicationId },
    });
    invalidateMembershipAuth({ operatorId: membership.tenantUserId, membershipId: membership.id });
    if (deleted.count === 0) {
      throw new RekeyError({
        statusCode: 404,
        code: 'APP_GRANT_NOT_FOUND',
        message: 'No grant for that application on this membership.',
        fix: 'List grants via GET /api/v1/tenant/workspace/members/:membershipId/grants.',
      });
    }
  },

  async listInvitations(
    tenantId: string,
    opts: { take?: number; skip?: number } = {},
  ): Promise<{ items: InvitationRow[]; total: number }> {
    const where = { tenantId };
    const [rows, total] = await Promise.all([
      prisma.tenantInvitation.findMany({
        where,
        include: withGrants,
        orderBy: { createdAt: 'desc' },
        ...(opts.take !== undefined && { take: opts.take }),
        ...(opts.skip !== undefined && { skip: opts.skip }),
      }),
      prisma.tenantInvitation.count({ where }),
    ]);
    return { items: rows.map(shapeInvitation), total };
  },

  /**
   * Mint a new invitation. Returns the raw token (one-time-show) + the
   * record. Caller is responsible for assembling the share URL,
   * `${PANEL_URL}/accept-invite?token=${raw}`.
   */
  async createInvitation(input: {
    tenantId: string;
    invitedById: string;
    invitedByRole: TenantRole;
    email: string;
    role: TenantRole;
    /** Apps a MEMBER gets on joining. Refused for OWNER and ADMIN. */
    appGrants?: InvitationAppGrant[];
    /** Optional URL with `{token}` substituted in the email body. */
    inviteUrl?: string;
  }): Promise<{
    rawToken: string;
    emailSent: boolean;
    invitation: InvitationRow;
  }> {
    ensureCanManage(input.invitedByRole, input.role);
    const appGrants = input.appGrants ?? [];
    await assertInvitationGrants(input.tenantId, input.role, appGrants);
    // An invitation outlives the inviter's session, and whoever accepts it
    // keeps their place in the workspace.
    await assertOperatorVerifiedForCredential(input.invitedById, 'invite someone to the workspace');

    const email = input.email.toLowerCase();
    // Block invites to existing members of this workspace, they'd just
    // confuse the recipient.
    const existing = await prisma.tenantMembership.findFirst({
      where: { tenantId: input.tenantId, tenantUser: { email } },
    });
    if (existing) {
      throw new RekeyError({
        statusCode: 409,
        code: 'INVITE_TARGET_ALREADY_MEMBER',
        message: `${email} is already a member of this workspace.`,
        fix: 'No invite needed, they can sign in directly.',
      });
    }

    const rawToken = generateInvitationToken();
    const tokenHash = hashInvitationToken(rawToken);
    const invitation = await prisma.tenantInvitation.create({
      data: {
        tenantId: input.tenantId,
        invitedById: input.invitedById,
        email,
        role: input.role,
        // Decided here, once, and stored: what the invitation's grants look
        // like later (a resend, a deleted Application) does not change who
        // was invited.
        kind: membershipKindFor(input.role, appGrants),
        tokenHash,
        expiresAt: defaultInvitationExpiry(),
        appGrants: { create: appGrants.map((g) => ({ applicationId: g.applicationId, role: g.role })) },
      },
      include: withGrants,
    });

    const emailSent = await mailInvitation({
      invitation,
      rawToken,
      inviterId: input.invitedById,
      ...(input.inviteUrl !== undefined && { inviteUrl: input.inviteUrl }),
    });

    return {
      rawToken,
      emailSent,
      invitation: shapeInvitation(invitation),
    };
  },

  async revokeInvitation(args: {
    tenantId: string;
    invitationId: string;
    actorRole: TenantRole;
  }): Promise<InvitationRow> {
    const inv = await prisma.tenantInvitation.findUnique({
      where: { id: args.invitationId },
      include: withGrants,
    });
    if (!inv || inv.tenantId !== args.tenantId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'INVITATION_NOT_FOUND',
        message: 'Invitation not found in this workspace.',
        fix: 'List invitations to see what exists.',
      });
    }
    ensureCanManage(args.actorRole, inv.role);
    if (inv.acceptedAt) {
      throw new RekeyError({
        statusCode: 400,
        code: 'INVITATION_ALREADY_ACCEPTED',
        message: 'Invitation was already accepted; revoke the resulting membership instead.',
        fix: 'Use DELETE /tenant/workspace/members/:id to remove the member.',
      });
    }
    if (inv.revokedAt) return shapeInvitation(inv);
    const updated = await prisma.tenantInvitation.update({
      where: { id: inv.id },
      data: { revokedAt: new Date() },
      include: withGrants,
    });
    return shapeInvitation(updated);
  },

  /**
   * Look up an invitation by raw token. Used by the panel's accept-invite
   * page to render the workspace name + role *before* the user clicks
   * "accept". Does not consume the token.
   */
  async previewInvitation(rawToken: string): Promise<{
    tenantId: string;
    tenantName: string;
    role: TenantRole;
    /** SUPPORT: the invitee joins as a support agent, for the support portal only. */
    kind: TenantMembershipKind;
    /** The Applications the invitation gives a level on, with that level. */
    applications: Array<{ name: string; slug: string; level: string }>;
    invitedEmail: string;
    expiresAt: Date;
  }> {
    const inv = await prisma.tenantInvitation.findUnique({
      where: { tokenHash: hashInvitationToken(rawToken) },
      include: {
        tenant: { select: { name: true } },
        appGrants: { select: { role: true, application: { select: { name: true, slug: true, disabledAt: true } } } },
      },
    });
    if (!inv) {
      throw new RekeyError({
        statusCode: 404,
        code: 'INVITATION_NOT_FOUND',
        message: 'Invitation token is unknown.',
        fix: 'Ask the workspace owner for a fresh invite.',
      });
    }
    if (inv.revokedAt) {
      throw new RekeyError({
        statusCode: 400,
        code: 'INVITATION_REVOKED',
        message: 'This invitation has been revoked.',
        fix: 'Ask the workspace owner for a fresh invite.',
      });
    }
    if (inv.acceptedAt) {
      throw new RekeyError({
        statusCode: 400,
        code: 'INVITATION_ALREADY_ACCEPTED',
        message: 'This invitation has already been used.',
        fix: 'Sign in normally, you should already have access.',
      });
    }
    if (inv.expiresAt <= new Date()) {
      throw new RekeyError({
        statusCode: 400,
        code: 'INVITATION_EXPIRED',
        message: 'This invitation has expired.',
        fix: 'Ask the workspace owner for a fresh invite.',
      });
    }
    return {
      tenantId: inv.tenantId,
      tenantName: inv.tenant.name,
      role: inv.role,
      kind: inv.kind,
      applications: inv.appGrants
        .filter((g) => g.application.disabledAt === null)
        .map((g) => ({ name: g.application.name, slug: g.application.slug, level: g.role }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      invitedEmail: inv.email,
      expiresAt: inv.expiresAt,
    };
  },

  /**
   * Accept an invitation: marks it consumed, creates a membership, returns
   * a fresh session scoped to the new workspace.
   */
  async acceptInvitation(args: {
    rawToken: string;
    tenantUserId: string;
    /** `req.tenantSessionStamp`: the stamp the session middleware admitted this request against. */
    sessionStamp: Date | null;
  }): Promise<{
    membership: TenantMembership;
    accessToken: string;
    accessTokenExpiresAt: Date;
    refreshToken: string;
    refreshTokenExpiresAt: Date;
  }> {
    const tokenHash = hashInvitationToken(args.rawToken);

    const accepted = await prisma.$transaction(async (tx) => {
      // Re-check inside txn so concurrent accepts don't both succeed.
      const inv = await tx.tenantInvitation.findUnique({ where: { tokenHash } });
      if (!inv || inv.revokedAt || inv.acceptedAt) {
        throw new RekeyError({
          statusCode: 400,
          code: 'INVITATION_NOT_USABLE',
          message: 'Invitation is missing, revoked, or already accepted.',
          fix: 'Ask the workspace owner for a fresh invite.',
        });
      }
      if (inv.expiresAt <= new Date()) {
        throw new RekeyError({
          statusCode: 400,
          code: 'INVITATION_EXPIRED',
          message: 'Invitation has expired.',
          fix: 'Ask the workspace owner for a fresh invite.',
        });
      }

      // Bind the invitation to the address it was issued to. Without this,
      // anyone who obtains a leaked/forwarded invite link could accept it and
      // join the workspace at the invited role (up to OWNER) = takeover. The
      // accepting session is `args.tenantUserId`; its email must match.
      const accepting = await tx.tenantUser.findUniqueOrThrow({
        where: { id: args.tenantUserId },
      });
      if (accepting.email.toLowerCase() !== inv.email.toLowerCase()) {
        throw new RekeyError({
          statusCode: 403,
          code: 'INVITATION_EMAIL_MISMATCH',
          message: 'This invitation was issued to a different email address.',
          fix: 'Sign in as the invited email, then accept, or ask the workspace owner to re-invite your address.',
        });
      }

      // Already a member somehow? Treat as accept-no-op. The find-then-
      // create has a narrow race window, two concurrent accepts could
      // both miss the find and both try the create. The DB unique
      // constraint catches the loser with P2002; we map that back to
      // "already member" and re-read.
      const existing = await tx.tenantMembership.findUnique({
        where: {
          tenantUserId_tenantId: {
            tenantUserId: args.tenantUserId,
            tenantId: inv.tenantId,
          },
        },
      });
      let membership: TenantMembership;
      if (existing) {
        membership = existing;
      } else {
        try {
          // Inside a savepoint so the P2002 below leaves the transaction usable
          // for the read that recovers from it.
          membership = await withSavepoint(tx, () =>
            tx.tenantMembership.create({
              data: {
                tenantUserId: args.tenantUserId,
                tenantId: inv.tenantId,
                role: inv.role,
                // The kind the invitation was sent as. A membership that
                // already exists keeps the role and kind it has.
                kind: inv.kind,
              },
            }),
          );
        } catch (e) {
          if ((e as { code?: string }).code === 'P2002') {
            membership = await tx.tenantMembership.findUniqueOrThrow({
              where: {
                tenantUserId_tenantId: {
                  tenantUserId: args.tenantUserId,
                  tenantId: inv.tenantId,
                },
              },
            });
          } else {
            throw e;
          }
        }
      }

      // Also for a membership that already existed: someone who joined another
      // way since this was sent still gets the apps this inviter chose.
      await applyInvitationGrants(tx, inv.id, membership.id);

      // Conditional on the token still being this link's: a resend or revoke
      // that committed after the read above rolls this accept back.
      const consumed = await tx.tenantInvitation.updateMany({
        where: { id: inv.id, tokenHash, acceptedAt: null, revokedAt: null },
        data: { acceptedAt: new Date(), acceptedById: args.tenantUserId },
      });
      if (consumed.count !== 1) {
        throw new RekeyError({
          statusCode: 400,
          code: 'INVITATION_NOT_USABLE',
          message: 'This invitation was sent again or withdrawn while you were accepting it.',
          fix: 'Open the newest invitation email, or ask the workspace owner for a fresh invite.',
        });
      }

      // Issue a session scoped to the newly-joined workspace so the panel can
      // hop straight in. Through `tx`, so the session commits with the
      // membership: written on the global client it took a second pool
      // connection and survived a rolled-back accept.
      const refresh = await issueTenantRefreshToken(
        args.tenantUserId,
        { activeTenantId: inv.tenantId },
        { sessionsInvalidBefore: args.sessionStamp, refusal: operatorSessionEndedMeanwhile },
        tx,
      );
      // The role the membership has, which is not the invitation's when the
      // membership was already there: accepting does not change a role.
      const access = issueTenantAccessToken(args.tenantUserId, inv.tenantId, membership.role, {
        sessionId: refresh.record.sessionId,
      });
      return {
        membership,
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt,
        refreshToken: refresh.raw,
        refreshTokenExpiresAt: refresh.record.expiresAt,
      };
    });
    invalidateMembershipAuth({ operatorId: args.tenantUserId, membershipId: accepted.membership.id });
    return accepted;
  },

  /**
   * Remove a member from this workspace. Cannot remove the last OWNER,
   * a workspace always has at least one OWNER.
   */
  async removeMember(args: {
    tenantId: string;
    membershipId: string;
    actorTenantUserId: string;
    actorRole: TenantRole;
  }): Promise<void> {
    const target = await prisma.tenantMembership.findUnique({
      where: { id: args.membershipId },
    });
    if (!target || target.tenantId !== args.tenantId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'MEMBERSHIP_NOT_FOUND',
        message: 'Membership not found in this workspace.',
        fix: 'List members to see what exists.',
      });
    }
    if (target.tenantUserId !== args.actorTenantUserId) {
      ensureCanManage(args.actorRole, target.role);
    }
    if (target.role === 'OWNER') {
      const owners = await prisma.tenantMembership.count({
        where: { tenantId: args.tenantId, role: 'OWNER' },
      });
      if (owners <= 1) {
        throw new RekeyError({
          statusCode: 400,
          code: 'CANNOT_REMOVE_LAST_OWNER',
          message: 'Cannot remove the last OWNER of a workspace.',
          fix: 'Promote another member to OWNER first, or delete the workspace.',
        });
      }
    }
    // Tokens and MCP grants are keyed on (operator, workspace), not on the
    // membership row, so they would come back to life with a later
    // membership: re-invited as a support agent and then made a member, the
    // tokens minted before the removal would work again unannounced.
    const theirsHere = { tenantUserId: target.tenantUserId, tenantId: target.tenantId };
    const now = new Date();
    await prisma.$transaction([
      prisma.tenantApiToken.updateMany({ where: { ...theirsHere, revokedAt: null }, data: { revokedAt: now } }),
      prisma.tenantMcpRefreshToken.updateMany({ where: { ...theirsHere, revokedAt: null }, data: { revokedAt: now } }),
      prisma.tenantOAuthAuthCode.deleteMany({ where: { ...theirsHere, consumedAt: null } }),
      prisma.tenantMembership.delete({ where: { id: target.id } }),
    ]);
    invalidateMembershipAuth({ operatorId: target.tenantUserId, membershipId: target.id });
  },

  async changeMemberRole(args: {
    tenantId: string;
    membershipId: string;
    actorRole: TenantRole;
    newRole: TenantRole;
  }): Promise<MemberRow> {
    const updated = await prisma.$transaction(async (tx) => {
      // Locked first, so the kind read below is the kind this write lands on:
      // a conversion to support agent on the same membership waits for this,
      // or this waits for it and then refuses.
      const target = await lockMembership(tx, args.membershipId);
      if (!target || target.tenantId !== args.tenantId) throw membershipNotFound();
      // Actor must be allowed to manage both the OLD role (downgrade) and the NEW role (promote).
      ensureCanManage(args.actorRole, target.role);
      ensureCanManage(args.actorRole, args.newRole);

      // A support membership is always a MEMBER. Promoting one would put an
      // owner or admin behind a kind that refuses the panel.
      if (target.kind === 'SUPPORT' && args.newRole !== 'MEMBER') {
        throw new RekeyError({
          statusCode: 409,
          code: 'SUPPORT_MEMBERSHIP_ROLE',
          message: `This member's panel access is support portal only, and such an account is always a MEMBER. Their role cannot become ${args.newRole}.`,
          fix: 'Make them a workspace member first (PUT /api/v1/tenant/workspace/members/:id/kind with { "kind": "STANDARD" }), then change the role.',
        });
      }

      if (target.role === 'OWNER' && args.newRole !== 'OWNER') {
        const owners = await tx.tenantMembership.count({
          where: { tenantId: args.tenantId, role: 'OWNER' },
        });
        if (owners <= 1) {
          throw new RekeyError({
            statusCode: 400,
            code: 'CANNOT_REMOVE_LAST_OWNER',
            message: 'Cannot demote the last OWNER of a workspace.',
            fix: 'Promote another member to OWNER first.',
          });
        }
      }

      // Scopes narrow a MEMBER only. Leaving them on a promoted row would be
      // a stale restriction nothing reads today and something might tomorrow,
      // and the editor refuses non-members, so it could not be cleared. A
      // later demotion starts unrestricted; the admin restricts again.
      return tx.tenantMembership.update({
        where: { id: target.id },
        data:
          args.newRole === 'MEMBER'
            ? { role: args.newRole }
            : { role: args.newRole, scopesRestricted: false, scopes: [] },
        include: memberRowInclude,
      });
    });
    invalidateMembershipAuth({ operatorId: updated.tenantUserId, membershipId: updated.id });
    return shapeMember(updated);
  },

  /**
   * Convert a membership between a workspace member (STANDARD) and a support
   * agent (SUPPORT).
   *
   * To SUPPORT closes the operator panel and API to the member, so the row
   * must already look like an agent's: role MEMBER, and no grant other than
   * the support levels. It also ends the grandfathered workspace-wide read,
   * which a support agent must not keep. To STANDARD is always allowed: it
   * gives back what any MEMBER has, and the grants stay as they are.
   *
   * To SUPPORT also revokes the member's credentials for this workspace that
   * are not a browser session: their personal access tokens, and every MCP
   * client they connected (its refresh tokens, and any consent not yet
   * exchanged). A support agent can use neither, so leaving them in place
   * would leave credentials that do nothing today and start working again,
   * unannounced, the day the member is converted back. They are gone for
   * good instead, and a member converted back makes new ones. Tokens and MCP
   * clients for the person's other workspaces are not touched. An MCP access
   * token already issued cannot be recalled (it is a signed token valid for
   * minutes), and is refused on use by `refuseSupportMembership`.
   *
   * The row is locked first and everything is checked under the lock, so a
   * role change or a grant set at the same moment cannot land between the
   * checks and the write. The database also refuses a SUPPORT row that is not
   * a MEMBER (CHECK `tenant_memberships_support_is_member`).
   *
   * `ensureCanManage` applies as it does to a role change, so an ADMIN
   * converts members and only an OWNER touches an ADMIN or an OWNER. Nobody
   * can convert themselves into an agent: the caller is an OWNER or ADMIN,
   * and neither role can be SUPPORT.
   */
  async setMemberKind(args: {
    tenantId: string;
    membershipId: string;
    actorRole: TenantRole;
    kind: TenantMembershipKind;
  }): Promise<{
    member: MemberRow;
    previousKind: TenantMembershipKind;
    /** What a conversion to SUPPORT revoked. Both 0 otherwise. */
    revoked: { apiTokens: number; mcpGrants: number };
  }> {
    const result = await prisma.$transaction(async (tx) => {
      const target = await lockMembership(tx, args.membershipId);
      if (!target || target.tenantId !== args.tenantId) throw membershipNotFound();
      ensureCanManage(args.actorRole, target.role);
      const revoked = { apiTokens: 0, mcpGrants: 0 };
      if (args.kind === 'SUPPORT') {
        if (target.role !== 'MEMBER') {
          throw new RekeyError({
            statusCode: 409,
            code: 'SUPPORT_MEMBERSHIP_ROLE',
            message: `A support portal only account is always a MEMBER. This membership is ${target.role}.`,
            fix: 'Change the role to MEMBER first (PATCH /api/v1/tenant/workspace/members/:id), then convert.',
          });
        }
        const others = await tx.applicationGrant.findMany({
          where: { tenantMembershipId: target.id, role: { notIn: [...SUPPORT_GRANT_ROLES] } },
          select: { application: { select: { name: true } } },
        });
        if (others.length > 0) {
          throw new RekeyError({
            statusCode: 409,
            code: 'SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS',
            message: `This member holds a level other than Support or Senior support on: ${others.map((g) => g.application.name).join(', ')}. A support portal only account can hold only those two levels.`,
            fix: `Remove those grants, or change each to ${SUPPORT_GRANT_ROLES.join(' or ')} (PUT /api/v1/tenant/workspace/members/:id/grants), then convert.`,
          });
        }
        // Only on the way in: a repeat on someone who is already an agent has
        // nothing to revoke, and reports nothing.
        if (target.kind !== 'SUPPORT') {
          const theirsHere = { tenantUserId: target.tenantUserId, tenantId: target.tenantId };
          const now = new Date();
          const tokens = await tx.tenantApiToken.updateMany({
            where: { ...theirsHere, revokedAt: null },
            data: { revokedAt: now },
          });
          // Counted per connected client, which is what the member sees as
          // one grant; a client holds one live refresh token at a time.
          const mcp = await tx.tenantMcpRefreshToken.updateMany({
            where: { ...theirsHere, revokedAt: null },
            data: { revokedAt: now },
          });
          await tx.tenantOAuthAuthCode.deleteMany({ where: { ...theirsHere, consumedAt: null } });
          revoked.apiTokens = tokens.count;
          revoked.mcpGrants = mcp.count;
        }
      }
      const updated = await tx.tenantMembership.update({
        where: { id: target.id },
        data: args.kind === 'SUPPORT' ? { kind: 'SUPPORT', legacyWorkspaceRead: false } : { kind: 'STANDARD' },
        include: memberRowInclude,
      });
      return { updated, previousKind: target.kind, revoked };
    });
    invalidateMembershipAuth({ operatorId: result.updated.tenantUserId, membershipId: result.updated.id });
    return { member: shapeMember(result.updated), previousKind: result.previousKind, revoked: result.revoked };
  },

  /**
   * Set or lift a MEMBER's scopes. `null` lifts every restriction.
   *
   * MEMBER only, for the same reason grants are: OWNER/ADMIN short-circuit the
   * gate before scopes are read, so a value stored on them would be a lie
   * the row tells and nothing honours. `ensureCanManage` applies, so an
   * ADMIN edits members and nobody edits an OWNER. A member cannot reach this
   * route at all, the floor above it is what makes self-escalation
   * impossible rather than merely forbidden.
   *
   * Unknown scopes are REFUSED, naming the entries. Silently dropping one is
   * the same trap as silently ignoring a filter parameter: the admin believes
   * they granted something they did not.
   */
  async setMemberScopes(args: {
    tenantId: string;
    membershipId: string;
    actorRole: TenantRole;
    scopes: string[] | null;
  }): Promise<MemberRow> {
    const target = await this.loadMembershipOrThrow(args.tenantId, args.membershipId);
    ensureCanManage(args.actorRole, target.role);
    if (target.role !== 'MEMBER') {
      throw new RekeyError({
        statusCode: 400,
        code: 'SCOPES_MEMBER_ONLY',
        message: `Scopes only apply to MEMBER roles. This membership is ${target.role} and is unrestricted by definition.`,
        fix: 'Change the member role to MEMBER first, then set scopes.',
      });
    }
    if (args.scopes !== null) {
      const bad = invalidScopes(args.scopes);
      if (bad.length > 0) {
        throw new RekeyError({
          statusCode: 400,
          code: 'SCOPE_INVALID',
          message: `Unknown scope${bad.length === 1 ? '' : 's'}: ${bad.join(', ')}.`,
          fix: `Use \`domain:level\` from the registry: ${ALL_SCOPES.join(', ')}.`,
        });
      }
    }
    const updated = await prisma.tenantMembership.update({
      where: { id: target.id },
      data: {
        scopesRestricted: args.scopes !== null,
        scopes: args.scopes === null ? [] : [...new Set(args.scopes)],
      },
      include: memberRowInclude,
    });
    invalidateMembershipAuth({ operatorId: updated.tenantUserId, membershipId: updated.id });
    return shapeMember(updated);
  },

  /**
   * Name and the operator-MCP switch, both OWNER/ADMIN. `renameWorkspace` is
   * kept for its callers; this is the route's entry point.
   */
  async updateWorkspace(args: {
    tenantId: string;
    name?: string;
    operatorMcpEnabled?: boolean;
  }): Promise<{ id: string; name: string; operatorMcpEnabled: boolean }> {
    let name: string | undefined;
    if (args.name !== undefined) {
      name = args.name.trim();
      if (name.length < 2 || name.length > 80) {
        throw new RekeyError({
          statusCode: 400,
          code: 'WORKSPACE_NAME_INVALID',
          message: 'Workspace name must be 2–80 characters.',
          fix: 'Pick a shorter or longer name.',
        });
      }
    }
    return prisma.tenant.update({
      where: { id: args.tenantId },
      data: {
        ...(name !== undefined && { name }),
        ...(args.operatorMcpEnabled !== undefined && { operatorMcpEnabled: args.operatorMcpEnabled }),
      },
      select: { id: true, name: true, operatorMcpEnabled: true },
    });
  },

  async getWorkspace(
    tenantId: string,
  ): Promise<{ id: string; name: string; createdAt: Date; operatorMcpEnabled: boolean }> {
    const t = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, createdAt: true, operatorMcpEnabled: true },
    });
    if (!t) {
      throw new RekeyError({
        statusCode: 404,
        code: 'TENANT_NOT_FOUND',
        message: 'Workspace not found.',
        fix: 'The workspace may have been deleted; switch to another from /tenants.',
      });
    }
    return t;
  },

  /**
   * Create a brand new Tenant for an already-signed-in operator. The caller
   * becomes OWNER. Used when one user wants to spin up a second workspace
   * (e.g. side project) without signing up a second account. Returns the
   * new tenantId, caller should then switch the active workspace via
   * /tenant/auth/switch-workspace.
   *
   * Gated by `WORKSPACE_CREATION`. The gate lives here rather than in the route
   * so it holds for any future caller (the MCP write surface, a CLI) rather
   * than only for the one HTTP verb it was written against. So does the
   * refusal of an account that is a support agent and nothing else.
   */
  async createWorkspaceForUser(args: {
    tenantUserId: string;
    name: string;
    actorEmail: string;
  }): Promise<{ id: string; name: string }> {
    assertWorkspaceCreationAllowed();
    await assertNotSupportOnlyAccount(args.tenantUserId);
    // Every operator has the workspace they signed up into. Another one is
    // another place to hold keys and members, which waits for a confirmed address.
    await assertOperatorVerifiedForCredential(args.tenantUserId, 'create another workspace');
    const name = args.name.trim();
    if (name.length < 2 || name.length > 80) {
      throw new RekeyError({
        statusCode: 400,
        code: 'WORKSPACE_NAME_INVALID',
        message: 'Workspace name must be 2–80 characters.',
        fix: 'Pick a shorter or longer name.',
      });
    }
    const result = await prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        // The deployment default applies here too, a second workspace must
        // not be a way to obtain a wider one than sign-up hands out.
        data: {
          name,
          ownerEmail: args.actorEmail.toLowerCase(),
          ...resolveNewTenantLimits(),
        },
      });
      await tx.tenantMembership.create({
        data: { tenantUserId: args.tenantUserId, tenantId: tenant.id, role: 'OWNER' },
      });
      return tenant;
    });
    return { id: result.id, name: result.name };
  },

  async renameWorkspace(args: { tenantId: string; name: string }): Promise<{ id: string; name: string }> {
    const name = args.name.trim();
    if (name.length < 2 || name.length > 80) {
      throw new RekeyError({
        statusCode: 400,
        code: 'WORKSPACE_NAME_INVALID',
        message: 'Workspace name must be 2–80 characters.',
        fix: 'Pick a shorter or longer name.',
      });
    }
    const updated = await prisma.tenant.update({
      where: { id: args.tenantId },
      data: { name },
      select: { id: true, name: true },
    });
    return updated;
  },
};
