'use server';

import { redirect } from 'next/navigation';
import { getPortalConfig } from './config';
import { customerCall } from './customer-call';
import { isSessionRefusal } from './devices';
import { programKeyOf, referralsPath } from './referrals';
import { getAccessToken } from './session';

/** Join a referral program as a partner. Joining twice lands on the same account. */
export async function joinProgramAction(slug: string, rawKey: string): Promise<void> {
  const signIn = `/${slug}/login?return=referrals`;
  const key = programKeyOf(rawKey);
  const [config, access] = await Promise.all([getPortalConfig(slug), getAccessToken()]);
  if (!config || !access) redirect(signIn);
  if (key === null) redirect(`${referralsPath(slug)}?error=REFERRAL_PROGRAM_NOT_FOUND`);
  const result = await customerCall(config, access, 'POST', `/api/v1/referrals/programs/${encodeURIComponent(key)}/join`);
  if (!result.ok) {
    if (isSessionRefusal(result.code)) redirect(signIn);
    redirect(`${referralsPath(slug)}?error=${encodeURIComponent(result.code)}`);
  }
  redirect(`${referralsPath(slug)}?joined=1`);
}
