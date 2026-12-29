/**
 * End-user organizations / teams.
 *
 * Mirrors the operator-side workspace model (`tenant-workspaces`) but
 * scoped *inside* an Application, distinct hierarchy:
 *
 *   Application
 *     └─ Organization (this module)
 *          └─ OrganizationMembership[]  (which EndUsers belong, with role)
 *          └─ OrganizationInvitation[]  (pending invites)
 *
 * Roles are per-Application catalog NAMES (`OrganizationRoleDef`), each
 * carrying a `baseRole` of OWNER / ADMIN / MEMBER. Everything in this file
 * gates on the BASE tier and never on the name, so an app can define
 * `content-manager` (baseRole MEMBER) and every invariant below still holds
 * without this module learning the word.
 *
 * Base-tier rules (intentionally close to Clerk's contract):
 *   - OWNER: invite anyone, change anyone's role, remove anyone, transfer
 *     ownership. There must always be at least one OWNER-tier member per Org.
 *   - ADMIN: manage anyone below OWNER, so ADMINs can add, re-role and remove
 *     other ADMINs as well as MEMBERs (see `canManage`).
 *   - MEMBER: read-only.
 *
 * Two different credentials author the two halves. The catalog (which names
 * exist) is operator-authored via the tenant JWT. Assignment (who holds which
 * name) is org-authored: an OWNER/ADMIN acting with their own end-user access
 * token on `PATCH /:id/members/:euid` and `POST /:id/invitations`. Nothing here
 * requires an operator to hand out a role.
 *
 * `authConfig.organizationsEnabled` gates org **creation** only
 * (`ensureOrgsEnabled` has one call site, in `create`). Turning the toggle off
 * does not freeze existing orgs: invitations can still be minted and accepted,
 * roles changed, members removed. That is deliberate, an operator disabling the
 * feature still needs to wind existing teams down, but it means this is not a
 * kill-switch, so don't rely on it to stop membership churn.
 *
 * The active organization for a session is carried on the `eu_access`
 * JWT as the `oid` claim (mirrors the operator-side `tid`). Users
 * without an active org get `oid: undefined`; switching org re-mints the
 * pair via `/me/organizations/:id/switch`. Invariants are enforced by
 * the service, not the JWT, the middleware re-confirms membership on
 * every request.
 */

import type {
  Application,
  Organization,
  OrganizationBaseRole,
  OrganizationMembership,
  Prisma,
} from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { assertMetadataWithinLimit } from '../../lib/metadata-limit.js';
import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { organizationRolesService } from '../organization-roles/organization-roles.service.js';
import { withSavepoint } from '../../lib/savepoint.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import { assertAllowedTokenUrl } from '../../lib/app-url.js';
import { hashInviteToken } from './invitation-token.js';
import { mailInvitation } from './organization-invitation-email.js';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

function ensureOrgsEnabled(application: { authConfig: unknown }): void {
  const config = AuthConfigSchema.parse(application.authConfig);
  if (!config.organizationsEnabled) {
    throw new RekeyError({
      statusCode: 400,
      code: 'ORGANIZATIONS_NOT_ENABLED',
      message: 'Organizations are not enabled for this Application.',
      fix: 'Flip `authConfig.organizationsEnabled = true` on the Application (Panel → your product → Settings → Sign-in methods → Team accounts).',
    });
  }
}

/**
 * Role-level write authorisation, on BASE tiers only. `caller` is the tier of
 * the member making the change; `target` is the tier being assigned or removed.
 * Callers resolve names to tiers before reaching here, so a custom role can
 * never sidestep the ladder by being spelled differently.
 *
 *   OWNER → can assign/remove any tier
 *   ADMIN → can assign/remove MEMBER and ADMIN only
 *   MEMBER → can do nothing
 */
function canManage(caller: OrganizationBaseRole, target: OrganizationBaseRole): boolean {
  if (caller === 'OWNER') return true;
  if (caller === 'ADMIN') return target !== 'OWNER';
  return false;
}

