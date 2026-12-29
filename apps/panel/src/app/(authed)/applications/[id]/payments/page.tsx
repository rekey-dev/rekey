import * as React from 'react';
import Link from '@/components/Link';
import { Icon } from '@/components/Icon';
import { api, type PaymentRow, getApplication } from '@/lib/api';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { formatMoney } from '@/lib/format';
import { formatDateTime } from '@/lib/date';
import { Pager, readPageSize, DEFAULT_PAGE_SIZE } from '@/components/Pager';
import type { Page } from '@/lib/paginate';
import { SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD, RowLink, readSort, sortToggleHref } from '@/components/Table';
import { StatusPill, statusLabel } from '@/components/StatusPill';
import { EmptyState } from '@/components/EmptyState';
import { BillingModeBanner } from '@/components/BillingModeBanner';

const STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
type PaymentStatus = (typeof STATUSES)[number];

const inputCls =
  'rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

export default async function PaymentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const status =
    typeof sp.status === 'string' && (STATUSES as readonly string[]).includes(sp.status)
      ? (sp.status as PaymentStatus)
      : undefined;
  const from = typeof sp.from === 'string' && sp.from ? sp.from : undefined; // yyyy-mm-dd
  const to = typeof sp.to === 'string' && sp.to ? sp.to : undefined;
  const email = typeof sp.email === 'string' && sp.email.trim() ? sp.email.trim() : undefined;
  const PAGE_SIZE = readPageSize(sp);
  const offset = typeof sp.offset === 'string' ? Math.max(0, parseInt(sp.offset, 10) || 0) : 0;
  const sorted = readSort(sp, ['createdAt', 'amount', 'status'] as const);

  // Billing master switch off → point at the switch instead of an empty table.
  const app = await getApplication(id);
  if (!app.billingConfig.enabled) {
    return (
      <div className="space-y-5">
        <SectionHeader
          title="Payments"
          description="Every charge, refund, and decline from your billing providers."
        />
        <BillingDisabledState applicationId={id} />
      </div>
    );
  }

  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (offset) qs.set('offset', String(offset));
  if (status) qs.set('status', status);
  if (email) qs.set('email', email);
  // Date inputs are day-granular; make the window inclusive of both ends.
  if (from) qs.set('from', `${from}T00:00:00.000Z`);
  if (to) qs.set('to', `${to}T23:59:59.999Z`);
  if (sorted) {
    qs.set('sort', sorted.sort);
    qs.set('order', sorted.order);
  }

  const { items: payments, page } = await api<Page<PaymentRow>>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/payments?${qs.toString()}`,
  });

  const filtered = Boolean(status || from || to || email);
  const filterParams: Record<string, string> = {};
  if (status) filterParams.status = status;
  if (email) filterParams.email = email;
  if (from) filterParams.from = from;
  if (to) filterParams.to = to;
  // Pager links must preserve the active sort; sort links must preserve the
  // filters + page size (offset intentionally resets on re-sort).
  const extraParams: Record<string, string> = {
    ...filterParams,
    ...(sorted ? { sort: sorted.sort, order: sorted.order } : {}),
  };
  const basePath = `/applications/${id}/payments`;
  const sortTH = (column: 'createdAt' | 'amount' | 'status') =>
    sortToggleHref({
      basePath,
      column,
      current: sorted,
      extraParams: {
        ...filterParams,
        ...(PAGE_SIZE !== DEFAULT_PAGE_SIZE ? { ps: String(PAGE_SIZE) } : {}),
      },
    });

  return (
    <div className="space-y-5">
      <BillingModeBanner applicationId={id} />

      <SectionHeader
        title="Payments"
        count={`(${payments.length === 0 ? 0 : `${offset + 1}–${offset + payments.length}`})`}
        description="Every payment recorded for this product: subscription invoices and one-time charges, newest first. Amounts are what the provider settled, after any coupon discount, each in its own currency. Open a payment for whether it was verified, its refunds, its history, and to refund it."
      />

      <form className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Customer email</span>
          <input type="search" name="email" defaultValue={email ?? ''} placeholder="Any part of the email" className={inputCls} />
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Status</span>
          <select name="status" defaultValue={status ?? ''} className={inputCls}>
            <option value="">All statuses</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">From</span>
          <input type="date" name="from" defaultValue={from ?? ''} className={inputCls} />
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">To</span>
          <input type="date" name="to" defaultValue={to ?? ''} className={inputCls} />
        </label>
        <button
          type="submit"
          className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)]"
        >
          Apply
        </button>
        <a
          href={`/applications/${id}/payments/export?${new URLSearchParams({
            ...(status && { status }),
            ...(from && { from: `${from}T00:00:00.000Z` }),
            ...(to && { to: `${to}T23:59:59.999Z` }),
          }).toString()}`}
          title="Owners and admins. Uses the status and dates chosen here; the email search is not applied."
          className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)]"
        >
          Export CSV
        </a>
        {filtered && (
          <a
            href={`/applications/${id}/payments`}
            className="px-1 py-2 text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
          >
            Clear filters
          </a>
        )}
      </form>

      {payments.length === 0 ? (
        <EmptyState
          icon={<Icon name="credit-card" size={24} />}
          title={filtered ? 'No payments match these filters' : 'No payments yet'}
          description={
            filtered
              ? 'Try widening the date range, or clearing the status or the email.'
              : 'Payments appear here once a provider webhook confirms money moved (checkout completed, invoice paid).'
          }
        />
      ) : (
        <Table minWidth="min-w-[56rem]">
          <THead>
            <TR>
              <TH sort={sortTH('createdAt')}>When</TH>
              <TH>Customer</TH>
              <TH align="right" sort={sortTH('amount')}>Amount</TH>
              <TH align="right">Refunded</TH>
              <TH sort={sortTH('status')}>Status</TH>
              <TH>Description</TH>
            </TR>
          </THead>
          <TBody>
            {payments.map((p) => (
              <TR key={p.id} hover>
                <TD className="whitespace-nowrap text-xs">
                  <RowLink href={`/applications/${id}/payments/${encodeURIComponent(p.id)}`}>
                    {formatDateTime(p.createdAt)}
                  </RowLink>
                </TD>
                <TD>
                  {p.endUserId && p.endUserEmail ? (
                    <Link
                      href={`/applications/${id}/end-users/${p.endUserId}`}
                      className="text-sm text-[var(--color-fg)] hover:underline"
                    >
                      {p.endUserEmail}
                    </Link>
                  ) : (
                    <span className="text-xs text-[var(--color-muted-fg)]">—</span>
                  )}
                </TD>
                <TD align="right" mono>
                  {formatMoney(p.amount, p.currency)}
                  {p.taxAmount !== null && p.taxAmount > 0 && (
                    <span className="block text-xs text-[var(--color-muted-fg)]">{formatMoney(p.taxAmount, p.currency)} tax</span>
                  )}
                </TD>
                <TD align="right" mono className="text-xs">
                  {p.refundedAmount > 0 ? formatMoney(p.refundedAmount, p.currency) : ''}
                </TD>
                <TD>
                  <StatusPill status={p.status} />
                </TD>
                <TD muted className="max-w-[16rem] truncate text-xs" title={p.description ?? undefined}>
                  {p.description ?? '—'}
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      <Pager
        basePath={basePath}
        offset={offset}
        pageSize={PAGE_SIZE}
        count={payments.length}
        hasMore={page.hasMore}
        extraParams={Object.keys(extraParams).length ? extraParams : undefined}
      />
    </div>
  );
}
