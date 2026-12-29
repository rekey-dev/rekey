'use server';

import { redirect } from 'next/navigation';
import { RekeyError } from '@rekey.dev/react';
import { clearSignInReturn, portalClientFor, rememberSignInEmail, rememberSignInReturn } from './session';
import { portalPublicBase } from './public-base';
import { retryQuery } from './auth-error-copy';
import { isSignUpSent } from './sign-up-copy';
import { completeSignIn } from './complete-sign-in';
import { clearInvitationLink, getInvitationLink } from './invitation-link';
import { organizationPath, previewInvitation } from './organizations';
import { ORGANIZATION_DONE } from './organization-copy';
import { SIGN_UP_HONEYPOT } from '@/components/sign-up-honeypot';

/**
 * Whether sign-up spent the invitation, read from the invitation itself since
 * the API ignores one that is not for the address signed up. A spent one is
 * forgotten along with the page that would have offered it.
 */
async function joinedByInvitation(slug: string, token: string): Promise<boolean> {
  if ((await previewInvitation(slug, token)) !== 'unavailable') return false;
  await clearInvitationLink(slug);
  await clearSignInReturn(slug);
  return true;
}

/**
 * Create an account with an email address and a password. Every refusal comes
 * back to the form with the address kept in a short cookie, never the password.
 */
export async function signUpAction(slug: string, formData: FormData): Promise<void> {
  const page = `/${slug}/sign-up`;
  await rememberSignInReturn(slug, formData.get('return'));
  // A bot gets the same answer a person who must confirm their address gets, and the API never hears of it.
  if (String(formData.get(SIGN_UP_HONEYPOT) ?? '') !== '') redirect(`${page}?sent=1`);
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  const client = await portalClientFor(slug);
  if (!client) redirect(`/${slug}`);
  await rememberSignInEmail(slug, email);
  if (!email || !password) redirect(`${page}?error=missing`);
  const invitationToken = await getInvitationLink();
  const offer = invitationToken ? await previewInvitation(slug, invitationToken) : null;
  const usable = offer !== null && offer !== 'unavailable' ? invitationToken : null;
  try {
    const out = await client.signUp({
      email,
      password,
      verifyUrl: `${await portalPublicBase(slug)}/verify-email?token={token}`,
      ...(invitationToken && { invitationToken }),
    });
    const joined = usable !== null && (await joinedByInvitation(slug, usable));
    await completeSignIn(slug, out, joined ? `${organizationPath(slug)}?done=${ORGANIZATION_DONE.joined}` : undefined);
  } catch (err) {
    if (err instanceof RekeyError) {
      if (isSignUpSent(err.code)) {
        if (usable !== null) await joinedByInvitation(slug, usable);
        redirect(`${page}?sent=1`);
      }
      redirect(`${page}?error=${encodeURIComponent(err.code)}${retryQuery(err.retryAfterSeconds)}`);
    }
    throw err;
  }
}
