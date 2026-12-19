import * as React from 'react';
import { RecordHeader } from '@/components/RecordHeader';
import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { ConfirmButton } from '@/components/ConfirmButton';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm, type RevealResult } from '@/components/RevealActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { SavedBanner } from '@/components/SavedBanner';
import { formatDateTime } from '@/lib/date';
import { CopyLinkButton } from '@/components/CopyLinkButton';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Badge, type BadgeTone } from '@/components/Badge';
import { EmptyState } from '@/components/EmptyState';
import { Banner } from '@/components/Banner';
import { Icon } from '@/components/Icon';
import { FilterChips } from '@/components/FilterChips';
import { DEFAULT_PAGE_SIZE, Pager, readOffset, readPageSize } from '@/components/Pager';
import { retryAllFailed, retryDelivery } from './actions';
import { RETRY_ALL_CAP } from './retry-all-cap';

interface EndpointRow {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: string;
}

interface DeliveryRow {
  id: string;
  eventId: string;
  eventType: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  attempts: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  nextAttemptAt: string | null;
  payload: unknown;
  responseBody: string | null;
}

/** Response bodies can be 4 KB of nginx HTML; show the head of it. */
const RESPONSE_BODY_LIMIT = 600;

function truncate(s: string, max: number): { text: string; truncated: boolean } {
  return s.length <= max
    ? { text: s, truncated: false }
    : { text: s.slice(0, max), truncated: true };
}

