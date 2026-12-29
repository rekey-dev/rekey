/**
 * End-user detail shell: identity header, the conditions that apply to every
 * tab, and the tab strip.
 *
 * ## Why this is a layout and not a page
 *
 * This screen used to be one 900-line page rendering everything it knew about
 * an end-user as a single scroll, profile, auth events, subscriptions,
 * payments, credits, export, erase, impersonate, passkeys, impersonations. It
 * was a data dump, not a console: the shape answered "what do we store" when
 * the operator's question is "what do I do about this ticket". It also fetched
 * four endpoints on every render regardless of which part you came for, and had
 * nowhere to put the device, session and support actions the API has had since
 * the device series shipped.
 *
 * Splitting it into a layout plus six routed tabs gives each concern a
 * linkable URL, lets each tab fetch only what it renders, and leaves an obvious
 * place to add an action. The tabs are real route segments rather than client
 * state so that a support agent can paste "the devices tab for this user" into
 * a ticket.
 *
 * ## What stays here
 *
 * Only facts that are true on every tab: who this is, that they are erased,
 * and the navigation. `getEndUserDetail` is `React.cache`d per request, so the
 * header reading it here and a tab reading it below is one round trip, not two.
 */

import * as React from 'react';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { CopyButton } from '@/components/CopyButton';
import { CopyLinkButton } from '@/components/CopyLinkButton';
import { RecordHeader } from '@/components/RecordHeader';
import { getEndUserDetail, hasOpenSupportCase } from './shared';
import { getApplication } from '@/lib/api';
import { hasScope } from '@/lib/operator-scopes';
import { formatDateTime } from '@/lib/date';
import Link from '@/components/Link';

export default async function EndUserLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string; euid: string }>;
}): Promise<React.JSX.Element> {
  const { id, euid } = await params;
  // Request-cached: the application layout already fetched this row.
  const [detail, application, inSupportMode] = await Promise.all([
    getEndUserDetail(id, euid),
    getApplication(id),
    hasOpenSupportCase(id, euid),
  ]);
  const scopes = application.access.scopes;
  const canBilling = hasScope(scopes, 'billing:read');
  const canWrite = hasScope(scopes, 'end-users:write');
  const isErased = detail.endUser.erasedAt !== null;
  const bannedAt = detail.endUser.bannedAt;
  const isBanned = bannedAt !== null && !isErased;
  const base = `/applications/${id}/end-users/${euid}`;

  return (
    <div className="space-y-5">
      {/* One band: a back link would be redundant since End-users is already
          highlighted one row above, and a separate underline strip would just
          duplicate AppNav's own. `RecordHeader` combines crumb, title and tab
          strip into a single row instead. */}
      <RecordHeader
        crumbs={[
          { label: 'Customers', href: `/applications/${id}/end-users` },
          { label: detail.endUser.email },
        ]}
        title={
          <>
            <span className="min-w-0 truncate">{detail.endUser.email}</span>
            {isErased && (
              <Badge tone="danger" dot>
                erased
              </Badge>
            )}
            {isBanned && (
              <Badge tone="danger" dot>
                banned
              </Badge>
            )}
            {inSupportMode && (
              <Badge tone="info" dot>
                support mode
              </Badge>
            )}
          </>
        }
        meta={<CopyButton value={detail.endUser.id} label="Copy customer ID" />}
        action={<CopyLinkButton />}
        segmentsLabel="Customer sections"
        // Subscriptions and Credits are billing reads. Without the scope they
        // are not offered rather than offered and refused.
        segments={[
          { href: base, label: 'Overview', exact: true },
          ...(canBilling ? [{ href: `${base}/subscriptions`, label: 'Subscriptions and licences' }] : []),
          { href: `${base}/devices`, label: 'Devices' },
          ...(canBilling ? [{ href: `${base}/credits`, label: 'Credits' }] : []),
          { href: `${base}/security`, label: 'Security' },
          { href: `${base}/access`, label: 'Access' },
          { href: `${base}/support-mode`, label: 'Support mode' },
          { href: `${base}/data`, label: 'Data & privacy' },
        ]}
      />

      {/* In the LAYOUT for the same reason the application's disabled banner is
          in its own: an erased user looks ordinary on Devices, on Credits and
          on Subscriptions, and an operator who landed on one of those directly
          would otherwise act on a tombstone without being told. */}
      {isErased && (
        <Banner tone="warning">
          This customer has been erased (GDPR). Their personal details and sign-in methods are gone,
          and they can no longer sign in. Payment records are kept, with nothing left that names them.
        </Banner>
      )}

      {/* Here for the erased banner's reason: every tab looks ordinary while
          the person is locked out. */}
      {isBanned && (
        <Banner tone="warning">
          This customer is banned and cannot sign in. Banned {formatDateTime(bannedAt)}
          {detail.endUser.banReason ? `: ${detail.endUser.banReason}` : '.'}{' '}
          <Link href={`${base}/access`}>
            {canWrite ? 'Lift the ban on the Access tab.' : 'See the Access tab for its history.'}
          </Link>
        </Banner>
      )}

      <div>{children}</div>
    </div>
  );
}
