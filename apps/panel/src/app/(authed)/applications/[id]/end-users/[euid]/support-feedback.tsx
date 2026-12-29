/**
 * What a support action reports back, and where.
 *
 * These maps and the banner that renders them used to live inside the Overview
 * page, which meant three of the six actions were silent: `unlockAccount`,
 * `revokeAllSessions` and `revokeSession` all redirect to the **Security** tab,
 * and nothing there read `support` or `supportError`. An operator clicking
 * "Unlock account" on an account that was never locked saw the page re-render
 * unchanged, so they either concluded the button was broken or told the
 * customer to try again, which is exactly the outcome the "not locked" wording
 * exists to prevent. The error path was worse: a 410, a 403 and a 429 all
 * produced no banner at all, making a refused action indistinguishable from a
 * successful one.
 *
 * So the vocabulary lives here, in one module both tabs import.
 */

import * as React from 'react';
import { errorMessage } from '@/lib/error-message';
import Link from '@/components/Link';
import { Banner } from '@/components/Banner';
import { plural } from '@/lib/format';

/** What each completed support action reports back. */
export const SUPPORT_DONE: Record<string, { tone: 'success' | 'info'; text: string }> = {
  unlocked: { tone: 'success', text: 'Sign-in lockout cleared. They can try again now.' },
  'not-locked': {
    tone: 'info',
    // Not "unlocked". The operator asked whether the lockout was the problem,
    // and the honest answer is that it was not, so they keep looking.
    text: 'Nothing to clear: this account was not locked and had no recent failures. Whatever is stopping them signing in, it is not the lockout.',
  },
  'verification-sent': { tone: 'success', text: 'Verification email sent.' },
  'verification-not-sent': {
    tone: 'info',
    text: 'A new verification link was made, but the email could not be sent, because this product has no working way to send email. Check Emails, Delivery.',
  },
  'reset-sent': { tone: 'success', text: 'Password-reset email sent, and the reason recorded.' },
  'reset-not-sent': {
    tone: 'info',
    text: 'A new reset link was made, but the email could not be sent, because this product has no working way to send email. Check Emails, Delivery.',
  },
  'session-revoked': { tone: 'success', text: 'Session revoked.' },
  'two-factor-removed': {
    tone: 'success',
    text: 'Two-step sign-in removed, and the reason recorded. They can sign in without a code now.',
  },
  'two-factor-not-on': { tone: 'info', text: 'Nothing to remove: this account has no authenticator app.' },
};

export const SUPPORT_ERR: Record<string, string> = {
  REASON_REQUIRED: 'Say why you are sending a reset. It goes in the audit trail.',
  TWO_FACTOR_REASON_REQUIRED: 'Say why you are removing two-step sign-in. It goes in the audit trail.',
  NEW_EMAIL_REQUIRED: 'Enter the new email address.',
  EMAIL_REASON_REQUIRED: 'Say why you are changing the email address. It goes in the audit trail.',
  VALIDATION_ERROR: 'Nothing was changed: that is not a complete email address, or the reason is too long.',
  EMAIL_ALREADY_EXISTS:
    'Nothing was changed: another customer of this product already has that email address. Find them on the Customers page.',
  EMAIL_CHANGE_SAME_ADDRESS: 'Nothing was changed: that is already the address on this account.',
  EMAIL_CHANGE_DOMAIN_NOT_ALLOWED:
    'Nothing was changed: the sign-up rules of this product do not accept that address. See Settings, Sign-in methods.',
  EMAIL_NOT_VERIFIED: 'Confirm your own email address first, then try again.',
  EMAIL_ALREADY_VERIFIED: 'That address is already verified; there is nothing to send.',
  END_USER_HAS_NO_PASSWORD:
    'This account has no password. They sign in with another account such as Google, a passkey or a magic link. A reset would leave them on a form they cannot complete.',
  // Reachable whenever the `password` method is turned off on an Application
  // whose end-users still carry a hash: `ensurePasswordMethodEnabled` refuses
  // before the send. Without this line the operator got the raw code.
  AUTH_METHOD_DISABLED:
    'Password sign-in is turned off for this product, so a reset link would lead nowhere. Turn it back on under Settings, Sign-in methods, or help them in with a magic link.',
  END_USER_ERASED: 'This customer was erased. Support actions no longer apply.',
  END_USER_BANNED: 'This customer is banned, so a sign-in link would not work. Lift the ban on the Access tab first.',
  RATE_LIMITED: 'Too many sends in a short window. Wait a moment and try again.',
  APP_ACCESS_DENIED: 'This change needs Full access to this product. Ask a workspace owner or admin.',
  TENANT_ROLE_INSUFFICIENT: 'Your role cannot perform support actions on this product.',
};