async function rotateSecret(applicationId: string, endpointId: string): Promise<RevealResult> {
  'use server';
  const result = await api<{ secret: string }>({
    method: 'POST',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/webhooks/${encodeURIComponent(endpointId)}/rotate-secret`,
  });
  // Returned to the dialog `RevealActionForm` opens, never a URL or a cookie.
  revalidatePath(`/applications/${applicationId}/webhooks/${endpointId}`);
  return {
    secret: {
      title: 'New signing secret',
      value: result.secret,
      notes: ['Update your handler now. Every delivery from here on, retries included, is signed with this secret.'],
    },
  };
}

const STATUS_FILTERS: Array<{ value: DeliveryRow['status']; label: string }> = [
  { value: 'FAILED', label: 'Failed' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'SUCCEEDED', label: 'Delivered' },
];

const STATUS_TONE: Record<DeliveryRow['status'], BadgeTone> = {
  SUCCEEDED: 'success',
  PENDING: 'warning',
  FAILED: 'danger',
};

/** What we sent and what came back, for one delivery. */
function DeliveryDetail({ delivery: d }: { delivery: DeliveryRow }): React.JSX.Element {
  const payloadText = typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload, null, 2);
  const body = d.responseBody === null ? null : truncate(d.responseBody, RESPONSE_BODY_LIMIT);

  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Delivery id" value={d.id} mono />
        <Field label="Event id" value={d.eventId} mono />
        <Field
          label="Response status"
          value={d.responseStatus === null ? 'no response (network error or timeout)' : String(d.responseStatus)}
        />
        <Field
          label="Next attempt"
          value={d.nextAttemptAt === null ? '—' : formatDateTime(d.nextAttemptAt)}
        />
      </div>

      {d.error && (
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--color-muted-fg)]">
            Error
          </div>
          <p className="mt-1 break-all font-mono text-xs text-red-700 dark:text-red-400">{d.error}</p>
        </div>
      )}

      <div>
        <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--color-muted-fg)]">
          Request payload
        </div>
        <pre className="mt-1 max-h-64 overflow-auto rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2 font-mono text-[11px] text-[var(--color-fg)]">
          {payloadText}
        </pre>
      </div>

      <div>
        <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--color-muted-fg)]">
          Response body
        </div>
        {body === null ? (
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">No response.</p>
        ) : body.text === '' ? (
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">Empty body.</p>
        ) : (
          <>
            <pre className="mt-1 max-h-48 overflow-auto rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2 font-mono text-[11px] text-[var(--color-fg)]">
              {body.text}
            </pre>
            {body.truncated && (
              <p className="mt-1 text-[10px] text-[var(--color-muted-fg)]">
                Truncated to the first {RESPONSE_BODY_LIMIT} characters.
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}

function Field({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}): React.JSX.Element {
  return (
    <div className="min-w-0">
      <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--color-muted-fg)]">
        {label}
      </div>
      <div className={`truncate text-xs text-[var(--color-fg)] ${mono ? 'font-mono' : ''}`} title={value}>
        {value}
      </div>
    </div>
  );
}

export default async function WebhookDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; endpointId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, endpointId } = await params;
  const sp = await searchParams;
  const retried = typeof sp.retried === 'string';
  const retriedAll = typeof sp.retriedAll === 'string' ? sp.retriedAll : null;
  const retriedAllOf = typeof sp.of === 'string' ? sp.of : null;
  const retriedAllCapped = sp.capped === '1';
  const retriedAllPaused = sp.paused === '1';
  const status = STATUS_FILTERS.find((f) => f.value === sp.status)?.value;
  const pageSize = readPageSize(sp);
  const offset = readOffset(sp);
  const deliveriesPath = `/api/v1/tenant/applications/${encodeURIComponent(id)}/webhooks/${encodeURIComponent(endpointId)}/deliveries`;
  const deliveryQuery = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
  if (status) deliveryQuery.set('status', status);

  const [endpointPage, deliveryPage, failedPage] = await Promise.all([
    api<Page<EndpointRow> & { httpsRequired: boolean }>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/webhooks`,
    }),
    api<Page<DeliveryRow>>({ method: 'GET', path: `${deliveriesPath}?${deliveryQuery.toString()}` }),
    api<Page<DeliveryRow>>({ method: 'GET', path: `${deliveriesPath}?status=FAILED&limit=1` }),
  ]);
  const endpoints = endpointPage.items;
  const deliveries = deliveryPage.items;

  const webhooksCrumb = { label: 'Webhooks', href: `/applications/${id}/webhooks` };

  const failedCount = failedPage.page.total;
  const basePath = `/applications/${id}/webhooks/${endpointId}`;
  const sizeParam: Record<string, string> = pageSize === DEFAULT_PAGE_SIZE ? {} : { ps: String(pageSize) };
  const view = new URLSearchParams({ ...(status ? { status } : {}), ...(offset ? { offset: String(offset) } : {}), ...sizeParam }).toString();
  const filterHref = (v: string | undefined): string => {
    const q = new URLSearchParams({ ...(v ? { status: v } : {}), ...sizeParam }).toString();
    return q ? `${basePath}?${q}` : basePath;
  };
  const endpoint = endpoints.find((e) => e.id === endpointId);
  if (!endpoint) {
    return (
      <div className="space-y-5">
        <RecordHeader crumbs={[webhooksCrumb, { label: 'Not found' }]} title="Endpoint not found" />
        <EmptyState
          variant="inline"
          title="This webhook endpoint no longer exists"
          description="It may have been deleted. Head back to the webhooks list to see the current endpoints."
        />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <RecordHeader
        crumbs={[webhooksCrumb, { label: endpoint.url }]}
        title={<span className="min-w-0 break-all font-mono">{endpoint.url}</span>}
        description={
          endpoint.events.includes('*')
            ? 'Subscribed to all events.'
            : `Subscribed to: ${endpoint.events.join(', ')}`
        }
        action={
          <div className="flex items-center gap-2">
            <Badge tone={endpoint.enabled ? 'success' : 'neutral'} dot>
              {endpoint.enabled ? 'On' : 'Off'}
            </Badge>
            <CopyLinkButton />
          </div>
        }
      />

      {endpointPage.httpsRequired && endpoint.url.startsWith('http://') && (
        <Banner tone="error">
          Nothing is being sent to this endpoint. Its URL is plain http, and this deployment only
          delivers over https. Each delivery below is recorded with the error URL_NOT_HTTPS. Change
          the URL to https:// over the API (PATCH on this endpoint) and retry the deliveries, or add
          a new https:// endpoint and delete this one.
        </Banner>
      )}

      {retried && <SavedBanner params={['retried']} message="Retry queued." />}
      {retriedAll !== null && (
        <SavedBanner
          params={['retriedAll', 'of', 'capped', 'paused']}
          message={
            retriedAllPaused
              ? `Paused: rate limit reached after requeueing ${retriedAll} of ${retriedAllOf ?? retriedAll} failed deliveries. Try again in a minute.`
              : retriedAllCapped
              ? `Requeued ${retriedAll} of the newest ${retriedAllOf ?? retriedAll} failed deliveries. Older failures remain; retry all again to requeue the next batch.`
              : `Requeued ${retriedAll} of ${retriedAllOf ?? retriedAll} failed deliveries.`
          }
        />
      )}

      <Card className="flex items-baseline justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-[var(--color-fg)]">Signing secret</h3>
          <p className="text-xs text-[var(--color-muted-fg)]">
            Shown only once, when the endpoint was created or the secret was rotated. Lost it? Rotate to get a new one.
          </p>
        </div>
        <RevealActionForm action={rotateSecret.bind(null, id, endpointId)}>
          <ConfirmButton title="Rotate signing secret?" confirm="Rotate the signing secret? Deliveries are signed with the new secret straight away, so a handler that checks signatures rejects them until you give it the new one.">
            Rotate secret
          </ConfirmButton>
        </RevealActionForm>
      </Card>

      <section className="space-y-3">
        <SectionHeader
          title="Deliveries"
          count={String(deliveryPage.page.total)}
          action={
            failedCount > 0 ? (
              <ActionForm action={retryAllFailed.bind(null, id, endpointId, view)}>
                <SubmitButton
                  pendingLabel={`Queuing ${Math.min(failedCount, RETRY_ALL_CAP)}…`}
                  className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--color-surface-muted)] disabled:opacity-60"
                >
                  Retry all failed ({failedCount})
                </SubmitButton>
              </ActionForm>
            ) : undefined
          }
        />
        <FilterChips
          chips={[{ value: undefined, label: 'All' }, ...STATUS_FILTERS]}
          active={status}
          hrefFor={filterHref}
          label="Filter deliveries by status"
        />
        {deliveries.length === 0 ? (
          status || offset > 0 ? (
            <EmptyState variant="inline" title="No deliveries match" description="Try another status, or go back a page." />
          ) : (
            <EmptyState
              icon={<Icon name="webhook" size={24} />}
              title="No deliveries yet"
              description="Trigger an event this endpoint subscribes to, such as a sign-up or a password change, to see a delivery here."
            />
          )
        ) : (
          <Table minWidth="min-w-[48rem]">
            <THead>
              <TR>
                <TH>Event</TH>
                <TH>Status</TH>
                <TH>Attempts</TH>
                <TH>Created</TH>
                <TH align="right">
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {deliveries.map((d) => (
                <React.Fragment key={d.id}>
                  <TR hover className="border-b-0">
                    <TD>
                      <div className="font-mono text-xs">{d.eventType}</div>
                      <div title={d.eventId} className="max-w-[14rem] truncate font-mono text-[10px] text-[var(--color-muted-fg)]">
                        {d.eventId}
                      </div>
                    </TD>
                    <TD>
                      <Badge tone={STATUS_TONE[d.status]} dot>
                        {d.status}
                        {d.responseStatus ? ` · ${d.responseStatus}` : ''}
                      </Badge>
                      {d.error && (
                        <div title={d.error} className="mt-1 max-w-[18rem] truncate text-[10px] text-[var(--color-muted-fg)]">
                          {d.error}
                        </div>
                      )}
                    </TD>
                    <TD className="text-xs">{d.attempts}</TD>
                    <TD muted className="text-xs">
                      {formatDateTime(d.createdAt)}
                    </TD>
                    <TD align="right">
                      {d.status !== 'SUCCEEDED' && (
                        <ActionForm action={retryDelivery.bind(null, id, endpointId, d.id, view)} className="inline">
                          <SubmitButton
                            pendingLabel="Queuing…"
                            className="inline-block py-1.5 text-xs font-medium text-[var(--color-primary)] hover:underline disabled:opacity-60"
                          >
                            Retry
                          </SubmitButton>
                        </ActionForm>
                      )}
                    </TD>
                  </TR>
                  {/* A native <details> keeps this a server component with no client JS. */}
                  <TR className="!bg-transparent">
                    <TD colSpan={5} className="!py-0">
                      <details className="group pb-3">
                        <summary className="cursor-pointer list-none text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]">
                          <Icon name="chevron-down" size={14} className="inline-block -rotate-90 align-[-2px] transition-transform group-open:rotate-0" />{' '}
                          Payload &amp; response
                        </summary>
                        <div className="mt-2 space-y-3 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-3">
                          <DeliveryDetail delivery={d} />
                        </div>
                      </details>
                    </TD>
                  </TR>
                </React.Fragment>
              ))}
            </TBody>
          </Table>
        )}
        <Pager
          basePath={basePath}
          offset={offset}
          pageSize={pageSize}
          count={deliveries.length}
          hasMore={deliveryPage.page.hasMore}
          {...(status ? { extraParams: { status } } : {})}
        />
      </section>
    </div>
  );
}
