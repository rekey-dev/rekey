/**
 * An operator correcting the address on a customer's account, for a buyer who
 * mistyped it and so can receive neither a licence key nor a reset link.
 *
 * The new address is unconfirmed unless the operator vouches for it: a second
 * typo would otherwise hand a "verified" account to a stranger's mailbox.
 */

import type { Application } from '@prisma/client';
import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { sendEmail, recordSuppressedSend } from '../../lib/email-transport.js';
import { RekeyError } from '../../lib/error.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEventIn } from '../../lib/security-events.js';
import { lockEndUserCredentials } from '../../lib/session-basis.js';
import { emailDomainAllowed } from '../../lib/signup-policy.js';
import { isAddressTaken, moveAccountToAddress } from '../auth/email-change.js';
import { escapeHtml, renderSpecHtml, type EmailSpec } from '../email/defaults/blocks.js';
import { brandFromApplication } from '../email/defaults/brand.js';
import { renderSpecText } from '../email/defaults/plain-text.js';
import { sendableTo } from '../email/send-policy.js';
import { kickDeliveries } from '../webhooks/webhook.service.js';

const NOTICE_EVENT = 'email_change_requested';

/**
 * Tell the old address. Written here because the built-in
 * `email_change_requested` says nothing changes until a link is confirmed,
 * which is untrue of this change; that event's switch still turns this off.
 * It does not name the new address: a mistyped old one may be a stranger's.
 */
async function notifyOldAddress(application: Application, to: string): Promise<boolean> {
  const brand = brandFromApplication(application);
  const name = escapeHtml(brand.name);
  const spec: EmailSpec = {
    subject: `The email address on your ${brand.name} account was changed`,
    preheader: 'This address no longer signs in to the account.',
    blocks: [
      { kind: 'heading', text: 'Your email address was changed' },
      {
        kind: 'paragraph',
        html: `The ${name} support team changed the email address on the account that used this one. This address no longer signs in to it, and the account was signed out everywhere.`,
      },
      { kind: 'alert', html: `<strong>Didn't ask for this?</strong> Contact ${name} support.` },
    ],
    reason: `it was the address on a ${name} account.`,
  };
  const blocked = await sendableTo(application, to, 'auth', { eventKey: NOTICE_EVENT });
  if (blocked !== null) {
    await recordSuppressedSend({
      tenantId: application.tenantId,
      applicationId: application.id,
      to,
      subject: spec.subject,
      eventKey: NOTICE_EVENT,
      reason: blocked.text,
    });
    return false;
  }
  const outcome = await sendEmail(
    application,
    { to, subject: spec.subject, html: renderSpecHtml(spec, brand), text: renderSpecText(spec, brand) },
    { eventKey: NOTICE_EVENT },
  );
  return outcome.kind === 'sent';
}

/**
 * @example
 *   await correctCustomerEmail({
 *     applicationId, endUserId, newEmail: 'ana@example.com', reason: 'typo at checkout',
 *     confirmedWithCustomer: false, actor: { operatorUserId, tenantId, ip, userAgent },
 *   });
 */
export async function correctCustomerEmail(input: {
  applicationId: string;
  endUserId: string;
  newEmail: string;
  reason: string;
  confirmedWithCustomer: boolean;
  actor: { operatorUserId: string; tenantId: string; ip: string | null; userAgent: string | null };
}): Promise<{ email: string; emailVerified: boolean; sessionsRevoked: number; oldAddressNotified: boolean }> {
  const newEmail = input.newEmail.trim().toLowerCase();
  const application = await prisma.application.findUniqueOrThrow({ where: { id: input.applicationId } });

  const changed = await prisma
    .$transaction(async (tx) => {
      await lockEndUserCredentials(tx, input.endUserId);
      const user = await tx.endUser.findFirst({ where: { id: input.endUserId, applicationId: input.applicationId } });
      if (user === null) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${input.endUserId}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      if (user.erasedAt !== null) {
        throw new RekeyError({
          statusCode: 410,
          code: 'END_USER_ERASED',
          message: 'That end-user was erased, so there is no address to change.',
          fix: 'An erasure cannot be undone. If this person is a customer again, they create a new account.',
        });
      }
      if (user.bannedAt !== null) {
        throw new RekeyError({
          statusCode: 403,
          code: 'END_USER_BANNED',
          message: 'That end-user is banned. Changing their address would free the old one for a new account.',
          fix: 'Lift the ban first (POST /api/v1/tenant/applications/:id/end-users/:euid/unban).',
        });
      }
      if (newEmail === user.email) {
        throw new RekeyError({
          statusCode: 400,
          code: 'EMAIL_CHANGE_SAME_ADDRESS',
          message: 'That is already the address on this account.',
          fix: 'Send a different `email`.',
        });
      }
      const { signupRestrictions } = AuthConfigSchema.parse(application.authConfig);
      if (!emailDomainAllowed(signupRestrictions, newEmail)) {
        throw new RekeyError({
          statusCode: 403,
          code: 'EMAIL_CHANGE_DOMAIN_NOT_ALLOWED',
          message: 'This application does not accept accounts at that email address.',
          fix: 'Use an address its sign-up rules accept, or change the allowed and blocked domains first.',
        });
      }
      const moved = await moveAccountToAddress(tx, {
        user,
        email: newEmail,
        emailVerified: input.confirmedWithCustomer,
        via: 'operator',
      });
      await recordSecurityEventIn(tx, {
        type: 'end_user.email_changed_by_operator',
        actorType: 'operator',
        actorId: input.actor.operatorUserId,
        tenantId: input.actor.tenantId,
        applicationId: input.applicationId,
        ip: input.actor.ip,
        userAgent: input.actor.userAgent,
        metadata: {
          endUserId: user.id,
          reason: input.reason,
          emailVerified: input.confirmedWithCustomer,
          sessionsRevoked: moved.sessionsRevoked,
        },
      });
      return { ...moved, oldEmail: user.email };
    })
    .catch((err: unknown) => {
      if (!isAddressTaken(err)) throw err;
      throw new RekeyError({
        statusCode: 409,
        code: 'EMAIL_ALREADY_EXISTS',
        message: 'Another account in this application already uses that email address, so nothing changed.',
        fix: 'Find that account by its email. If both belong to the same person, delete the unused one first.',
      });
    });

  kickDeliveries(changed.deliveryIds);
  return {
    email: changed.user.email,
    emailVerified: changed.user.emailVerified,
    sessionsRevoked: changed.sessionsRevoked,
    oldAddressNotified: await notifyOldAddress(application, changed.oldEmail).catch(() => false),
  };
}
