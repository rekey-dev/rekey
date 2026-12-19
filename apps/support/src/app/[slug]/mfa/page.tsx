import type { ReactElement } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { SupportApiError, publicPost, setSessionCookies, type SessionTokens } from '@/lib/api';
import { MFA_CHALLENGE_COOKIE, clearMfaChallenge, mfaVerifyPath } from '@/lib/mfa-challenge';
import { getPortalLook } from '@/lib/portal';
import { isSlug, nextWithin } from '@/lib/session-refresh';
import { Banner } from '@/components/Banner';
import { BrandCard, Field, INPUT } from '@/components/BrandCard';
import { PRIMARY_BUTTON } from '@/components/button-styles';
import { SubmitButton } from '@/components/SubmitButton';
import { Icon } from '@/components/ui';

export const metadata: Metadata = { title: 'Two-factor sign-in' };

/**
 * The second step of sign-in, reached only after the first factor asked for
 * it. The challenge token is in an httpOnly cookie scoped to this page, never
 * in the URL; it is single-use and lives five minutes.
 */

/** API codes after which the stored challenge can never succeed. */
const SPENT: ReadonlySet<string> = new Set(['MFA_CHALLENGE_INVALID', 'MFA_CHALLENGE_USED']);

const ERRORS: Readonly<Record<string, string>> = {
  missing: 'Enter the code from your authenticator app.',
  MFA_CODE_INVALID: 'That code did not verify. Try the current 6-digit code or a backup code.',
  MFA_CODE_REUSED: 'That code was already used. Wait for your authenticator to show the next one.',
  MFA_CHALLENGE_INVALID: 'This sign-in expired. Sign in again to get a new code prompt.',
  MFA_CHALLENGE_USED: 'This sign-in was already completed. Sign in again to start over.',
  RATE_LIMITED: 'Too many attempts. Wait a minute and try again.',
  failed: 'That code could not be checked. Try again.',
};

async function verify(slug: string, formData: FormData): Promise<void> {
  'use server';
  if (!isSlug(slug)) notFound();
  const jar = await cookies();
  const challenge = jar.get(MFA_CHALLENGE_COOKIE)?.value ?? '';
  const code = String(formData.get('code') ?? '').trim();
  const next = nextWithin(slug, formData.get('next'));
  if (!challenge) redirect(mfaVerifyPath(slug, { next, error: 'MFA_CHALLENGE_INVALID' }));
  if (!code) redirect(mfaVerifyPath(slug, { next, error: 'missing' }));

  let result: SessionTokens;
  try {
    result = await publicPost<SessionTokens>('/api/v1/tenant/auth/mfa-verify', {
      mfaChallengeToken: challenge,
      code,
    });
  } catch (err) {
    if (err instanceof SupportApiError) {
      // A wrong code keeps the challenge for another try; a spent one is dropped.
      if (SPENT.has(err.code)) clearMfaChallenge(jar, slug);
      redirect(mfaVerifyPath(slug, { next, error: err.code in ERRORS ? err.code : 'failed' }));
    }
    throw err;
  }

  clearMfaChallenge(jar, slug);
  await setSessionCookies(result);
  redirect(next ?? `/${slug}`);
}

export default async function MfaPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { slug } = await params;
  const look = await getPortalLook(slug);
  const query = await searchParams;
  const hasChallenge = Boolean((await cookies()).get(MFA_CHALLENGE_COOKIE)?.value);
  const error = typeof query.error === 'string' ? ERRORS[query.error] : undefined;
  const next = nextWithin(slug, query.next) ?? undefined;
  const signInAgain = `/${slug}/login${next ? `?next=${encodeURIComponent(next)}` : ''}`;

  if (!hasChallenge) {
    return (
      <BrandCard look={look} title="Two-factor sign-in">
        <Banner tone="error">{error ?? 'This sign-in expired or was already finished. Sign in again.'}</Banner>
        <Link href={signInAgain} className={PRIMARY_BUTTON}>
          Sign in again
        </Link>
      </BrandCard>
    );
  }

  return (
    <BrandCard look={look} title="Two-factor sign-in">
      <p className="text-sm text-[var(--color-muted-fg)]">
        The 6-digit code from your authenticator app, or a backup code.
      </p>
      {error && <Banner tone="error">{error}</Banner>}
      <form action={verify.bind(null, slug)} className="space-y-4">
        {next && <input type="hidden" name="next" value={next} />}
        <Field label="Code">
          <input
            type="text"
            name="code"
            required
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            className={`${INPUT} font-mono tracking-widest`}
          />
        </Field>
        <SubmitButton pendingLabel="Verifying…" className={`${PRIMARY_BUTTON} w-full`}>
          Verify
        </SubmitButton>
      </form>
      <Link
        href={signInAgain}
        className="inline-flex items-center gap-1.5 text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
      >
        <Icon name="arrow-left" size={14} />
        Back to sign-in
      </Link>
    </BrandCard>
  );
}
