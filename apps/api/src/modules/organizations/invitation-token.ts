/**
 * The two forms of a team invitation token.
 *
 * The person who creates an invitation gets its token back, so holding the
 * token does not prove the invited mailbox. The emailed link therefore carries
 * `<token>.<proof>`, where the proof is a MAC only this server can make and
 * the inviter is never shown. Only that form verifies the address; without the
 * distinction a team owner could create a verified account for anybody.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';

function secretPart(presented: string): string {
  return presented.split('.', 1)[0]!;
}

/** What is stored: a hash of the token alone, so both forms find the same invitation. */
export function hashInviteToken(presented: string): string {
  return createHash('sha256').update(secretPart(presented)).digest('hex');
}

function mailboxProof(secret: string): string {
  return createHmac('sha256', env.JWT_SECRET).update(`organization-invitation-mailbox:${secret}`).digest('base64url');
}

/**
 * The form that goes into the email and nowhere else.
 *
 * @example
 *   const link = inviteUrl.replace('{token}', encodeURIComponent(emailedInviteToken(rawToken)));
 */
export function emailedInviteToken(rawToken: string): string {
  return `${rawToken}.${mailboxProof(rawToken)}`;
}

/** Whether this is the emailed form, so its holder reads the invited mailbox. */
export function provesInvitedMailbox(presented: string): boolean {
  const secret = secretPart(presented);
  const given = Buffer.from(presented.slice(secret.length + 1));
  const expected = Buffer.from(mailboxProof(secret));
  return given.length === expected.length && timingSafeEqual(given, expected);
}
