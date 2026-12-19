import type { ApplicationGrantRole, Prisma, TenantMembershipKind, TenantRole } from '@prisma/client';
import { SUPPORT_GRANT_ROLES, invitationMakesSupportAccount, isSupportGrantRole } from '@rekey.dev/shared-types';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { recordSecurityEventIn } from '../../lib/security-events.js';
import { lockMembership } from './membership-lock.js';

/** One app a MEMBER invitation gives access to once it is accepted. */
export interface InvitationAppGrant {
  applicationId: string;
  role: ApplicationGrantRole;
}

/** The `appGrants` an invitation body may carry. */
export const InvitationAppGrantsSchema = z
  .array(
    z.object({
      applicationId: z.string().min(1),
      role: z.enum(['APP_ADMIN', 'APP_BILLING', 'APP_VIEWER', 'APP_SUPPORT', 'APP_SUPPORT_SENIOR']),
    }),
  )
  .max(100)
  .refine((gs) => new Set(gs.map((g) => g.applicationId)).size === gs.length, {
    message: 'Each application may appear once in appGrants.',
  });

/**
 * Refuse app grants an invitation cannot carry: grants on an OWNER or ADMIN
 * invitation (they already reach every app), or an app outside this workspace.
 *
 * @example
 * ```ts
 * await assertInvitationGrants('tnt_1', 'MEMBER', [{ applicationId: 'app_1', role: 'APP_VIEWER' }]);
 * ```
 */
export async function assertInvitationGrants(
  tenantId: string,
  role: TenantRole,
  grants: readonly InvitationAppGrant[],
): Promise<void> {
  if (grants.length === 0) return;
  if (role !== 'MEMBER') {
    throw new RekeyError({
      statusCode: 400,
      code: 'APP_GRANT_MEMBER_ONLY',
      message: `Product access only applies to members. An invited ${role} gets full access to every product.`,
      fix: 'Send the invitation without appGrants, or invite them as MEMBER.',
    });
  }
  const ids = grants.map((g) => g.applicationId);
  const found = await prisma.application.findMany({
    where: { id: { in: ids }, tenantId },
    select: { id: true },
  });
  const known = new Set(found.map((a) => a.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new RekeyError({
      statusCode: 404,
      code: 'APPLICATION_NOT_FOUND',
      message: `Application${missing.length === 1 ? '' : 's'} not found in this workspace: ${missing.join(', ')}.`,
      fix: 'List applications via GET /api/v1/tenant/applications and use their ids.',
    });
  }
}

/**
 * The kind of membership a new invitation creates: SUPPORT when it invites a
 * MEMBER and every app grant it carries is a support level, with at least
 * one; STANDARD otherwise. An invitation with no grants is a teammate nobody
 * has given an app yet, not a support agent.
 *
 * Asked once, when the invitation is created, and the answer is stored on the
 * row (`TenantInvitation.kind`). Whoever creates a membership from an
 * invitation reads the stored kind and never calls this: the invitation's
 * grants can change after it was sent, and who was invited does not.
 *
 * @example
 * membershipKindFor('MEMBER', [{ role: 'APP_SUPPORT' }]);                          // 'SUPPORT'
 * membershipKindFor('MEMBER', [{ role: 'APP_SUPPORT' }, { role: 'APP_VIEWER' }]);  // 'STANDARD'
 */
export function membershipKindFor(
  role: TenantRole,
  grants: ReadonlyArray<{ role: ApplicationGrantRole }>,
): TenantMembershipKind {
  // The rule itself lives in shared-types so the panel's invite dialogs say
  // the same thing before the invitation is sent.
  return invitationMakesSupportAccount(role, grants) ? 'SUPPORT' : 'STANDARD';
}

/**
 * Refuse replacement app grants that contradict the kind an invitation was
 * sent as. An invitation of kind SUPPORT invites a support agent, who holds
 * support levels only, so it cannot be given any other level afterwards. It
 * may be left with no grants at all: the agent then joins and reaches nothing
 * until someone gives them a level.
 *
 * The kind itself never changes on a resend. Inviting the same person as a
 * workspace member instead is a new invitation.
 *
 * @example
 * ```ts
 * assertGrantsFitInvitationKind('SUPPORT', [{ applicationId: 'app_1', role: 'APP_VIEWER' }]); // throws
 * ```
 */
export function assertGrantsFitInvitationKind(
  kind: TenantMembershipKind,
  grants: readonly InvitationAppGrant[],
): void {
  if (kind !== 'SUPPORT') return;
  const other = grants.filter((g) => !isSupportGrantRole(g.role));
  if (other.length === 0) return;
  throw new RekeyError({
    statusCode: 409,
    code: 'SUPPORT_MEMBERSHIP_GRANT_ROLE',
    message: `This invitation is for a support portal only account, which can hold only the Support and Senior support levels (${SUPPORT_GRANT_ROLES.join(', ')}), not ${[...new Set(other.map((g) => g.role))].join(', ')}.`,
    fix: 'Send it again with support levels only, or withdraw it and send a new invitation to invite them as a workspace member.',
  });
}

/**
 * Give a membership joining from an invitation the app grants the inviter
 * chose. Runs in the transaction that creates the membership, so the member
 * never exists without them. An app the member already has access to keeps
 * its role and is left out of the log. Like any grant, a new one ends a
 * backfilled membership's workspace-wide read, and each is in the security
 * log as set by whoever last chose the invitation's apps.
 *
 * A membership that already existed keeps its kind. If that kind is SUPPORT,
 * only the invitation's support levels are applied: a support membership
 * holds nothing else, here as in `setMemberGrant`. The membership row is
 * locked before its kind is read (see `membership-lock.ts`), so a conversion
 * to support agent at the same moment either sees these grants or is seen
 * here.
 *
 * @example
 * ```ts
 * await applyInvitationGrants(tx, invitation.id, membership.id);
 * ```
 */
export async function applyInvitationGrants(
  tx: Prisma.TransactionClient,
  invitationId: string,
  tenantMembershipId: string,
): Promise<void> {
  const chosen = await tx.tenantInvitationGrant.findMany({
    where: { invitationId },
    select: { applicationId: true, role: true, invitation: { select: { tenantId: true, invitedById: true } } },
  });
  if (chosen.length === 0) return;
  const membership = await lockMembership(tx, tenantMembershipId);
  if (!membership) return;
  const held = await tx.applicationGrant.findMany({ where: { tenantMembershipId }, select: { applicationId: true } });
  const alreadyHeld = new Set(held.map((h) => h.applicationId));
  const fresh = chosen.filter((g) => !alreadyHeld.has(g.applicationId));
  const grants = membership.kind === 'SUPPORT' ? fresh.filter((g) => isSupportGrantRole(g.role)) : fresh;
  if (grants.length === 0) return;
  await tx.applicationGrant.createMany({
    data: grants.map((g) => ({ tenantMembershipId, applicationId: g.applicationId, role: g.role })),
    skipDuplicates: true,
  });
  await tx.tenantMembership.update({ where: { id: tenantMembershipId }, data: { legacyWorkspaceRead: false } });
  for (const g of grants) {
    await recordSecurityEventIn(tx, {
      type: 'member.app_grant_set',
      actorType: 'operator',
      actorId: g.invitation.invitedById,
      tenantId: g.invitation.tenantId,
      applicationId: g.applicationId,
      metadata: { membershipId: tenantMembershipId, role: g.role, invitationId },
    });
  }
}
