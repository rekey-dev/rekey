/**
 * Every member and every invitation of the active workspace, for the pages
 * that must not stop at the API's page size of 100: the support team pages
 * count people, list who can be given a level, and filter activity by person,
 * and a silent cut at 100 would leave someone out without saying so.
 */

import { api, type InvitationRow, type MemberRow } from './api';
import type { Page } from './paginate';

const PAGE = 100;
/** A ceiling on the walk, so a runaway list cannot hold a page render forever. */
const MAX_PAGES = 50;

async function walk<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await api<Page<T>>({ method: 'GET', path: `${path}?limit=${PAGE}&offset=${i * PAGE}` });
    items.push(...page.items);
    if (!page.page.hasMore) break;
  }
  return items;
}

/** `GET /tenant/workspace/members`, every page. */
export function listAllMembers(): Promise<MemberRow[]> {
  return walk<MemberRow>('/api/v1/tenant/workspace/members');
}

/** `GET /tenant/workspace/invitations`, every page. Owners and admins only; the API refuses a member. */
export function listAllInvitations(): Promise<InvitationRow[]> {
  return walk<InvitationRow>('/api/v1/tenant/workspace/invitations');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * An open invitation's state in the words the Team pages use.
 *
 * @example
 * invitationState({ status: 'expired', expiresAt }); // { label: 'Invitation expired', expired: true }
 */
export function invitationState(inv: Pick<InvitationRow, 'status' | 'expiresAt'>, now = Date.now()): { label: string; expired: boolean } {
  if (inv.status === 'expired') return { label: 'Invitation expired', expired: true };
  const days = Math.max(1, Math.ceil((new Date(inv.expiresAt).getTime() - now) / DAY_MS));
  return { label: `Invited, expires in ${days} day${days === 1 ? '' : 's'}`, expired: false };
}
