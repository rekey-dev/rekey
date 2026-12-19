import * as React from 'react';
import { redirect } from 'next/navigation';
import { formatDateTime } from '@/lib/date';
import { api, type EndUserRow, type SecurityEventRow } from '@/lib/api';
import { SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { ActorCell } from '@/components/ActorCell';
import { Pager, readOffset, readPageSize } from '@/components/Pager';
import type { Page } from '@/lib/paginate';
import { eventDetails, humanizeEventType, actorEmailsOf } from '@/lib/security-events';

/**
 * Per-application Activity log. End-user-scoped events (sign-ups, sign-ins,
 * password/passkey/email changes) recorded in the API auth routes and read back
 * filtered to `actorType=end_user` for this application.
 *
 * ## Filtering by email
 *
 * `GET /tenant/security-events` accepts `applicationId`, `type`, `actorType`,
 * `from`, `to`, `limit`, `offset`, and no way to narrow to a person. There is
 * no `actorId` filter and no email in the response. So the panel does it: it
 * resolves the address to an end-user id via the end-users search, pulls the
 * largest window the API allows (200), and filters in memory. That is a real
 * scan limit and the UI says so rather than implying an exhaustive search.
 *
 * ## What is NOT here
 *
 * Failed password sign-ins against an address that was never registered. The
 * API records `user.sign_in_failed` and `user.locked_out` only for an end-user
 * that exists, so attempts against unknown addresses show in the request log.
 */

const inputCls =
  'rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

/** Scan window when filtering by email, the API's `limit` ceiling. */
const SCAN_LIMIT = 200;

async function applyFilters(appId: string, formData: FormData): Promise<void> {
  'use server';
  const qs = new URLSearchParams();
  const email = String(formData.get('email') ?? '').trim();
  if (email) qs.set('email', email);
  const s = qs.toString();
  redirect(s ? `/applications/${appId}/activity?${s}` : `/applications/${appId}/activity`);
}

export default async function ActivityPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const offset = readOffset(sp);
  const PAGE_SIZE = readPageSize(sp);
  const email = typeof sp.email === 'string' ? sp.email.trim() : '';

  // Resolve the address to an end-user id first, that's what events carry.
  let filterActorId: string | null = null;
  let emailNotFound = false;
  if (email !== '') {
    const found = await api<Page<EndUserRow>>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/end-users?search=${encodeURIComponent(email)}&limit=10`,
    }).catch(() => null);
    const rows = found?.items ?? [];
    const exact = rows.find((u) => u.email.toLowerCase() === email.toLowerCase()) ?? rows[0];
    if (exact === undefined) emailNotFound = true;
    else filterActorId = exact.id;
  }

  const qs = new URLSearchParams({
    applicationId: id,
    actorType: 'end_user',
    // Filtering by person has to pull a wide window and narrow it in memory
    // (see above), this route declares its own `limit` ceiling of 200, not
    // parsePagination's 100. Unfiltered, we ask for exactly the rows we render.
    limit: String(filterActorId !== null ? SCAN_LIMIT : PAGE_SIZE),
  });
  if (offset && filterActorId === null) qs.set('offset', String(offset));

  const { items: fetched, page } = await api<Page<SecurityEventRow>>({
    method: 'GET',
    path: `/api/v1/tenant/security-events?${qs.toString()}`,
  });

  const matched = filterActorId === null ? fetched : fetched.filter((e) => e.actorId === filterActorId);
  // Two ways to know there is more, one per branch. Unfiltered: the API says
  // so. Filtered: the API's `hasMore` counts unfiltered rows, so it can't
  // answer for this narrowed set, but we hold every match in memory, so a row
  // past this page's window IS the proof.
  const shown =
    filterActorId === null
      ? { rows: matched, hasMore: page.hasMore }
      : {
          rows: matched.slice(offset, offset + PAGE_SIZE),
          hasMore: matched.length > offset + PAGE_SIZE,
        };
  const events = shown.rows;
  // The scan hit its ceiling, so "no more results" isn't provable.
  const scanTruncated = filterActorId !== null && fetched.length >= SCAN_LIMIT;

  const actorEmails = actorEmailsOf(events);
  const extraParams = email ? { email } : undefined;

  return (
    <div className="space-y-5">
      <SectionHeader
        title="Activity"
        description="What your customers did in this product: sign-ups, sign-ins, and password or sign-in changes. Newest first."
      />

      <ActionForm action={applyFilters.bind(null, id)} className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-[var(--color-fg)]">Customer email</span>
          <input
            type="search"
            name="email"
            defaultValue={email}
            placeholder="ada@example.com"
            className={`${inputCls} min-w-[16rem]`}
          />
        </label>
        <SubmitButton
          pendingLabel="Filtering…"
          className="rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)] disabled:opacity-60 disabled:cursor-not-allowed"
        >
          Filter
        </SubmitButton>
        {email !== '' && (
          <a
            href={`/applications/${id}/activity`}
            className="px-1 py-2 text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
          >
            filtered (clear)
          </a>
        )}
      </ActionForm>

      <Banner tone="info">
        Failed sign-ins and lockouts are listed for customers who exist. Attempts against an address
        that was never registered are not recorded here. Repeated guessing like that shows in Developers,
        Requests instead. The live lock state for one person is on their Security tab.
      </Banner>

      {emailNotFound && (
        <Banner tone="warning">
          No customer in this product matches <strong>{email}</strong>.
        </Banner>
      )}

      {scanTruncated && (
        <Banner tone="warning">
          Searched the most recent {SCAN_LIMIT} events for this product. Older activity for this
          person isn&apos;t included, because events can only be searched by product and by who acted, not
          by person.
        </Banner>
      )}

      {events.length === 0 ? (
        <EmptyState
          variant="inline"
          icon={<Icon name="activity" size={24} />}
          title={email !== '' ? 'No activity for this customer' : 'No customer activity yet'}
          description={
            email !== ''
              ? 'Nothing in the events searched. Sign-ins, failed sign-ins and sign-in changes for this person appear here.'
              : 'Events appear here as your customers sign up and sign in.'
          }
        />
      ) : (
        <Table minWidth="min-w-[44rem]">
          <THead>
            <TR>
              <TH>Event</TH>
              <TH>Customer</TH>
              <TH>IP</TH>
              <TH>When</TH>
            </TR>
          </THead>
          <TBody>
            {events.map((e) => {
              const details = eventDetails(e.metadata);
              return (
                <TR key={e.id} hover>
                  <TD>
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--color-fg)]">
                      {humanizeEventType(e.type)}
                      {details.map((d) => (
                        <Badge key={d.label} tone="neutral" className="font-normal" title={`${d.label}: ${d.full}`}>
                          {d.label === 'via' ? d.value : `${d.label}: ${d.value}`}
                        </Badge>
                      ))}
                    </div>
                    <div className="font-mono text-xs text-[var(--color-muted-fg)]">{e.type}</div>
                  </TD>
                  <TD className="text-xs">
                    <ActorCell
                      actorType={e.actorType}
                      actorId={e.actorId}
                      applicationId={e.applicationId ?? id}
                      emails={actorEmails}
                    />
                  </TD>
                  <TD mono muted>
                    {e.ip ?? '—'}
                  </TD>
                  <TD muted className="whitespace-nowrap text-xs">
                    {formatDateTime(e.createdAt)}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}

      <Pager
        basePath={`/applications/${id}/activity`}
        offset={offset}
        pageSize={PAGE_SIZE}
        count={events.length}
        // A truncated scan cannot prove there is nothing further, so keep
        // offering Next in that one case.
        hasMore={shown.hasMore || scanTruncated}
        extraParams={extraParams}
      />
    </div>
  );
}
