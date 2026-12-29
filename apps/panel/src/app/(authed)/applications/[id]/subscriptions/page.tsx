import * as React from 'react';
import Link from '@/components/Link';
import { Icon } from '@/components/Icon';
import { api, getApplication, type ProductSubscriptionRow } from '@/lib/api';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { BillingModeBanner } from '@/components/BillingModeBanner';
import { SectionHeader } from '@/components/Card';
import { EmptyState } from '@/components/EmptyState';
import { FilterChips } from '@/components/FilterChips';
import { Pager, readPageSize, DEFAULT_PAGE_SIZE } from '@/components/Pager';
import { StatusPill } from '@/components/StatusPill';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { formatDate } from '@/lib/date';
import type { Page } from '@/lib/paginate';
import { subscriptionPriceLabel } from '@/lib/subscription-price';
import { getPlans, providerLabel } from '../billing/shared';

const DESCRIPTION =
  'Who is subscribed, and what happens next: who renews, whose trial is ending, who is leaving and who has not paid.';

const VIEWS = {
  live: {
    label: 'All live',
    empty: 'No live subscriptions',
    hint: 'A subscription appears here once a customer checks out, starts a trial, or is granted a plan.',
  },
  renewing: {
    label: 'Renewing in 30 days',
    empty: 'Nothing renews in the next 30 days',
    hint: 'Active subscriptions with a renewal date in the next 30 days show here, soonest first.',
  },
  trial_ending: {
    label: 'Trial ending in 7 days',
    empty: 'No trial ends in the next 7 days',
    hint: 'Trials show here in their last week, soonest first.',
  },
  cancelling: {
    label: 'Cancelling',
    empty: 'Nobody is cancelling',
    hint: 'Customers who cancelled and still have time left show here, soonest first.',
  },
  past_due: {
    label: 'Past due',
    empty: 'Nobody is past due',
    hint: 'A subscription shows here when its last renewal payment failed.',
  },
  ended: {
    label: 'Ended',
    empty: 'No subscriptions have ended',
    hint: 'Cancelled and expired subscriptions show here.',
  },
} as const;
type View = keyof typeof VIEWS;

const NEXT_LABEL: Record<NonNullable<ProductSubscriptionRow['nextEvent']>, string> = {
  renews: 'Renews',
  ends: 'Ends',
  trial_ends: 'Trial ends',
  access_ends: 'Access ends',
  ended: 'Ended',
};

const inputCls =
  'rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

export default async function SubscriptionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const view: View = typeof sp.view === 'string' && Object.hasOwn(VIEWS, sp.view) ? (sp.view as View) : 'live';
  const planId = typeof sp.planId === 'string' && sp.planId ? sp.planId : undefined;
  const pageSize = readPageSize(sp);
  const offset = typeof sp.offset === 'string' ? Math.max(0, parseInt(sp.offset, 10) || 0) : 0;

  const app = await getApplication(id);
  if (!app.billingConfig.enabled) {
    return (
      <div className="space-y-5">
        <SectionHeader title="Subscriptions" description={DESCRIPTION} />
        <BillingDisabledState applicationId={id} />
      </div>
    );
  }

  const filter = { view, ...(planId && { planId }) };
  const [{ items: subscriptions, page }, plans] = await Promise.all([
    api<Page<ProductSubscriptionRow>>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/subscriptions?${new URLSearchParams({
        ...filter,
        limit: String(pageSize),
        ...(offset > 0 && { offset: String(offset) }),
      }).toString()}`,
    }),
    getPlans(id),
  ]);

  const basePath = `/applications/${id}/subscriptions`;
  const viewHref = (next: string | undefined): string => {
    const qs = new URLSearchParams({
      ...(next && { view: next }),
      ...(planId && { planId }),
      ...(pageSize !== DEFAULT_PAGE_SIZE && { ps: String(pageSize) }),
    }).toString();
    return qs ? `${basePath}?${qs}` : basePath;
  };

  return (
    <div className="space-y-5">
      <BillingModeBanner applicationId={id} />

      <SectionHeader
        title="Subscriptions"
        count={`(${subscriptions.length === 0 ? 0 : `${offset + 1}–${offset + subscriptions.length}`})`}
        description={DESCRIPTION}
      />

      <FilterChips
        label="Filter subscriptions by what happens next"
        active={view === 'live' ? undefined : view}
        hrefFor={viewHref}
        chips={(Object.keys(VIEWS) as View[]).map((v) => ({
          value: v === 'live' ? undefined : v,
          label: VIEWS[v].label,
        }))}
      />

      <form className="flex flex-wrap items-end gap-2">
        {view !== 'live' && <input type="hidden" name="view" value={view} />}
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Plan</span>
          <select name="planId" defaultValue={planId ?? ''} className={inputCls}>
            <option value="">All plans</option>
            {(plans?.items ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)]"
        >
          Apply
        </button>
        <a
          href={`${basePath}/export?${new URLSearchParams(filter).toString()}`}
          title="Owners and admins. Uses the view and plan chosen here."
          className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)]"
        >
          Export CSV
        </a>
        {(planId || view !== 'live') && (
          <a href={basePath} className="px-1 py-2 text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]">
            Clear filters
          </a>
        )}
      </form>

      {subscriptions.length === 0 ? (
        <EmptyState
          icon={<Icon name="refresh-cw" size={24} />}
          title={planId ? 'No subscriptions match these filters' : VIEWS[view].empty}
          description={planId ? 'Try another view, or clear the plan.' : VIEWS[view].hint}
        />
      ) : (
        <Table minWidth="min-w-[56rem]">
          <THead>
            <TR>
              <TH>Customer</TH>
              <TH>Plan</TH>
              <TH>Status</TH>
              <TH align="right">Price</TH>
              <TH>What happens next</TH>
              <TH>Provider</TH>
            </TR>
          </THead>
          <TBody>
            {subscriptions.map((s) => (
              <TR key={s.id} hover>
                <TD>
                  <Link
                    href={`/applications/${id}/end-users/${s.endUserId}`}
                    className="text-sm text-[var(--color-fg)] hover:underline"
                  >
                    {s.endUserEmail}
                  </Link>
                </TD>
                <TD>{s.plan.name}</TD>
                <TD>
                  <StatusPill status={s.status} />
                </TD>
                <TD align="right" className="whitespace-nowrap">
                  {subscriptionPriceLabel(s)}
                </TD>
                <TD className="whitespace-nowrap">
                  {s.nextEvent === null
                    ? s.status === 'PAST_DUE'
                      ? 'Waiting for payment'
                      : 'Nothing scheduled'
                    : `${NEXT_LABEL[s.nextEvent]}${s.nextEventAt ? ` ${formatDate(s.nextEventAt)}` : ''}`}
                </TD>
                <TD muted>{s.provider ? providerLabel([], s.provider) : 'None'}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      <Pager
        basePath={basePath}
        offset={offset}
        pageSize={pageSize}
        count={subscriptions.length}
        hasMore={page.hasMore}
        extraParams={{ ...(view !== 'live' && { view }), ...(planId && { planId }) }}
      />
    </div>
  );
}
