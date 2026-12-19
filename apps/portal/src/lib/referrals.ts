/**
 * A customer's own partner accounts in the application's referral programs:
 * their codes, how many buyers they brought, and what they have earned.
 */

import type { PortalConfig } from './config';
import { customerCall } from './customer-call';

export interface PartnerCode {
  id: string;
  code: string;
  disabledAt: string | null;
}

export interface PartnerAccount {
  partner: { id: string; programKey: string; status: 'PENDING' | 'APPROVED' | 'SUSPENDED'; codes: PartnerCode[] };
  programName: string;
  referred: number;
  paying: number;
  balances: Array<{ currency: string; balance: number; payable: number }>;
  payouts: Array<{ id: string; amount: number; currency: string; status: 'RECORDED' | 'VOIDED'; createdAt: string }>;
}

/** A program key as the API accepts one; anything else never reaches it. */
const PROGRAM_KEY = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function referralsPath(slug: string): string {
  return `/${slug}/referrals`;
}

/**
 * @example
 * programKeyOf('partners'); // 'partners'
 * programKeyOf('../x'); // null
 */
export function programKeyOf(raw: unknown): string | null {
  return typeof raw === 'string' && PROGRAM_KEY.test(raw) ? raw : null;
}

/** Null when the accounts could not be read. */
export async function partnerAccounts(config: PortalConfig, accessToken: string): Promise<PartnerAccount[] | null> {
  const result = await customerCall<{ partners: PartnerAccount[] }>(config, accessToken, 'GET', '/api/v1/referrals/me');
  return result.ok ? result.data.partners : null;
}

export function joinErrorCopy(code: string, appName: string): string {
  if (code === 'REFERRAL_PROGRAM_NOT_FOUND') return `${appName} is not running that referral program right now.`;
  if (code === 'RATE_LIMITED') return 'Too many tries. Wait a minute and try again.';
  return 'You could not be added right now. Try again in a moment.';
}
