import * as React from 'react';
import { api, type EmailLogRow, type EmailLogWithApp } from '@/lib/api';
import { EmailLogsTable, EmailLogStatusFilter } from '@/components/EmailLogsTable';
import { Pager, readPageSize, readOffset } from '@/components/Pager';
import type { Page } from '@/lib/paginate';

const STATUSES = new Set(['sent', 'error', 'no_transport', 'suppressed', 'pending', 'unknown', 'scheduled', 'canceled']);

export default async function ApplicationEmailLogsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const status = typeof sp.status === 'string' && STATUSES.has(sp.status) ? sp.status : undefined;
  const to = typeof sp.to === 'string' && sp.to.trim() !== '' ? sp.to.trim().slice(0, 254) : undefined;
  const PAGE_SIZE = readPageSize(sp);
  const offset = readOffset(sp);

  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (offset) qs.set('offset', String(offset));
  if (status) qs.set('status', status);
  if (to) qs.set('toAddress', to);

  const { items: rows, page } = await api<Page<EmailLogRow>>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/email-logs?${qs.toString()}`,
  });

  // Per-app view: no app column. Widen to the shared row shape.
  const tableRows: EmailLogWithApp[] = rows.map((r) => ({ ...r, application: null }));

  return (
    <div className="space-y-4">
      {/* No back-link or page title here: the Email layout shell already
          provides the section switcher and heading, so this is just the
          section content. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-[var(--color-fg)]">
            Send logs{' '}
            <span className="text-xs font-normal text-[var(--color-muted-fg)]">
              ({rows.length === 0 ? 0 : `${offset + 1}–${offset + rows.length}`})
            </span>
          </h3>
          <p className="mt-1 max-w-2xl text-sm text-[var(--color-muted-fg)]">
            Every transactional email this product attempted: verification, password reset,
            magic links, etc. Metadata only (recipient, subject, transport, status); message bodies
            are never stored.
          </p>
        </div>
        <EmailLogStatusFilter
          basePath={`/applications/${id}/email/logs`}
          active={status}
          pageSize={PAGE_SIZE}
          {...(to && { extra: { to } })}
        />
      </div>

      <form method="get" className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-[var(--color-muted-fg)]">Sent to</span>
          <input
            type="email"
            name="to"
            defaultValue={to ?? ''}
            placeholder="customer@example.com"
            className="w-72 max-w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-accent)_40%,transparent)]"
          />
        </label>
        {status && <input type="hidden" name="status" value={status} />}
        <button
          type="submit"
          className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--color-muted)]"
        >
          Search
        </button>
        {to && (
          <a href={`/applications/${id}/email/logs${status ? `?status=${status}` : ''}`} className="px-1 py-1.5 text-sm underline">
            Clear
          </a>
        )}
      </form>

      <EmailLogsTable rows={tableRows} filtered={Boolean(status) || Boolean(to)} />
      <Pager
        basePath={`/applications/${id}/email/logs`}
        offset={offset}
        pageSize={PAGE_SIZE}
        count={rows.length}
        hasMore={page.hasMore}
        extraParams={status || to ? { ...(status && { status }), ...(to && { to }) } : undefined}
      />
    </div>
  );
}
