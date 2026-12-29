/** The password sign-in of the API-rendered consent pages (mcp.routes.ts and device.routes.ts). */

import type { FastifyRequest } from 'fastify';
import type { Application } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { authService } from '../auth/auth.service.js';

export type ConsentSignIn =
  | {
      endUserId: string;
      /**
       * `EndUser.sessionsInvalidBefore` as it stood before the password was
       * checked. If every session on the account is ended after that (the
       * owner's sign-in link claims an account someone else registered), the
       * stamp moves and nothing may be issued on this sign-in.
       */
      sessionsInvalidBefore: Date | null;
    }
  | { error: string; mfa: boolean };

export async function signInForConsent(
  req: FastifyRequest,
  application: Application,
  form: { email: string; password: string; mfaCode: string },
): Promise<ConsentSignIn> {
  const { email, password, mfaCode } = form;
  const before = await prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: application.id, email: email.toLowerCase() } },
    select: { sessionsInvalidBefore: true },
  });
  const signedIn = (endUserId: string): ConsentSignIn => ({
    endUserId,
    sessionsInvalidBefore: before?.sessionsInvalidBefore ?? null,
  });
  try {
    const ua = req.headers['user-agent'];
    const outcome = await authService.signIn({
      application,
      email,
      password,
      device: { ip: req.ip, userAgent: typeof ua === 'string' ? ua : null },
    });
    if (outcome.mfaRequired) {
      if (!mfaCode) return { error: 'Enter your authenticator code to continue.', mfa: true };
      const verified = await authService.verifyMfaChallenge({
        application,
        mfaChallengeToken: outcome.mfaChallengeToken,
        code: mfaCode,
      });
      return signedIn(verified.endUser.id);
    }
    if (outcome.mfaEnrollmentRequired) {
      // App policy mandates MFA but this user hasn't enrolled yet. The
      // web/SDK sign-in flags this so the customer app can force enrollment;
      // these pages must NOT lead to an access token without a second factor,
      // so refuse until the user enrolls. Without this, a `required`-policy
      // app hands AI tools tokens for users who have bypassed MFA entirely.
      return {
        error: `Two-factor authentication is required for ${application.name}. Set it up in your account, then connect again.`,
        mfa: false,
      };
    }
    return signedIn(outcome.endUser.id);
  } catch (err) {
    return { error: err instanceof RekeyError ? err.message : 'Sign-in failed.', mfa: Boolean(mfaCode) };
  }
}
