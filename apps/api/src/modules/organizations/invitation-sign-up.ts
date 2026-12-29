import type { Application } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { organizationRolesService } from '../organization-roles/organization-roles.service.js';
import { hashInviteToken, provesInvitedMailbox } from './invitation-token.js';

export interface SignUpInvitation {
  rawToken: string;
  /** The token is the one that was emailed, so whoever holds it reads the invited mailbox. */
  mailboxProven: boolean;
  usableRoles: ReadonlySet<string>;
}

/**
 * The invitation a sign-up may use, or null when the token is unknown,
 * expired, revoked, used, for another Application or address, or at a role
 * that is switched off. The caller then judges the sign-up as if no token had
 * been sent, so a refusal never says which of those it was.
 *
 * @example
 *   const invitation = await invitationForSignUp({ application, email, rawToken: body.invitationToken });
 */
export async function invitationForSignUp(args: {
  application: Pick<Application, 'id'>;
  email: string;
  rawToken: string;
}): Promise<SignUpInvitation | null> {
  const [invitation, usableRoles] = await Promise.all([
    prisma.organizationInvitation.findUnique({
      where: { tokenHash: hashInviteToken(args.rawToken) },
      include: { organization: { select: { applicationId: true } } },
    }),
    organizationRolesService.usableNames(args.application.id),
  ]);
  const usable =
    invitation !== null &&
    invitation.acceptedAt === null &&
    invitation.revokedAt === null &&
    invitation.expiresAt > new Date() &&
    invitation.organization.applicationId === args.application.id &&
    invitation.email.toLowerCase() === args.email.toLowerCase() &&
    usableRoles.has(invitation.role);
  if (!usable) return null;
  return { rawToken: args.rawToken, mailboxProven: provesInvitedMailbox(args.rawToken), usableRoles };
}
