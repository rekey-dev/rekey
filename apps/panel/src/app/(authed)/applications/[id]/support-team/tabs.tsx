import * as React from 'react';
import Link from '@/components/Link';
import { Banner } from '@/components/Banner';
import { getMe } from '@/lib/api';

/**
 * The refusal every Support team tab shows a caller who is not a workspace
 * owner or admin, or null for one who is. The API answers each read and write
 * these pages make (members' levels, invitations, the security events, the
 * portal settings) for owners and admins only, so a member, even one with
 * full access to the app, is told so instead of meeting a refusal part way
 * through. Called by each page rather than a layout, because a layout is not
 * run again on navigation between the tabs. AppNav hides the tab by the same
 * rule (`WORKSPACE_ADMIN_SEGS`).
 */
export async function notForThisRole(): Promise<React.JSX.Element | null> {
  const me = await getMe();
  if (me.activeRole === 'OWNER' || me.activeRole === 'ADMIN') return null;
  return (
    <Banner tone="info">
      Only workspace owners and admins manage the support team and the support portal.
    </Banner>
  );
}

/**
 * The Support team page's three tabs. Agents and Permissions are one page
 * switched by `?tab=`; Activity is its own route, `support-team/activity`.
 */
export const SUPPORT_TEAM_TABS = [
  ['agents', 'Agents'],
  ['permissions', 'Permissions'],
  ['activity', 'Activity'],
] as const;
export type SupportTeamTab = (typeof SUPPORT_TEAM_TABS)[number][0];

export const supportTeamPath = (appId: string): string => `/applications/${appId}/support-team`;

/** The support portal's own settings, under the product's Settings. */
export const supportPortalSettingsPath = (appId: string): string => `/applications/${appId}/support-portal`;

/** @example supportTeamHref('app_1', 'activity') // '/applications/app_1/support-team/activity' */
export function supportTeamHref(appId: string, tab: SupportTeamTab): string {
  if (tab === 'agents') return supportTeamPath(appId);
  if (tab === 'activity') return `${supportTeamPath(appId)}/activity`;
  return `${supportTeamPath(appId)}?tab=${tab}`;
}

export function SupportTeamTabs({
  appId,
  current,
  agentCount,
}: {
  appId: string;
  current: SupportTeamTab;
  /** People on the Agents tab, joined and invited. Left out where it is not known. */
  agentCount?: number;
}): React.JSX.Element {
  return (
    <nav aria-label="Support team sections" className="flex gap-1 overflow-x-auto border-b border-[var(--color-border)]">
      {SUPPORT_TEAM_TABS.map(([key, label]) => (
        <Link
          key={key}
          href={supportTeamHref(appId, key)}
          aria-current={key === current ? 'page' : undefined}
          className={
            key === current
              ? '-mb-px whitespace-nowrap border-b-2 border-[var(--color-primary)] px-3 py-2 text-sm font-medium text-[var(--color-fg)]'
              : '-mb-px whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]'
          }
        >
          {label}
          {key === 'agents' && agentCount !== undefined && agentCount > 0 && (
            <span className="ml-1.5 text-xs text-[var(--color-muted-fg)]">{agentCount}</span>
          )}
        </Link>
      ))}
    </nav>
  );
}
