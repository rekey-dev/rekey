/**
 * Signing in with a six-digit code from an email: the magic link for a
 * desktop app, or for someone who reads their mail on another device. It
 * follows the magic link in everything but what is mailed: the same
 * `magic_link` method switch, sign-up policy, per-recipient cap, account
 * claiming and MFA step.
 *
 * The code is held by `emailed-code.ts` under the Application and address, not
 * under an account, so an address with no account is counted and answered like
 * any other. It is never returned to a caller, not even one with a secret key.
 */

import { createHash } from 'node:crypto';
import type { Application } from '@prisma/client';
import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { recordAuthEmailDeliveryFailure } from '../../lib/email-transport.js';
import { signupAllowed, type AuthKind } from '../../lib/signup-policy.js';
import { applicationEmailScope, authEmailCappedError, reserveAuthEmail } from '../email/auth-email-caps.js';
import { emailService } from '../email/email.service.js';
import {
  assertDeviceBindingSatisfiable,
  ensureMagicLinkMethodEnabled,
  issueSessionOrMfaChallenge,
  refuseQuietRequestOverCap,
  sendOrGiveBack,
  type DeviceContext,
  type SignInOutcome,
} from './auth.service.js';
import { CODE_TTL_SECONDS, discardEmailedCode, issueEmailedCode, spendEmailedCode } from './emailed-code.js';
import { accountForProvenMailbox } from './mailbox-sign-in.js';

export interface SignInCodeRequested {
  emailSent: boolean;
  expiresInSeconds: number;
}

const REQUESTED: SignInCodeRequested = { emailSent: true, expiresInSeconds: CODE_TTL_SECONDS };

function subjectOf(applicationId: string, email: string): string {
  return `${applicationId}:${createHash('sha256').update(email).digest('hex')}`;
}

/** One refusal for wrong, expired, used, replaced and never sent, so it says nothing about the address. */
function signInCodeInvalid(): RekeyError {
  return new RekeyError({
    statusCode: 401,
    code: 'SIGN_IN_CODE_INVALID',
    message: 'That sign-in code is wrong or no longer works.',
    fix: 'Enter the code from the most recent email, or ask for a new one with POST /api/v1/auth/email-code/start. A code works once, for 10 minutes, and five wrong tries end it.',
  });
}

/**
 * Email a sign-in code. A browser caller always gets the same body, without
 * waiting for the mail; a secret-key caller is told whether one went out.
 *
 * @example
 *   await startEmailCodeSignIn({ application, email: 'sam@example.com', authKind: 'publishable' });
 */
export async function startEmailCodeSignIn(input: {
  application: Application;
  email: string;
  authKind?: AuthKind;
}): Promise<SignInCodeRequested> {
  ensureMagicLinkMethodEnabled(input.application);
  const config = AuthConfigSchema.parse(input.application.authConfig);
  const email = input.email.toLowerCase();
  const publishable = input.authKind === 'publishable';
  // Before the lookup, so a known and an unknown address spend the
  // recipient's allowance alike.
  const reserved = await reserveAuthEmail(applicationEmailScope(input.application), email);
  if (!reserved.allowed) {
    if (publishable) return REQUESTED;
    throw authEmailCappedError(reserved.retryAfterSeconds);
  }
  const endUser = await prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: input.application.id, email } },
    select: { bannedAt: true },
  });
  const refused = endUser ? endUser.bannedAt !== null : !signupAllowed(config, input.authKind, email);
  // A mail the transport failed to send gives the allowance back, so retries
  // during a mail outage do not lock the address out. A server with no
  // transport keeps counting, as the sign-in link and verification routes do.
  const send = async (): Promise<boolean> => {
    const outcome = await mailSignInCode(input.application, email);
    if (outcome === 'failed') await reserved.unsent();
    return outcome === 'sent';
  };
  if (publishable) {
    sendOrGiveBack(reserved, refused ? null : send);
    return REQUESTED;
  }
  if (refused) {
    await refuseQuietRequestOverCap(reserved);
    return { ...REQUESTED, emailSent: false };
  }
  return { ...REQUESTED, emailSent: await send() };
}

async function mailSignInCode(application: Application, email: string): Promise<'sent' | 'failed' | 'unsent'> {
  const subject = subjectOf(application.id, email);
  const code = await issueEmailedCode(subject, 'sign_in');
  const outcome = await emailService.dispatch({
    application,
    eventKey: 'signin_code',
    to: email,
    variables: {
      userEmail: email,
      code,
      expiresAtIso: new Date(Date.now() + CODE_TTL_SECONDS * 1000).toISOString(),
    },
  });
  if (outcome.kind === 'sent') return 'sent';
  await discardEmailedCode(subject, 'sign_in');
  if (outcome.kind === 'error' && !outcome.suppressed) {
    void recordAuthEmailDeliveryFailure({
      applicationId: application.id,
      tenantId: application.tenantId,
      eventKey: 'signin_code',
      reason: outcome.message,
    });
  }
  return outcome.kind === 'error' && !outcome.suppressed ? 'failed' : 'unsent';
}

/**
 * Spend a sign-in code: a session, or the MFA challenge for an enrolled
 * account. An address with no account gets one when the sign-up policy allows.
 *
 * @example
 *   const outcome = await verifyEmailCodeSignIn({ application, email, code: '048213' });
 *   if (outcome.mfaRequired) askForSecondFactor(outcome.mfaChallengeToken);
 */
export async function verifyEmailCodeSignIn(input: {
  application: Application;
  email: string;
  code: string;
  device?: DeviceContext;
  authKind?: AuthKind;
}): Promise<SignInOutcome> {
  ensureMagicLinkMethodEnabled(input.application);
  // Judged from the request alone, and first: the code is spent before the
  // account is known, so a client that forgot `device` would lose it.
  assertDeviceBindingSatisfiable(input.application, input.device);
  const email = input.email.toLowerCase();
  if (!(await spendEmailedCode(subjectOf(input.application.id, email), 'sign_in', input.code.replace(/\s/g, '')))) {
    throw signInCodeInvalid();
  }
  const holder = await prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: input.application.id, email } },
    select: { id: true },
  });
  const { endUser, createdHere, mailboxProven } = await accountForProvenMailbox({
    application: input.application,
    email,
    endUserId: holder?.id ?? null,
    device: input.device,
    authKind: input.authKind,
    spendProof: async () => undefined,
    staleProof: signInCodeInvalid,
  });
  return issueSessionOrMfaChallenge(
    input.application,
    endUser,
    { via: 'magic_link', isNewUser: createdHere, ...(mailboxProven && { mailboxProven }) },
    input.device,
  );
}
