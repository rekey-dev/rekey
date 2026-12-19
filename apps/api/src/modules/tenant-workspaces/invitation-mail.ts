import type { TenantInvitation } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { buildTokenUrl } from '../../lib/app-url.js';
import { panelBaseUrl } from '../../lib/panel-url.js';
import { generateInvitationToken, hashInvitationToken } from '../../lib/tenant-invitations.js';
import { emailService } from '../email/email.service.js';
import { mayMailUnattended, OPERATOR_EMAIL_SCOPE } from '../email/auth-email-caps.js';

/** The query parameter of the emailed link that carries the mailbox proof. */
export const MAILBOX_PROOF_PARAM = 'mbx';

/**
 * What the invitation email says about what the person is joining. Plain
 * text: the renderer escapes every variable. A template saved before these
 * variables existed does not use them and keeps working as it was.
 */
function invitationWords(args: {
  kind: TenantInvitation['kind'];
  workspaceName: string;
  applicationNames: string[];
}): { invitationTitle: string; invitationSummary: string; nextStep: string } {
  if (args.kind === 'SUPPORT') {
    const apps = args.applicationNames.length > 0 ? args.applicationNames.join(', ') : 'an app';
    return {
      invitationTitle: `the ${apps} support team`,
      invitationSummary: `added you to the support team of ${apps}, in the ${args.workspaceName} workspace.`,
      nextStep:
        `Accept the invitation to set up your account. You will help ${apps} customers in the support portal, ` +
        'and you will be taken there once your account is ready. The account is for the support portal only: ' +
        'it does not open the admin panel.',
    };
  }
  return {
    invitationTitle: args.workspaceName,
    invitationSummary: `invited you to join the ${args.workspaceName} workspace.`,
    nextStep: 'Accept the invitation to create your account or sign in. The workspace is then in your Rekey panel.',
  };
}

/**
 * Email a workspace invitation link to the address it was issued for. Returns
 * whether the mail went out. The invitation exists either way and its link is
 * shown to the inviter; only the mail is skipped once this mailbox has had its
 * share.
 *
 * The emailed link to the panel's accept page also carries a mailbox proof
 * (`mbx`), a secret nobody else is shown: signing up with it confirms the new
 * account's address (`mailboxProofHash` on the invitation). A link the caller
 * shaped itself (`inviteUrl`) carries none, since that page may not pass it
 * on.
 *
 * @example
 * ```ts
 * const emailSent = await mailInvitation({ invitation, rawToken, inviterId });
 * ```
 */
export async function mailInvitation(args: {
  invitation: TenantInvitation;
  rawToken: string;
  inviterId: string;
  /** Optional URL with `{token}` substituted in the email body. */
  inviteUrl?: string;
}): Promise<boolean> {
  const { invitation, rawToken } = args;
  // Guarded by the token, so a write for a link a resend has since replaced
  // changes nothing.
  const setProof = (hash: string | null): Promise<unknown> =>
    prisma.tenantInvitation.updateMany({
      where: { id: invitation.id, tokenHash: invitation.tokenHash },
      data: { mailboxProofHash: hash },
    });
  if (!(await mayMailUnattended(OPERATOR_EMAIL_SCOPE, invitation.email))) {
    await setProof(null);
    return false;
  }
  const [inviter, tenant, grants] = await Promise.all([
    prisma.tenantUser.findUnique({ where: { id: args.inviterId }, select: { name: true, email: true } }),
    prisma.tenant.findUnique({ where: { id: invitation.tenantId }, select: { name: true } }),
    prisma.tenantInvitationGrant.findMany({
      where: { invitationId: invitation.id },
      select: { application: { select: { name: true } } },
    }),
  ]);
  const workspaceName = tenant?.name ?? 'a workspace';
  const panelUrl = buildTokenUrl(panelBaseUrl(), '/accept-invite', rawToken);
  const proof = !args.inviteUrl && panelUrl !== '' ? generateInvitationToken() : null;
  // Stored before the mail leaves, so the link works the moment it lands.
  await setProof(proof === null ? null : hashInvitationToken(proof));
  const mailed = await emailService.dispatchSystem({
    eventKey: 'workspace_invitation',
    to: invitation.email,
    tenantId: invitation.tenantId,
    variables: {
      inviteeEmail: invitation.email,
      inviterName: inviter?.name ?? inviter?.email ?? 'A teammate',
      workspaceName,
      ...invitationWords({
        kind: invitation.kind,
        workspaceName,
        applicationNames: grants.map((g) => g.application.name).sort((a, b) => a.localeCompare(b)),
      }),
      // The link opens the operator panel, never a customer app. With no
      // panel URL configured it resolves to empty and the template drops the
      // button, rather than mailing a live token to a placeholder domain.
      inviteUrl: args.inviteUrl
        ? args.inviteUrl.replace('{token}', encodeURIComponent(rawToken))
        : proof === null
          ? panelUrl
          : `${panelUrl}&${MAILBOX_PROOF_PARAM}=${encodeURIComponent(proof)}`,
      expiresAtIso: invitation.expiresAt.toISOString(),
    },
  });
  if (mailed.kind !== 'sent' && proof !== null) await setProof(null);
  return mailed.kind === 'sent';
}
