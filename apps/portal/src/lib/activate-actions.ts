'use server';

/**
 * Allow, Deny and "Not you?" for a sign-in from another device. Each is bound
 * to the slug and the code by the page, and the code is checked again here.
 */

import { redirect } from 'next/navigation';
import { getPortalConfig } from './config';
import { getAccessToken } from './session';
import { oauthCall } from './authorize-request';
import { signOutToReturn } from './sign-out-to-return';
import { activatePath, activateSignInPath, userCodeOf } from './activate-paths';

async function answer(slug: string, typed: string, body: { allow: boolean; organization_id?: string }): Promise<never> {
  const code = userCodeOf(typed);
  if (!code) redirect(activatePath(slug, null));
  const [config, access] = await Promise.all([getPortalConfig(slug), getAccessToken()]);
  if (!config || !access) redirect(activateSignInPath(slug, code));
  const result = await oauthCall(config, 'device/answer', { user_code: code, ...body }, access);
  if (!result.ok) redirect(`${activatePath(slug, code)}&error=${encodeURIComponent(result.code)}`);
  redirect(`${activatePath(slug, null)}?done=${body.allow ? 'allowed' : 'denied'}`);
}

export async function allowDeviceAction(slug: string, code: string, formData: FormData): Promise<void> {
  const organization = formData.get('organization');
  await answer(slug, code, {
    allow: true,
    ...(typeof organization === 'string' && organization !== 'personal' && { organization_id: organization }),
  });
}

export async function denyDeviceAction(slug: string, code: string): Promise<void> {
  await answer(slug, code, { allow: false });
}

/** Signs out and comes back to the same code once someone signs in. */
export async function switchAccountForDeviceAction(slug: string, typed: string): Promise<void> {
  const code = userCodeOf(typed);
  await signOutToReturn(slug, code ? `activate:${code}` : 'activate');
  redirect(activateSignInPath(slug, code));
}
