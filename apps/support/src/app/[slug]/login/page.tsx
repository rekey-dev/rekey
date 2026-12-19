import type { ReactElement } from 'react';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { SupportApiError, isApiBusy, publicPost, setSessionCookies, type SessionTokens } from '@/lib/api';
import { clearMfaChallenge, mfaVerifyPath, writeMfaChallenge } from '@/lib/mfa-challenge';
import { getPortalLook } from '@/lib/portal';
import { isSlug, nextWithin } from '@/lib/session-refresh';
import { Banner } from '@/components/Banner';
import { BrandCard, Field, INPUT } from '@/components/BrandCard';
import { PRIMARY_BUTTON, QUIET_BUTTON } from '@/components/button-styles';
import { SubmitButton } from '@/components/SubmitButton';
import { panelBase, panelForgotPasswordUrl } from '@/lib/panel-url';

export const metadata: Metadata = { title: 'Sign in' };

type SignInResponse =
  | (SessionTokens & { mfaRequired: false })
  | { mfaRequired: true; mfaChallengeToken: string };

/**
 * What the page says for each sign-in failure, by the code in `?error=`. A
 * code not listed here shows nothing. The password form and the panel
 * sign-in (`session/handoff`) both land here.
 */
const ERRORS: Readonly<Record<string, string>> = {
  missing: 'Enter your email and password.',
  INVALID_CREDENTIALS:
    'That email and password do not match an account. If you joined with Google, GitHub, a passkey or an email link, you may have no password: use "Sign in another way".',
  RATE_LIMITED: 'Too many attempts. Wait a minute and try again.',
  TOO_MANY_FAILED_ATTEMPTS:
    'Too many failed sign-ins on this account, so it is locked for a while. Try again later, or reset your password.',
  NO_TENANT_MEMBERSHIPS:
    'This account is not on any support team. If you were invited, accept the invitation from your email first. Otherwise ask a workspace owner or admin to invite this address.',
  DEPENDENCY_UNAVAILABLE: 'Sign-in is unavailable for a moment. Wait a minute and try again.',
  busy: 'Sign-in is unavailable for a moment. Wait a minute and try again.',
  SUPPORT_HANDOFF_INVALID: 'That sign-in from the Rekey panel expired or was already used. Choose "Sign in another way" again.',
  handoff_state:
    'That sign-in was started in another browser or too long ago. Choose "Sign in another way" again, in this browser.',
  handoff_unavailable:
    'Signing in through the Rekey panel is not set up for this portal. Sign in with your password, or ask a workspace owner or admin.',
  SUPPORT_PORTAL_NO_LEVEL: 'Your account has no support access to this product. Ask a workspace owner or admin to give you a support level.',
  SUPPORT_PORTAL_DISABLED: 'This support portal is switched off. Ask a workspace owner or admin.',
  SUPPORT_PORTAL_NOT_FOUND:
    'The account you are signed in to in the Rekey panel is not on this support team. Sign out of the panel and sign in there with the account that was invited.',
  workspace_switch:
    'This portal could not be opened with the account you are signed in with. Sign in again with the account that is on this support team.',
  failed: 'Sign-in did not complete. Try again, and if it keeps failing, tell a workspace owner or admin.',
};

async function signIn(slug: string, formData: FormData): Promise<void> {
  'use server';
  if (!isSlug(slug)) notFound();
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  const next = nextWithin(slug, formData.get('next'));
  // The typed email is kept (never the password) so a failed attempt does not
  // have to be retyped.
  const keep = `&email=${encodeURIComponent(email)}${next ? `&next=${encodeURIComponent(next)}` : ''}`;
  const jar = await cookies();
  clearMfaChallenge(jar, slug);
  if (!email || !password) redirect(`/${slug}/login?error=missing${keep}`);

  let result: SignInResponse;
  try {
    result = await publicPost<SignInResponse>('/api/v1/tenant/auth/sign-in', { email, password });
  } catch (err) {
    // The API not answering yet is worth its own words: waiting works.
    if (isApiBusy(err) && !(err.code in ERRORS)) redirect(`/${slug}/login?error=busy${keep}`);
    if (err instanceof SupportApiError) {
      redirect(`/${slug}/login?error=${err.code in ERRORS ? err.code : 'failed'}${keep}`);
    }
    throw err;
  }

  if (result.mfaRequired) {
    await writeMfaChallenge(jar, slug, result.mfaChallengeToken);
    redirect(mfaVerifyPath(slug, { next }));
  }
  await setSessionCookies(result);
  redirect(next ?? `/${slug}`);
}

export default async function LoginPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { slug } = await params;
  const look = await getPortalLook(slug);
  const query = await searchParams;
  const error = typeof query.error === 'string' ? ERRORS[query.error] : undefined;
  const reason = typeof query.reason === 'string' ? query.reason : undefined;
  const email = typeof query.email === 'string' ? query.email : undefined;
  const next = nextWithin(slug, query.next) ?? undefined;
  const forgotUrl = panelForgotPasswordUrl();
  // Offered only when the portal knows the panel's address to send the browser to.
  const panelSignIn = panelBase() ? `/${slug}/session/start${next ? `?next=${encodeURIComponent(next)}` : ''}` : null;

  return (
    <BrandCard look={look} title="Sign in">
      {reason === 'expired' && <Banner tone="warn">Your session expired. Sign in again.</Banner>}
      {reason === 'session_interrupted' && (
        <Banner tone="warn">
          Your session was interrupted while it renewed, so it was signed out to keep your account safe. Sign in
          again.
        </Banner>
      )}
      {error && <Banner tone="error">{error}</Banner>}

      <form action={signIn.bind(null, slug)} className="space-y-4">
        {next && <input type="hidden" name="next" value={next} />}
        <Field label="Email">
          <input type="email" name="email" required autoComplete="email" defaultValue={email} className={INPUT} />
        </Field>
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between gap-3">
            <label htmlFor="password" className="text-xs font-medium">
              Password
            </label>
            {forgotUrl && (
              <a href={forgotUrl} className="text-xs font-medium text-[var(--color-link)] hover:underline">
                Forgot password?
              </a>
            )}
          </div>
          <input id="password" type="password" name="password" required autoComplete="current-password" className={INPUT} />
        </div>
        <SubmitButton pendingLabel="Signing in…" className={`${PRIMARY_BUTTON} w-full`}>
          Sign in
        </SubmitButton>
      </form>

      {panelSignIn && (
        <div className="space-y-2">
          <div className="flex items-center gap-3 text-xs text-[var(--color-muted-fg)]" aria-hidden>
            <span className="h-px flex-1 bg-[var(--color-border)]" />
            or
            <span className="h-px flex-1 bg-[var(--color-border)]" />
          </div>
          <a href={panelSignIn} className={`${QUIET_BUTTON} w-full`}>
            Sign in another way
          </a>
          <p className="text-center text-xs text-[var(--color-muted-fg)]">Passkey, Google, GitHub or a sign-in link, through the Rekey panel.</p>
        </div>
      )}

      <p className="border-t border-[var(--color-border)] pt-4 text-xs text-[var(--color-muted-fg)]">
        For the {look.applicationName} support team. Use the account you were invited with.
      </p>
    </BrandCard>
  );
}
