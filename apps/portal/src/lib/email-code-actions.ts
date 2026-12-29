'use server';

import { redirect } from 'next/navigation';
import type { RekeyBrowserClient } from '@rekey.dev/react';
import { isServiceFailure, isThrottle, retryQuery, signInLinkRequestFailureShown } from './auth-error-copy';
import { completeSignIn } from './complete-sign-in';
import { SIGN_IN_CODE_MAX_AGE, getSignInEmail, rememberSignInEmail, rememberSignInReturn } from './session';
import { publishableKeyPost } from './social-sign-in';

/** Email a sign-in code and go to the page that takes it, which reads the address from a cookie, not the URL. */
export async function requestSignInCodeAction(slug: string, formData: FormData): Promise<void> {
  const email = String(formData.get('email') ?? '').trim();
  const again = formData.get('again') === '1';
  // A repeat request leaves the remembered page alone.
  if (!again) await rememberSignInReturn(slug, formData.get('return'));
  if (!email) redirect(`/${slug}/login?link_error=missing`);
  const result = await publishableKeyPost(slug, '/api/v1/auth/email-code/start', { email });
  // Any other refusal reads as a send, so the page never says whether the
  // address has an account.
  if (!result.ok && signInLinkRequestFailureShown(result.code)) {
    redirect(`/${slug}/login?link_error=${encodeURIComponent(result.code)}${retryQuery(result.retryAfterSeconds)}`);
  }
  await rememberSignInEmail(slug, email, SIGN_IN_CODE_MAX_AGE);
  redirect(`/${slug}/login?step=code${again ? '&code=sent' : ''}`);
}

export async function signInWithCodeAction(slug: string, formData: FormData): Promise<void> {
  const code = String(formData.get('code') ?? '').trim();
  const email = await getSignInEmail();
  if (!email || !code) redirect(`/${slug}/login?step=code`);
  const result = await publishableKeyPost<Awaited<ReturnType<RekeyBrowserClient['signIn']>>>(
    slug,
    '/api/v1/auth/email-code/verify',
    { email, code },
  );
  if (result.ok) return completeSignIn(slug, result.data);
  // The code may still work after these; after anything else it is spent.
  const retry = result.code === 'SIGN_IN_CODE_INVALID' || isThrottle(result.code) || isServiceFailure(result.code);
  redirect(
    `/${slug}/login?${retry ? 'step=code&' : ''}error=${encodeURIComponent(result.code)}${retryQuery(result.retryAfterSeconds)}`,
  );
}