export interface OrganizationDto {
  id: string;
  applicationId: string;
  name: string;
  slug: string;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface MembershipDto {
  id: string;
  organizationId: string;
  endUserId: string;
  /** A catalog name: the app's vocabulary ("editor"), not a fixed enum. */
  role: string;
  /** The tier that name maps to. What every Rekey-side gate compares. */
  baseRole: OrganizationBaseRole;
  createdAt: Date;
}

export interface InvitationDto {
  id: string;
  organizationId: string;
  email: string;
  role: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/**
 * Who made an operator membership write, for the security log. Required on
 * both admin membership writes so no surface (panel, REST, MCP) can skip the
 * audit trail.
 */
export interface OperatorMembershipActor {
  tenantUserId: string;
  tenantId: string;
  ip?: string | null | undefined;
  userAgent?: string | null | undefined;
  /** Set by the MCP tools so the trail says an agent did it. */
  via?: 'operator_mcp' | undefined;
}

function auditMembershipWrite(
  type: 'app.organization_member_added' | 'app.organization_member_role_changed',
  actor: OperatorMembershipActor,
  m: MembershipDto,
  applicationId: string,
): void {
  void recordSecurityEvent({
    type,
    actorType: 'operator',
    actorId: actor.tenantUserId,
    tenantId: actor.tenantId,
    applicationId,
    ip: actor.ip ?? null,
    userAgent: actor.userAgent ?? null,
    metadata: {
      ...(actor.via !== undefined && { via: actor.via }),
      organizationId: m.organizationId,
      endUserId: m.endUserId,
      role: m.role,
      baseRole: m.baseRole,
    },
  });
}

/** Operator list filter: case-insensitive substring of the name or slug. */
function organizationSearch(applicationId: string, query: string | undefined): Prisma.OrganizationWhereInput {
  const q = query?.trim();
  if (!q) return { applicationId };
  return {
    applicationId,
    OR: [{ name: { contains: q, mode: 'insensitive' } }, { slug: { contains: q.toLowerCase() } }],
  };
}

function shape(o: Organization): OrganizationDto {
  return {
    id: o.id,
    applicationId: o.applicationId,
    name: o.name,
    slug: o.slug,
    metadata: o.metadata ?? null,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

function shapeMembership(m: OrganizationMembership, baseRole: OrganizationBaseRole): MembershipDto {
  return {
    id: m.id,
    organizationId: m.organizationId,
    endUserId: m.endUserId,
    role: m.role,
    baseRole,
    createdAt: m.createdAt,
  };
}

/**
 * Serialise every membership change in one organization.
 *
 * The last-owner guard is check-then-act: count the owner-tier members, then
 * demote or remove one. Two concurrent demotions against an organization with
 * exactly two owners both read 2, both pass, and both commit, leaving zero.
 * Taking a row lock over the organization's memberships first makes the second
 * transaction wait for the first to commit, so its count sees the new reality.
 *
 * `FOR UPDATE` needs raw SQL because Prisma has no lock clause. The lock is
 * taken on `organization_memberships` rows for this organization, which is the
 * same set the count reads and the write touches.
 */
async function withOrganizationMembershipLock<T>(
  organizationId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM organization_memberships WHERE organization_id = ${organizationId} FOR UPDATE`;
    return fn(tx);
  });
}

/**
 * Delete a membership, refusing to remove the last OWNER. Counted across every
 * OWNER-tier name, not the literal 'OWNER'. Guard and delete run under the same
 * row lock as setMemberRole, so a concurrent demotion and removal cannot both
 * see the same owner count and both win.
 */
async function deleteMembership(args: {
  applicationId: string;
  organizationId: string;
  endUserId: string;
  baseRole: OrganizationBaseRole;
}): Promise<{ removed: boolean }> {
  const ownerNames = await organizationRolesService.ownerRoleNames(args.applicationId);
  await withOrganizationMembershipLock(args.organizationId, async (tx) => {
    if (args.baseRole === 'OWNER') {
      const owners = await tx.organizationMembership.count({
        // An erased account cannot act, so it does not count as an owner.
        where: { organizationId: args.organizationId, role: { in: ownerNames }, endUser: { erasedAt: null } },
      });
      if (owners <= 1) {
        throw new RekeyError({
          statusCode: 409,
          code: 'ORGANIZATION_LAST_OWNER',
          message: 'Cannot remove the last OWNER. Transfer ownership first.',
          fix: 'Promote another member to OWNER before leaving or being removed.',
        });
      }
    }
    await tx.organizationMembership.delete({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.endUserId,
        },
      },
    });
  });
  return { removed: true };
}

/**
 * Redeem an invitation inside the caller's transaction, so sign-up can create
 * the account and join it to the organization together. The caller reads
 * `usableRoles` beforehand (it goes through the global client, which inside
 * the transaction would hold a second pool connection) and kicks
 * `deliveryIds` after the commit. The row is locked, so a concurrent revoke or
 * accept is either seen here or waits for this one.
 *
 * @example
 *   const { membership } = await redeemInvitation(tx, { application, actorEndUserId, rawToken, usableRoles });
 */
export async function redeemInvitation(
  tx: Prisma.TransactionClient,
  args: {
    application: { id: string };
    actorEndUserId: string;
    rawToken: string;
    usableRoles: ReadonlySet<string>;
  },
): Promise<{ membership: OrganizationMembership; deliveryIds: string[] }> {
  const tokenHash = hashInviteToken(args.rawToken);
  await tx.$queryRaw`SELECT id FROM organization_invitations WHERE token_hash = ${tokenHash} FOR UPDATE`;
  const inv = await tx.organizationInvitation.findUnique({
    where: { tokenHash },
    include: { organization: true },
  });
  if (!inv || inv.revokedAt || inv.acceptedAt) {
    throw new RekeyError({
      statusCode: 400,
      code: 'ORGANIZATION_INVITATION_NOT_USABLE',
      message: 'Invitation is missing, revoked, or already accepted.',
      fix: 'Ask an OWNER / ADMIN for a fresh invite.',
    });
  }
  if (inv.expiresAt <= new Date()) {
    throw new RekeyError({
      statusCode: 400,
      code: 'ORGANIZATION_INVITATION_EXPIRED',
      message: 'Invitation has expired.',
      fix: 'Ask an OWNER / ADMIN for a fresh invite.',
    });
  }
  if (inv.organization.applicationId !== args.application.id) {
    throw new RekeyError({
      statusCode: 401,
      code: 'ORGANIZATION_INVITATION_WRONG_APPLICATION',
      message: 'This invitation belongs to a different application.',
      fix: 'Use the secret key for the Application this invitation was created under.',
    });
  }
  // Bind the invitation to the address it was issued to. Checked AFTER the
  // Application scope so a token from another App still reports the
  // cross-Application error rather than leaking whose address it names.
  const accepting = await tx.endUser.findUniqueOrThrow({
    where: { id: args.actorEndUserId },
    select: { email: true },
  });
  if (accepting.email.toLowerCase() !== inv.email.toLowerCase()) {
    throw new RekeyError({
      statusCode: 403,
      code: 'ORGANIZATION_INVITATION_EMAIL_MISMATCH',
      message: 'This invitation was issued to a different email address.',
      fix: 'Sign in as the invited address, then accept, or ask an OWNER / ADMIN to re-invite the address you are signed in as.',
    });
  }
  // Idempotent member-already-joined check (concurrent accept retry).
  const existing = await tx.organizationMembership.findUnique({
    where: {
      organizationId_endUserId: {
        organizationId: inv.organizationId,
        endUserId: args.actorEndUserId,
      },
    },
  });
  // The role may have been disabled between issuing and redeeming. Joining
  // at a role that immediately refuses is worse than saying so.
  if (!args.usableRoles.has(inv.role)) {
    throw new RekeyError({
      statusCode: 400,
      code: 'ORGANIZATION_ROLE_DISABLED',
      message: `The role this invitation grants ("${inv.role}") is currently disabled.`,
      fix: 'Ask an OWNER or ADMIN to re-invite you at a role that is enabled.',
    });
  }
  let membership: OrganizationMembership;
  if (existing) {
    membership = existing;
  } else {
    try {
      // Inside a savepoint so the P2002 below leaves the transaction usable
      // for the read that recovers from it.
      membership = await withSavepoint(tx, () =>
        tx.organizationMembership.create({
          data: {
            organizationId: inv.organizationId,
            endUserId: args.actorEndUserId,
            role: inv.role,
          },
        }),
      );
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        membership = await tx.organizationMembership.findUniqueOrThrow({
          where: {
            organizationId_endUserId: {
              organizationId: inv.organizationId,
              endUserId: args.actorEndUserId,
            },
          },
        });
      } else {
        throw e;
      }
    }
  }
  // Conditional, so of concurrent accepts of one invitation exactly one
  // records it and announces it; the others return the same membership.
  const acceptedAt = new Date();
  const { count } = await tx.organizationInvitation.updateMany({
    where: { id: inv.id, acceptedAt: null },
    data: { acceptedAt, acceptedById: args.actorEndUserId },
  });
  if (count === 0) return { membership, deliveryIds: [] as string[] };
  const ids = await enqueueEvent(tx, {
    applicationId: args.application.id,
    type: 'organization.invitation.accepted',
    data: {
      invitation: {
        id: inv.id,
        organizationId: inv.organizationId,
        email: inv.email,
        role: inv.role,
        acceptedAt: acceptedAt.toISOString(),
      },
      membership: {
        id: membership.id,
        organizationId: membership.organizationId,
        endUserId: membership.endUserId,
        role: membership.role,
      },
    },
  });
  return { membership, deliveryIds: ids };
}

export const organizationsService = {
  /**
   * Create a new Organization with the calling EndUser as its OWNER.
   * Atomic, if either the org row or the membership row fails the whole
   * thing rolls back.
   */
  async create(args: {
    application: { id: string; authConfig: unknown };
    creatorEndUserId: string;
    name: string;
    slug: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ organization: OrganizationDto; membership: MembershipDto }> {
    ensureOrgsEnabled(args.application);
    const slug = args.slug.toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new RekeyError({
        statusCode: 400,
        code: 'ORGANIZATION_SLUG_INVALID',
        message: `Slug "${args.slug}" must be 1-40 chars of [a-z0-9-], start + end alphanumeric.`,
        fix: 'Use e.g. "acme-prod" or "team-42".',
      });
    }
    if (args.metadata !== undefined) assertMetadataWithinLimit(args.metadata);
    try {
      return await prisma.$transaction(async (tx) => {
        const org = await tx.organization.create({
          data: {
            applicationId: args.application.id,
            name: args.name,
            slug,
            ...(args.metadata !== undefined && { metadata: args.metadata as never }),
          },
        });
        // The built-in OWNER row is seeded on every Application and cannot be
        // deleted, so this name always resolves.
        const membership = await tx.organizationMembership.create({
          data: {
            organizationId: org.id,
            endUserId: args.creatorEndUserId,
            role: 'OWNER',
          },
        });
        return { organization: shape(org), membership: shapeMembership(membership, 'OWNER') };
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        throw new RekeyError({
          statusCode: 409,
          code: 'ORGANIZATION_SLUG_TAKEN',
          message: `An organization with slug "${slug}" already exists in this application.`,
          fix: 'Pick a different slug.',
        });
      }
      throw e;
    }
  },

  /** List organizations the caller is a member of (within their Application). */
  async listMine(args: {
    application: { id: string };
    endUserId: string;
    take?: number;
    skip?: number;
  }): Promise<Array<OrganizationDto & { role: string; baseRole: OrganizationBaseRole }>> {
    const [rows, bases] = await Promise.all([
      prisma.organizationMembership.findMany({
        where: { endUserId: args.endUserId, organization: { applicationId: args.application.id } },
        include: { organization: true },
        orderBy: { createdAt: 'asc' },
        ...(args.take !== undefined ? { take: args.take } : {}),
        ...(args.skip !== undefined ? { skip: args.skip } : {}),
      }),
      organizationRolesService.baseRoleMap(args.application.id),
    ]);
    return rows.map((r) => ({
      ...shape(r.organization),
      role: r.role,
      baseRole: bases.get(r.role) ?? 'MEMBER',
    }));
  },

  /** Total organizations `listMine` would return, ignoring take/skip. */
  async countMine(args: { application: { id: string }; endUserId: string }): Promise<number> {
    return prisma.organizationMembership.count({
      where: { endUserId: args.endUserId, organization: { applicationId: args.application.id } },
    });
  },

  /** Fetch one organization the caller is a member of, or 403 if not a member. */
  async get(args: {
    application: { id: string };
    endUserId: string;
    organizationId: string;
  }): Promise<OrganizationDto & { role: string; baseRole: OrganizationBaseRole }> {
    // Deliberately delegated rather than repeating the lookup: this used to
    // carry its own copy of the membership check, so the disabled-role refusal
    // added to `requireMembership` did not apply here and a revoked member
    // could still read the organization. One gate, one place.
    const m = await this.requireMembership({
      application: args.application,
      actorEndUserId: args.endUserId,
      organizationId: args.organizationId,
    });
    const organization = await prisma.organization.findUniqueOrThrow({
      where: { id: m.organizationId },
    });
    return {
      ...shape(organization),
      role: m.role,
      baseRole: await organizationRolesService.baseRoleOrLeast(args.application.id, m.role),
    };
  },

  /** Metadata + name updates. OWNER or ADMIN (see `requireRole` below). */
  async update(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
    name?: string;
    metadata?: Record<string, unknown>;
  }): Promise<OrganizationDto> {
    const m = await this.requireRole(args, ['OWNER', 'ADMIN']);
    if (args.metadata !== undefined) assertMetadataWithinLimit(args.metadata);
    const updated = await prisma.organization.update({
      where: { id: m.organizationId },
      data: {
        ...(args.name !== undefined && { name: args.name }),
        ...(args.metadata !== undefined && { metadata: args.metadata as never }),
      },
    });
    return shape(updated);
  },

  /** List org members. Any member can list. */
  async listMembers(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
    take?: number;
    skip?: number;
  }): Promise<Array<MembershipDto & { email: string }>> {
    await this.requireMembership(args);
    const [rows, bases] = await Promise.all([
      prisma.organizationMembership.findMany({
        where: { organizationId: args.organizationId },
        include: { endUser: { select: { email: true } } },
        orderBy: { createdAt: 'asc' },
        ...(args.take !== undefined ? { take: args.take } : {}),
        ...(args.skip !== undefined ? { skip: args.skip } : {}),
      }),
      organizationRolesService.baseRoleMap(args.application.id),
    ]);
    return rows.map((r) => ({
      ...shapeMembership(r, bases.get(r.role) ?? 'MEMBER'),
      email: r.endUser.email,
    }));
  },

  /**
   * Total members of an org, ignoring take/skip.
   *
   * Runs the same `requireMembership` gate as `listMembers` rather than
   * trusting the caller to have run it, the two are invoked concurrently
   * from the route, so a count that skipped the check would leak a member
   * tally for an org the caller does not belong to.
   */
  async countMembers(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
  }): Promise<number> {
    await this.requireMembership(args);
    return prisma.organizationMembership.count({
      where: { organizationId: args.organizationId },
    });
  },

  /**
   * Create an invitation and email its link to the invited address.
   * Hash-only storage; raw shown once. Caller's role must `canManage` the
   * target role. `emailSent` is false when nothing went out (see
   * `mailInvitation`); the invitation stands either way.
   */
  async createInvitation(args: {
    application: Application;
    actorEndUserId: string;
    organizationId: string;
    email: string;
    /** Omit to use the Application's default organization role. */
    role?: string | undefined;
    /** The emailed link, with `{token}` where the token goes. Must be on one of the Application's own origins. */
    inviteUrl?: string | undefined;
  }): Promise<{ rawToken: string; invitation: InvitationDto; emailSent: boolean }> {
    assertAllowedTokenUrl(args.application, args.inviteUrl, 'inviteUrl');
    const actor = await this.requireMembership(args);
    // The target role is caller-supplied, so it goes through the strict
    // resolver: an unknown name is a 400 here rather than an invitation that
    // fails at accept time. The actor's own stored role uses the lenient one.
    // Omitting it falls back to the catalog's default, which is what makes
    // `isDefault` mean something on the invite path rather than only on
    // operator add-member.
    const target =
      args.role === undefined
        ? await organizationRolesService.getDefault(args.application.id)
        : await organizationRolesService.require(args.application.id, args.role);
    const actorBase = await organizationRolesService.baseRoleOrLeast(
      args.application.id,
      actor.role,
    );
    if (!canManage(actorBase, target.baseRole)) {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_ROLE_INSUFFICIENT',
        message: `Your role (${actor.role}, tier ${actorBase}) cannot invite to ${target.name} (tier ${target.baseRole}).`,
        fix: 'Ask an OWNER (or any role whose tier is greater-than-or-equal to the target).',
      });
    }
    const email = args.email.toLowerCase();
    const existing = await prisma.organizationMembership.findFirst({
      where: { organizationId: args.organizationId, endUser: { email } },
    });
    if (existing) {
      throw new RekeyError({
        statusCode: 409,
        code: 'ORGANIZATION_ALREADY_MEMBER',
        message: `${email} is already a member of this organization.`,
        fix: 'Use change-role on the existing membership instead.',
      });
    }
    const raw = randomBytes(32).toString('base64url');
    const { invitation, deliveryIds } = await prisma.$transaction(async (tx) => {
      const row = await tx.organizationInvitation.create({
        data: {
          organizationId: args.organizationId,
          email,
          role: target.name,
          tokenHash: hashInviteToken(raw),
          expiresAt: new Date(Date.now() + INVITATION_LIFETIME_MS),
          invitedById: args.actorEndUserId,
        },
      });
      const ids = await enqueueEvent(tx, {
        applicationId: args.application.id,
        type: 'organization.invitation.created',
        data: {
          invitation: {
            id: row.id,
            organizationId: row.organizationId,
            email: row.email,
            role: row.role,
            invitedById: row.invitedById,
            expiresAt: row.expiresAt.toISOString(),
            createdAt: row.createdAt.toISOString(),
          },
        },
      });
      return { invitation: row, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    const [organization, inviter] = await Promise.all([
      prisma.organization.findUniqueOrThrow({ where: { id: args.organizationId }, select: { name: true } }),
      prisma.endUser.findUniqueOrThrow({ where: { id: args.actorEndUserId }, select: { email: true } }),
    ]);
    const emailSent = await mailInvitation({
      application: args.application,
      to: email,
      rawToken: raw,
      inviteUrl: args.inviteUrl,
      inviterEmail: inviter.email,
      organizationName: organization.name,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
    });
    return { rawToken: raw, invitation: shapeInvitation(invitation), emailSent };
  },

  /**
   * Accept an invitation. Caller must be authenticated, we use their EndUser
   * id for the membership row, and their email must MATCH the address the
   * invitation was issued to.
   *
   * That binding used to be absent, on the reasoning that "the customer's app
   * can decide whether to gate accept on email match. (Most apps do, at the
   * UI layer.)" Both halves were wrong. A UI-layer check is not a check: the
   * token travels by email, Slack, or text and the accept endpoint is reachable
   * with any authenticated session, so anyone who obtains a forwarded or leaked
   * invite link joins the organization at the invited role, up to OWNER, which
   * is organization takeover. And it is not the customer's decision to make,
   * because there is no field they can send to turn it on.
   *
   * The operator twin (`tenantWorkspacesService.acceptInvitation`) has enforced
   * this all along and names the same attack in its own comment. This is that
   * check, ported: same 403, same reasoning, one surface behind.
   *
   * **User-visible contract change.** An accept by a session whose email
   * differs from the invited address now answers 403
   * ORGANIZATION_INVITATION_EMAIL_MISMATCH instead of silently succeeding.
   * Integrations that invite `a@x.com` and accept as `b@x.com` will break, and
   * that is the point, they were relying on the hole.
   */
  async acceptInvitation(args: {
    application: { id: string };
    actorEndUserId: string;
    rawToken: string;
  }): Promise<MembershipDto> {
    // Before the transaction: the catalog is read through the global client,
    // which inside the callback would hold a second pool connection.
    const usableRoles = await organizationRolesService.usableNames(args.application.id);
    const { membership: accepted, deliveryIds } = await prisma.$transaction((tx) =>
      redeemInvitation(tx, { ...args, usableRoles }),
    );
    kickDeliveries(deliveryIds);
    return shapeMembership(
      accepted,
      await organizationRolesService.baseRoleOrLeast(args.application.id, accepted.role),
    );
  },

  /** OWNER/ADMIN-only invitation revoke. Idempotent. */
  async revokeInvitation(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
    invitationId: string;
  }): Promise<{ revoked: boolean }> {
    await this.requireRole({ ...args }, ['OWNER', 'ADMIN']);
    const inv = await prisma.organizationInvitation.findUnique({
      where: { id: args.invitationId },
    });
    if (!inv || inv.organizationId !== args.organizationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'ORGANIZATION_INVITATION_NOT_FOUND',
        message: 'Invitation not found.',
        fix: 'List invitations to confirm the id.',
      });
    }
    if (inv.revokedAt || inv.acceptedAt) {
      return { revoked: false };
    }
    await prisma.organizationInvitation.update({
      where: { id: inv.id },
      data: { revokedAt: new Date() },
    });
    return { revoked: true };
  },

  /**
   * Change a member's role. Caller must `canManage` BOTH the current and
   * target role. Refuses to downgrade the only OWNER (would orphan the org).
   */
  async setMemberRole(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
    targetEndUserId: string;
    newRole: string;
  }): Promise<MembershipDto> {
    const actor = await this.requireMembership(args);
    const target = await prisma.organizationMembership.findUnique({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.targetEndUserId,
        },
      },
    });
    if (!target) {
      throw new RekeyError({
        statusCode: 404,
        code: 'ORGANIZATION_MEMBER_NOT_FOUND',
        message: 'That user is not a member of this organization.',
        fix: 'List members to confirm.',
      });
    }
    const newRoleDef = await organizationRolesService.require(args.application.id, args.newRole);
    const [actorBase, targetBase] = await Promise.all([
      organizationRolesService.baseRoleOrLeast(args.application.id, actor.role),
      organizationRolesService.baseRoleOrLeast(args.application.id, target.role),
    ]);
    if (!canManage(actorBase, targetBase) || !canManage(actorBase, newRoleDef.baseRole)) {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_ROLE_INSUFFICIENT',
        message: `Your role (${actor.role}, tier ${actorBase}) cannot change a ${target.role} to ${args.newRole}.`,
        fix: 'OWNER tier can manage anyone; ADMIN can manage MEMBER/ADMIN tiers only.',
      });
    }
    // Counted across every OWNER-TIER role name. An Application may define more
    // than one (e.g. a custom `founder`), and counting only the literal 'OWNER'
    // would let the final owner be demoted.
    const ownerNames = await organizationRolesService.ownerRoleNames(args.application.id);
    const demotesAnOwner = targetBase === 'OWNER' && newRoleDef.baseRole !== 'OWNER';
    const updated = await withOrganizationMembershipLock(args.organizationId, async (tx) => {
      if (demotesAnOwner) {
        const owners = await tx.organizationMembership.count({
          // An erased account cannot act, so it does not count as an owner.
        where: { organizationId: args.organizationId, role: { in: ownerNames }, endUser: { erasedAt: null } },
        });
        if (owners <= 1) {
          throw new RekeyError({
            statusCode: 409,
            code: 'ORGANIZATION_LAST_OWNER',
            message: 'Cannot demote the last OWNER. Promote another member to OWNER first.',
            fix: 'Pick another member, set their role to OWNER, then retry this change.',
          });
        }
      }
      return tx.organizationMembership.update({
        where: {
          organizationId_endUserId: {
            organizationId: args.organizationId,
            endUserId: args.targetEndUserId,
          },
        },
        data: { role: args.newRole },
      });
    });
    return shapeMembership(updated, newRoleDef.baseRole);
  },

  /**
   * Remove a member. Caller must `canManage` the target's role. Cannot
   * remove the last OWNER. Removing yourself is `leave`, with its rules.
   */
  async removeMember(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
    targetEndUserId: string;
  }): Promise<{ removed: boolean }> {
    if (args.actorEndUserId === args.targetEndUserId) return this.leave(args);
    const actor = await this.requireMembership(args);
    const target = await prisma.organizationMembership.findUnique({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.targetEndUserId,
        },
      },
    });
    if (!target) return { removed: false };
    const [actorBase, targetBase] = await Promise.all([
      organizationRolesService.baseRoleOrLeast(args.application.id, actor.role),
      organizationRolesService.baseRoleOrLeast(args.application.id, target.role),
    ]);
    if (!canManage(actorBase, targetBase)) {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_ROLE_INSUFFICIENT',
        message: `Your role (${actor.role}, tier ${actorBase}) cannot remove a ${target.role}.`,
        fix: 'OWNER manages anyone, ADMIN manages MEMBER. To remove yourself, leave the organization instead.',
      });
    }
    return deleteMembership({
      applicationId: args.application.id,
      organizationId: args.organizationId,
      endUserId: args.targetEndUserId,
      baseRole: targetBase,
    });
  },

  /**
   * Caller self-leaves. An OWNER cannot leave: billing (payment + benefits) is
   * tied to the owner, and ownership transfer is operator-only (via the Panel /
   * support, see decisions 2026-05-27 22:55). A co-owner must demote themselves
   * to ADMIN first; a sole owner must have support re-point ownership.
   */
  async leave(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
  }): Promise<{ removed: boolean }> {
    const membership = await this.requireMembership(args);
    const base = await organizationRolesService.baseRoleOrLeast(
      args.application.id,
      membership.role,
    );
    if (base === 'OWNER') {
      throw new RekeyError({
        statusCode: 409,
        code: 'ORGANIZATION_OWNER_CANNOT_LEAVE',
        message: 'An OWNER cannot leave, payment and benefits are tied to the owner.',
        fix: 'Transfer ownership first (via the Panel / Rekey support), or demote yourself to ADMIN if there is another OWNER.',
      });
    }
    return deleteMembership({
      applicationId: args.application.id,
      organizationId: args.organizationId,
      endUserId: args.actorEndUserId,
      baseRole: base,
    });
  },

  /**
   * An OWNER deletes their own team. Refused while the team still holds
   * something paid for (a live plan, a working licence, unspent credits),
   * because deleting the team deletes those with it.
   *
   * @example
   * await organizationsService.deleteByOwner({ application, actorEndUserId: user.id, organizationId: org.id });
   */
  async deleteByOwner(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
  }): Promise<{ deleted: boolean }> {
    const membership = await this.requireMembership(args);
    const base = await organizationRolesService.baseRoleOrLeast(args.application.id, membership.role);
    if (base !== 'OWNER') {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_ROLE_INSUFFICIENT',
        message: 'Only an owner can delete a team.',
        fix: 'Ask an owner of the team to delete it.',
      });
    }
    // Under a lock on the team's row, so a purchase landing between the count
    // and the delete waits and then fails instead of being cascade-deleted.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${args.organizationId} FOR UPDATE`;
      const [plans, licences, credits] = await Promise.all([
        tx.subscription.count({
          where: {
            beneficiaryOrgId: args.organizationId,
            OR: [
              { status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
              // A checkout the team may still be paying.
              { status: 'PENDING', createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
            ],
          },
        }),
        tx.license.count({ where: { organizationId: args.organizationId, status: 'ACTIVE' } }),
        tx.creditBalance.count({ where: { organizationId: args.organizationId, balance: { gt: 0 } } }),
      ]);
      if (plans + licences + credits > 0) {
        throw new RekeyError({
          statusCode: 409,
          code: 'ORGANIZATION_HAS_PAID_ITEMS',
          message: `This team still holds ${plans} live plan(s), ${licences} working licence(s) and ${credits} credit balance(s). Deleting it would delete them.`,
          fix: 'Cancel the plans and wait for them to end, or ask the seller to move or revoke what the team holds, then delete it. A checkout opened for the team in the last hour counts as a plan.',
          details: { plans, licences, creditBalances: credits },
        });
      }
      await tx.organization.delete({ where: { id: args.organizationId } });
    });
    return { deleted: true };
  },

  /**
   * Internal, assert the caller is a member of the org under the given
   * Application. Returns the membership row (with role) on success.
   */
  async requireMembership(args: {
    application: { id: string };
    actorEndUserId: string;
    organizationId: string;
  }): Promise<OrganizationMembership> {
    const m = await prisma.organizationMembership.findUnique({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.actorEndUserId,
        },
      },
      include: { organization: true },
    });
    if (!m || m.organization.applicationId !== args.application.id) {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_NOT_MEMBER',
        message: 'You are not a member of this organization.',
        fix: 'Ask an OWNER for an invitation.',
      });
    }
    // Revocation reaches EXISTING holders here. A disabled role stays on the
    // membership so the operator can re-enable it and everyone resumes, but
    // while it is off the member cannot act on the organization at all.
    //
    // Refused out loud rather than degraded to MEMBER: silently leaving someone
    // with less authority than they had, and telling nobody, is how a
    // revocation gets mistaken for a bug in the customer's app.
    if (!(await organizationRolesService.isUsable(args.application.id, m.role))) {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_ROLE_DISABLED',
        message: `Your role in this organization ("${m.role}") is currently disabled.`,
        fix: 'Ask an operator to re-enable the role, or an OWNER to move you to another one.',
      });
    }
    return m;
  },

  /**
   * Non-throwing membership check. Returns true iff the end-user is a member of
   * the org under this Application. Used to *default* a subject to the session's
   * active org without 403-ing when membership lapsed (the explicit
   * `?organizationId=` path still uses `requireMembership`).
   */
  async isMember(args: {
    applicationId: string;
    endUserId: string;
    organizationId: string;
  }): Promise<boolean> {
    const m = await prisma.organizationMembership.findUnique({
      where: {
        organizationId_endUserId: { organizationId: args.organizationId, endUserId: args.endUserId },
      },
      include: { organization: { select: { applicationId: true } } },
    });
    if (!m || m.organization.applicationId !== args.applicationId) return false;
    // Same rule as `requireMembership`, without the throw: this decides whether
    // an org is used as the default billing subject, and a revoked member must
    // not keep spending against it.
    return organizationRolesService.isUsable(args.applicationId, m.role);
  },

  /**
   * The caller's role INSIDE their active organization, for `GET /me`.
   *
   * `/me` used to return `activeOrganizationId` next to `EndUser.role`, and
   * those two fields describe different axes: the id is org-scoped, the role is
   * app-wide. An integrator reading `user.role` right after an org switch got
   * the application-wide answer and had no signal that it was not the org one:
   * the two roles sat at different distances, one field away versus one request
   * away. This closes that: the org role travels with the org id.
   *
   * Returns null when there is no active org, or when membership lapsed since
   * the token was minted. That mirrors `GET /billing/entitlements`, which
   * degrades a stale `oid` to the personal view rather than 403-ing the call.
   * An `oid` claim is a hint, never an authorization.
   */
  async activeRoleFor(args: {
    applicationId: string;
    endUserId: string;
    organizationId: string | null | undefined;
  }): Promise<{ role: string; baseRole: OrganizationBaseRole } | null> {
    if (!args.organizationId) return null;
    const m = await prisma.organizationMembership.findUnique({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.endUserId,
        },
      },
      include: { organization: { select: { applicationId: true } } },
    });
    if (!m || m.organization.applicationId !== args.applicationId) return null;
    // A disabled role reports as no active organization, the same as a lapsed
    // membership. Naming a role the holder cannot use would have every client
    // render an authority they do not have.
    if (!(await organizationRolesService.isUsable(args.applicationId, m.role))) return null;
    return {
      role: m.role,
      baseRole: await organizationRolesService.baseRoleOrLeast(args.applicationId, m.role),
    };
  },

  /** Internal. Asserts the caller's role TIER is in `allowed`. */
  async requireRole(
    args: {
      application: { id: string };
      actorEndUserId: string;
      organizationId: string;
    },
    allowed: ReadonlyArray<OrganizationBaseRole>,
  ): Promise<OrganizationMembership> {
    const m = await this.requireMembership(args);
    // Compare TIERS, not names. A member holding a custom `content-manager`
    // role clears an ADMIN-tier gate iff that role's baseRole is ADMIN.
    const base = await organizationRolesService.baseRoleOrLeast(args.application.id, m.role);
    if (!allowed.includes(base)) {
      throw new RekeyError({
        statusCode: 403,
        code: 'ORGANIZATION_ROLE_INSUFFICIENT',
        message: `This action requires one of these tiers: ${allowed.join(', ')}. Your role: ${m.role} (tier ${base}).`,
        fix: 'Ask an OWNER (or any role with greater authority).',
      });
    }
    return m;
  },

  // ---------------------------------------------------------------------------
  // Operator / admin surface (panel).
  //
  // Scoped by `applicationId` ONLY, there is no membership requirement
  // because the operator owns the Application, not the org. The end-user
  // CRUD above always proves membership; these methods deliberately don't.
  //
  // Intentionally NOT gated by `organizationsEnabled`: an operator may need
  // to inspect or clean up orgs that were created before the feature was
  // toggled off. The end-user-facing mutating routes stay gated.
  // ---------------------------------------------------------------------------

  /** List every org in an Application with member + pending-invite counts. */
  async adminList(args: {
    applicationId: string;
    take?: number;
    skip?: number;
    /** Case-insensitive substring of the name or slug. */
    query?: string | undefined;
  }): Promise<Array<OrganizationDto & { memberCount: number; pendingInvitationCount: number }>> {
    const rows = await prisma.organization.findMany({
      where: organizationSearch(args.applicationId, args.query),
      orderBy: { createdAt: 'desc' },
      include: {
        _count: {
          select: {
            memberships: true,
            invitations: { where: { acceptedAt: null, revokedAt: null } },
          },
        },
      },
      ...(args.take !== undefined ? { take: args.take } : {}),
      ...(args.skip !== undefined ? { skip: args.skip } : {}),
    });
    return rows.map((r) => ({
      ...shape(r),
      memberCount: r._count.memberships,
      pendingInvitationCount: r._count.invitations,
    }));
  },

  /** Total organizations in an Application matching `query`, ignoring take/skip. */
  async adminCount(args: { applicationId: string; query?: string | undefined }): Promise<number> {
    return prisma.organization.count({ where: organizationSearch(args.applicationId, args.query) });
  },

  /** Full operator view of one org: members (with email) + pending invitations. */
  async adminGet(args: {
    applicationId: string;
    organizationId: string;
  }): Promise<{
    organization: OrganizationDto;
    members: Array<MembershipDto & { email: string }>;
    invitations: InvitationDto[];
  }> {
    const org = await this.adminLoadOrThrow(args);
    const [members, invitations, bases] = await Promise.all([
      prisma.organizationMembership.findMany({
        where: { organizationId: org.id },
        include: { endUser: { select: { email: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.organizationInvitation.findMany({
        where: { organizationId: org.id, acceptedAt: null, revokedAt: null },
        orderBy: { createdAt: 'desc' },
      }),
      organizationRolesService.baseRoleMap(args.applicationId),
    ]);
    return {
      organization: shape(org),
      members: members.map((m) => ({
        ...shapeMembership(m, bases.get(m.role) ?? 'MEMBER'),
        email: m.endUser.email,
      })),
      invitations: invitations.map(shapeInvitation),
    };
  },

  /**
   * Operator hard-delete of an org (moderation / cleanup). Cascades to
   * memberships + invitations via the schema's `onDelete: Cascade`.
   */
  async adminDelete(args: {
    applicationId: string;
    organizationId: string;
  }): Promise<{ deleted: boolean }> {
    const org = await this.adminLoadOrThrow(args);
    await prisma.organization.delete({ where: { id: org.id } });
    return { deleted: true };
  },

  /** Internal, load an org and assert it belongs to the Application, else 404. */
  async adminLoadOrThrow(args: {
    applicationId: string;
    organizationId: string;
  }): Promise<Organization> {
    const org = await prisma.organization.findUnique({ where: { id: args.organizationId } });
    if (!org || org.applicationId !== args.applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'ORGANIZATION_NOT_FOUND',
        message: `Organization "${args.organizationId}" not found in this application.`,
        fix: 'List organizations to confirm the id.',
      });
    }
    return org;
  },

  /**
   * Operator-create an organization (no end-user caller). Optionally seed an
   * initial OWNER from an existing end-user of the app. Unlike the end-user
   * `create`, this assigns no caller membership and applies no role checks,
   * the operator is the app's administrator.
   */
  async adminCreate(args: {
    applicationId: string;
    name: string;
    slug: string;
    metadata?: Record<string, unknown>;
    ownerEndUserId?: string;
  }): Promise<OrganizationDto> {
    const slug = args.slug.toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new RekeyError({
        statusCode: 400,
        code: 'ORGANIZATION_SLUG_INVALID',
        message: `Slug "${args.slug}" must be 1-40 chars of [a-z0-9-], start + end alphanumeric.`,
        fix: 'Use e.g. "acme-prod" or "team-42".',
      });
    }
    if (args.ownerEndUserId) {
      await this.adminAssertEndUserInApp(args.applicationId, args.ownerEndUserId);
    }
    if (args.metadata !== undefined) assertMetadataWithinLimit(args.metadata);
    try {
      const org = await prisma.$transaction(async (tx) => {
        const created = await tx.organization.create({
          data: {
            applicationId: args.applicationId,
            name: args.name,
            slug,
            ...(args.metadata !== undefined && { metadata: args.metadata as never }),
          },
        });
        if (args.ownerEndUserId) {
          await tx.organizationMembership.create({
            data: { organizationId: created.id, endUserId: args.ownerEndUserId, role: 'OWNER' },
          });
        }
        return created;
      });
      return shape(org);
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        throw new RekeyError({
          statusCode: 409,
          code: 'ORGANIZATION_SLUG_TAKEN',
          message: `An organization with slug "${slug}" already exists in this application.`,
          fix: 'Pick a different slug.',
        });
      }
      throw e;
    }
  },

  /** Operator update of org name / metadata. */
  async adminUpdate(args: {
    applicationId: string;
    organizationId: string;
    name?: string;
    metadata?: Record<string, unknown>;
  }): Promise<OrganizationDto> {
    const org = await this.adminLoadOrThrow(args);
    if (args.metadata !== undefined) assertMetadataWithinLimit(args.metadata);
    const updated = await prisma.organization.update({
      where: { id: org.id },
      data: {
        ...(args.name !== undefined && { name: args.name }),
        ...(args.metadata !== undefined && { metadata: args.metadata as never }),
      },
    });
    return shape(updated);
  },

  /**
   * Operator add-member. Validates the end-user belongs to the app and isn't
   * already a member. No role-hierarchy check (operator authority).
   */
  async adminAddMember(args: {
    applicationId: string;
    organizationId: string;
    endUserId: string;
    /** Omit to use the Application's default organization role. */
    role?: string | undefined;
    actor: OperatorMembershipActor;
  }): Promise<MembershipDto & { email: string }> {
    await this.adminLoadOrThrow(args);
    const endUser = await this.adminAssertEndUserInApp(args.applicationId, args.endUserId);
    // Operator authority skips the role HIERARCHY, not the catalog: an
    // unknown name would still produce a membership no gate can resolve.
    // Omitting the role uses the catalog default, matching the invitation path
    // so `isDefault` means the same thing on both ways into an organization.
    const roleDef =
      args.role === undefined
        ? await organizationRolesService.getDefault(args.applicationId)
        : await organizationRolesService.require(args.applicationId, args.role);
    try {
      const m = await prisma.organizationMembership.create({
        data: {
          organizationId: args.organizationId,
          endUserId: args.endUserId,
          role: roleDef.name,
        },
      });
      const membership = shapeMembership(m, roleDef.baseRole);
      auditMembershipWrite('app.organization_member_added', args.actor, membership, args.applicationId);
      return { ...membership, email: endUser.email };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        throw new RekeyError({
          statusCode: 409,
          code: 'ORGANIZATION_ALREADY_MEMBER',
          message: 'That end-user is already a member of this organization.',
          fix: 'Use change-role on the existing membership instead.',
        });
      }
      throw e;
    }
  },

  /** Operator change a member's role. */
  async adminSetMemberRole(args: {
    applicationId: string;
    organizationId: string;
    endUserId: string;
    role: string;
    actor: OperatorMembershipActor;
  }): Promise<MembershipDto> {
    await this.adminLoadOrThrow(args);
    const roleDef = await organizationRolesService.require(args.applicationId, args.role);
    const existing = await prisma.organizationMembership.findUnique({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.endUserId,
        },
      },
    });
    if (!existing) {
      throw new RekeyError({
        statusCode: 404,
        code: 'ORGANIZATION_MEMBER_NOT_FOUND',
        message: 'That end-user is not a member of this organization.',
        fix: 'Add them as a member first.',
      });
    }
    const updated = await prisma.organizationMembership.update({
      where: {
        organizationId_endUserId: {
          organizationId: args.organizationId,
          endUserId: args.endUserId,
        },
      },
      data: { role: roleDef.name },
    });
    const membership = shapeMembership(updated, roleDef.baseRole);
    auditMembershipWrite('app.organization_member_role_changed', args.actor, membership, args.applicationId);
    return membership;
  },

  /** Operator remove a member. Idempotent. */
  async adminRemoveMember(args: {
    applicationId: string;
    organizationId: string;
    endUserId: string;
  }): Promise<{ removed: boolean }> {
    await this.adminLoadOrThrow(args);
    try {
      await prisma.organizationMembership.delete({
        where: {
          organizationId_endUserId: {
            organizationId: args.organizationId,
            endUserId: args.endUserId,
          },
        },
      });
      return { removed: true };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2025') return { removed: false }; // already gone
      throw e;
    }
  },

  /** Internal, assert an end-user exists and belongs to the Application. */
  async adminAssertEndUserInApp(
    applicationId: string,
    endUserId: string,
  ): Promise<{ id: string; email: string }> {
    const eu = await prisma.endUser.findUnique({
      where: { id: endUserId },
      select: { id: true, email: true, applicationId: true },
    });
    if (!eu || eu.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: `End-user "${endUserId}" not found in this application.`,
        fix: 'List end-users to confirm the id.',
      });
    }
    return { id: eu.id, email: eu.email };
  },
};

function shapeInvitation(i: {
  id: string;
  organizationId: string;
  email: string;
  role: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): InvitationDto {
  return {
    id: i.id,
    organizationId: i.organizationId,
    email: i.email,
    role: i.role,
    expiresAt: i.expiresAt,
    acceptedAt: i.acceptedAt,
    revokedAt: i.revokedAt,
    createdAt: i.createdAt,
  };
}
