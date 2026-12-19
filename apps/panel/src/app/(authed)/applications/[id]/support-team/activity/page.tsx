import * as React from 'react';
import { redirect } from 'next/navigation';
import Link from '@/components/Link';
import { formatDateTime } from '@/lib/date';
import { api, type MemberRow, type SecurityEventRow } from '@/lib/api';
import { Pager, readOffset, readPageSize } from '@/components/Pager';
import type { Page } from '@/lib/paginate';
import { SectionHeader } from '@/components/Card';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { ActorCell } from '@/components/ActorCell';
import { Badge } from '@/components/Badge';
import { eventDetails, eventTypeOptions, humanizeEventType, actorEmailsOf } from '@/lib/security-events';
import { savedStateKey } from '@/lib/saved-state-key';
import { isSupportLevel } from '@/lib/support-portal';
import { listAllMembers } from '@/lib/workspace-people';
import { SupportTeamTabs, notForThisRole } from '../tabs';

/**
 * What operators did to this application's customers, narrowed to one person
 * when asked. Every support action writes `operator.support_action` before it
 * runs and a refused one writes `operator.support_action_denied`, so filtering
 * by an agent answers "what did they do, and what were they stopped from".
 */

const FILTER_KEYS = ['actorId', 'type', 'endUserId', 'from', 'to'] as const;
const TYPE_OPTIONS = eventTypeOptions().filter((o) => o.value.startsWith('operator.') || o.value.startsWith('end_user.'));

const inputCls =
  'rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

async function applyFilters(appId: string, formData: FormData): Promise<void> {
  'use server';
  const qs = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const v = String(formData.get(key) ?? '').trim();
    if (v) qs.set(key, v);
  }
  const s = qs.toString();
  redirect(`/applications/${appId}/support-team/activity${s ? `?${s}` : ''}`);
}

export default async function SupportActivityPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const refused = await notForThisRole();
  if (refused) return refused;
  const offset = readOffset(sp);
  const pageSize = readPageSize(sp);
  const basePath = `/applications/${id}/support-team/activity`;

  const filters: Partial<Record<(typeof FILTER_KEYS)[number], string>> = {};
  for (const key of FILTER_KEYS) {
    const v = sp[key];
    if (typeof v === 'string' && v.trim() !== '' && v.length <= 80) filters[key] = v.trim();
  }
  const filtered = Object.keys(filters).length > 0;

  // Shared by the list fetch and the CSV link. Dates are day-granular, so the
  // window is made inclusive of both ends.
  const filterQs = new URLSearchParams({ applicationId: id, actorType: 'operator' });
  if (filters.actorId) filterQs.set('actorId', filters.actorId);
  if (filters.type) filterQs.set('type', filters.type);
  if (filters.endUserId) filterQs.set('endUserId', filters.endUserId);
  if (filters.from) filterQs.set('from', `${filters.from}T00:00:00.000Z`);
  if (filters.to) filterQs.set('to', `${filters.to}T23:59:59.999Z`);
  const qs = new URLSearchParams(filterQs);
  qs.set('limit', String(pageSize));
  if (offset) qs.set('offset', String(offset));

  // Every member, not the first page: a person missing from the picker could
  // not be filtered on, and nothing would say so.
  const [{ items: events, page }, members] = await Promise.all([
    api<Page<SecurityEventRow>>({ method: 'GET', path: `/api/v1/tenant/security-events?${qs.toString()}` }),
    listAllMembers(),
  ]);
  const actorEmails = actorEmailsOf(events);
  // Agents first, then everyone else who can act on this app.
  const isAgent = (m: MemberRow): boolean => isSupportLevel(m.grants?.find((g) => g.applicationId === id)?.role);
  const people = [...members].sort((a, b) => Number(isAgent(b)) - Number(isAgent(a)) || a.email.localeCompare(b.email));

  return (
    <div className="space-y-5">
      <SectionHeader
        title="Support team"
        description="What your team and support agents did to this product's customers, newest first. Pick a person to see only their actions."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={`/audit-log/export?${filterQs.toString()}`}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]"
              title="Download the filtered log as CSV (capped at 5000 rows, newest first)"
            >
              Export CSV
            </a>
          </div>
        }
      />

      <SupportTeamTabs appId={id} current="activity" />

      <ActionForm key={savedStateKey(filters)} action={applyFilters.bind(null, id)} className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Person</span>
          <select name="actorId" defaultValue={filters.actorId ?? ''} className={inputCls}>
            <option value="">Everyone</option>
            {people.map((m) => (
              <option key={m.tenantUserId} value={m.tenantUserId}>
                {m.email}
                {isAgent(m) ? ' (agent)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Action</span>
          <select name="type" defaultValue={filters.type ?? ''} className={inputCls}>
            <option value="">All actions</option>
            {TYPE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Customer ID</span>
          <input type="search" name="endUserId" defaultValue={filters.endUserId ?? ''} placeholder="Any customer" className={inputCls} />
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">From</span>
          <input type="date" name="from" defaultValue={filters.from ?? ''} className={inputCls} />
        </label>
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">To</span>
          <input type="date" name="to" defaultValue={filters.to ?? ''} className={inputCls} />
        </label>
        <SubmitButton
          pendingLabel="Applying…"
          className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)] disabled:cursor-not-allowed disabled:opacity-60"
        >
          Apply
        </SubmitButton>
        {filtered && (
          <a href={basePath} className="px-1 py-2 text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]">
            Clear filters
          </a>
        )}
      </ActionForm>

      {events.length === 0 ? (
        <EmptyState
          variant="inline"
          icon={<Icon name="file-text" size={24} />}
          title={filtered ? 'No actions match these filters' : 'No actions yet'}
          description={filtered ? 'Try widening the date range or clearing a filter.' : undefined}
        />
      ) : (
        <Table minWidth="min-w-[48rem]">
          <THead>
            <TR>
              <TH>When</TH>
              <TH>Person</TH>
              <TH>Action</TH>
              <TH>Customer</TH>
            </TR>
          </THead>
          <TBody>
            {events.map((e) => {
              const customer = (e.metadata as { endUserId?: unknown } | null)?.endUserId;
              return (
                <TR key={e.id} hover>
                  <TD muted className="whitespace-nowrap text-xs">
                    {formatDateTime(e.createdAt)}
                  </TD>
                  <TD className="text-xs">
                    <ActorCell actorType={e.actorType} actorId={e.actorId} applicationId={id} emails={actorEmails} />
                  </TD>
                  <TD>
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--color-fg)]">
                      {humanizeEventType(e.type)}
                      {eventDetails(e.metadata).map((d) => (
                        <Badge key={d.label} tone={d.label === 'refused' ? 'warning' : 'neutral'} className="font-normal" title={`${d.label}: ${d.full}`}>
                          {d.label === 'action' ? d.value : `${d.label}: ${d.value}`}
                        </Badge>
                      ))}
                    </div>
                  </TD>
                  <TD className="text-xs">
                    {typeof customer === 'string' && customer !== '' ? (
                      <Link href={`/applications/${id}/end-users/${encodeURIComponent(customer)}`} className="font-mono underline underline-offset-2">
                        {customer}
                      </Link>
                    ) : (
                      '—'
                    )}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}

      <Pager
        basePath={basePath}
        offset={offset}
        pageSize={pageSize}
        count={events.length}
        hasMore={page.hasMore}
        extraParams={filtered ? (filters as Record<string, string>) : undefined}
      />
    </div>
  );
}