/**
 * The banner for whatever the last support action did. Renders nothing when
 * there is nothing to report, so both tabs can mount it unconditionally.
 */
export function SupportFeedback({
  done,
  error,
  seatsInUse,
}: {
  done?: string | undefined;
  error?: string | undefined;
  /** Computers using one of the customer's licences, which resetting sign-in devices leaves alone. */
  seatsInUse?: { count: number; href: string } | null | undefined;
}): React.JSX.Element | null {
  const result = done ? SUPPORT_DONE[done] : undefined;
  const signedOut = done?.startsWith('signed-out:') ? Number(done.split(':')[1]) : null;
  const impEnded = done?.startsWith('impersonations-ended:') ? Number(done.split(':')[1]) : null;
  const devicesReset = done?.startsWith('devices-reset:') ? done.split(':').slice(1).map((n) => Number(n) || 0) : null;

  const emailChanged = done?.startsWith('email-changed:') ? done.split(':').slice(1).map((n) => n === '1') : null;

  if (
    !result &&
    signedOut === null &&
    impEnded === null &&
    devicesReset === null &&
    emailChanged === null &&
    error === undefined
  ) {
    return null;
  }

  return (
    <>
      {result && <Banner tone={result.tone}>{result.text}</Banner>}
      {signedOut !== null && !Number.isNaN(signedOut) && (
        <Banner tone="success">
          {signedOut === 0
            ? 'No sessions were open, so nothing to sign out.'
            : `Signed out of ${signedOut} session${
                signedOut === 1 ? '' : 's'
              }. An access token already issued keeps working until it expires (15 minutes by default).`}
        </Banner>
      )}
      {impEnded !== null && !Number.isNaN(impEnded) && (
        <Banner tone={impEnded === 0 ? 'info' : 'success'}>
          {impEnded === 0
            ? 'Nobody was signed in as this customer, so there was nothing to end.'
            : `Ended ${impEnded} live sign-in${impEnded === 1 ? '' : 's'} as this customer. Their tokens no longer work.`}
        </Banner>
      )}
      {emailChanged !== null && (
        <Banner tone="success">
          Email address changed, the reason recorded, and the customer signed out everywhere.{' '}
          {emailChanged[0]
            ? 'The new address counts as verified.'
            : 'The new address is unverified: use Resend verification to have them confirm it.'}{' '}
          {emailChanged[1]
            ? 'A notice went to the old address.'
            : 'No notice went to the old address, because the email could not be sent or is switched off.'}
        </Banner>
      )}
      {devicesReset !== null && (
        <DevicesResetBanner
          released={devicesReset[0] ?? 0}
          revoked={devicesReset[1] ?? 0}
          blocked={devicesReset[2] ?? 0}
          seatsInUse={seatsInUse}
        />
      )}
      {error !== undefined && <Banner tone="error">{errorMessage(SUPPORT_ERR, error)}</Banner>}
    </>
  );
}

function DevicesResetBanner({
  released,
  revoked,
  blocked,
  seatsInUse,
}: {
  released: number;
  revoked: number;
  blocked: number;
  seatsInUse: { count: number; href: string } | null | undefined;
}): React.JSX.Element {
  return (
    <Banner tone={released === 0 ? 'info' : 'success'}>
      {released === 0
        ? 'No sign-in device was active, so there was nothing to release.'
        : `Released ${plural(released, 'sign-in device')}, ending ${plural(revoked, 'session')}. Their next sign-in from any device is admitted.`}
      {blocked > 0 && ` ${plural(blocked, 'blocked device')} stayed blocked.`}
      {seatsInUse && seatsInUse.count > 0 && (
        <>
          {' '}
          Licence seats are not part of this: {plural(seatsInUse.count, 'computer')} still{' '}
          {seatsInUse.count === 1 ? 'uses' : 'use'} a licence.{' '}
          <Link href={seatsInUse.href} className="font-medium underline underline-offset-2">
            Free a seat on the Devices tab
          </Link>
          .
        </>
      )}
    </Banner>
  );
}
