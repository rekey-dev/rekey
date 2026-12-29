import { KNOWN_WEBHOOK_EVENTS } from '@rekey.dev/shared-types';
import * as React from 'react';
import Link from '@/components/Link';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { errorQuery, readErrorFlash, api, PanelApiError } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { Modal } from '@/components/Modal';
import { ApiErrorText } from '@/components/api-error';
import { ConfirmButton } from '@/components/ConfirmButton';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm, type RevealResult } from '@/components/RevealActionForm';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { SubmitButton } from '@/components/SubmitButton';
import { MoreOptions } from '@/components/MoreOptions';
import { SavedBanner } from '@/components/SavedBanner';
import { SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Badge } from '@/components/Badge';
import { EmptyState, EmptyStateCreate } from '@/components/EmptyState';
import { Banner } from '@/components/Banner';
import { Icon } from '@/components/Icon';

interface EndpointRow {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: string;
}

/**
 * Every event an endpoint can subscribe to, DERIVED from the shared registry.
 *
 * This used to be a hand-maintained copy, and it had silently fallen five
 * events behind: `user.erased` and all three `dunning.*` had shipped in the API
 * and were unreachable here, so an operator could not subscribe to them from
 * the only UI that creates endpoints. The API would happily have accepted them.
 *
 * Deriving it is the same fix applied to the API's own registry: a list that
 * must mirror another list will drift, and the way to stop that is to stop
 * having two lists rather than to check them against each other.
 */
const ALL_EVENTS: readonly string[] = KNOWN_WEBHOOK_EVENTS;

/**
 * Per-endpoint delivery health over the last 24 hours.
 *
 * An endpoint with 12 of 12 deliveries failing rendered "● Enabled" in green,
 * pixel-identical to a working one, "enabled" is a config flag, and the list
 * was showing configuration where the operator needed behaviour. Finding the
 * dead one meant opening Details on every endpoint in turn.
 *
 * There is no tenant-side aggregate to read. `/admin/metrics/webhook-endpoint-
 * health` computes exactly this, but it is `requireSuperAdmin` and
 * deployment-wide, so an operator cannot call it. The only tenant source is
 * `GET .../webhooks/:endpointId/deliveries`, which has no time window. So the
 * panel fans out one request per endpoint for its newest 50 rows, bounded by
 * the endpoint count, not by volume, and counts the rows inside the window.
 *
 * The 50-row cap is a real limit and the UI does not hide it: when the page is
 * saturated AND its oldest row is still inside 24h, the counts are a floor and
 * the cell says so.
 */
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
}

interface EndpointHealth {
  succeeded: number;
  failed: number;
  pending: number;
  total: number;
  /** True when the fetched page couldn't cover the whole 24h window. */
  truncated: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function endpointHealth(
  applicationId: string,
  endpointId: string,
): Promise<EndpointHealth | null> {
  const delivered = await api<Page<DeliveryRow>>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/webhooks/${encodeURIComponent(endpointId)}/deliveries`,
  }).catch(() => null);
  if (delivered === null) return null;
  const rows = delivered.items;

  const cutoff = Date.now() - DAY_MS;
  const recent = rows.filter((r) => new Date(r.createdAt).getTime() >= cutoff);
  const oldest = rows[rows.length - 1];
  // Rows we did not fetch, and the oldest one we did is still inside the
  // window, so the 24h counts below are a floor, not a total. `page.hasMore`
  // is the API's answer; this used to mirror the route's page size by hand.
  const truncated =
    delivered.page.hasMore &&
    oldest !== undefined &&
    new Date(oldest.createdAt).getTime() >= cutoff;

  return {
    succeeded: recent.filter((r) => r.status === 'SUCCEEDED').length,
    failed: recent.filter((r) => r.status === 'FAILED').length,
    pending: recent.filter((r) => r.status === 'PENDING').length,
    total: recent.length,
    truncated,
  };
}

/**
 * Colour by how bad it is, not by whether anything failed at all: a single
 * failure among fifty is noise, everything failing is an outage. Thresholds
 * match how the super-admin dashboard reads its own success rate.
 */
function HealthCell({ health }: { health: EndpointHealth | null }): React.JSX.Element {
  if (health === null) {
    return <span className="text-xs text-[var(--color-muted-fg)]">Unknown</span>;
  }
  if (health.total === 0) {
    return <span className="text-xs text-[var(--color-muted-fg)]">No deliveries</span>;
  }
  const failRate = health.failed / health.total;
  const tone = failRate === 0 ? 'success' : failRate >= 0.5 ? 'danger' : 'warning';
  const suffix = health.truncated ? '+' : '';
  return (
    <span
      className="inline-flex flex-col items-start gap-0.5"
      title={
        `Last 24h: ${health.succeeded} succeeded, ${health.failed} failed, ${health.pending} pending.` +
        (health.truncated
          ? ' Counted from the most recent 50 attempts, which do not reach back a full 24 hours, so the real totals are higher.'
          : '')
      }
    >
      {health.failed === 0 && health.succeeded === 0 ? (
        // Nothing has arrived yet: every attempt is still waiting or retrying.
        <Badge tone="neutral">None delivered yet</Badge>
      ) : health.failed === 0 ? (
        <Badge tone="success">
          {health.succeeded}
          {suffix} delivered
        </Badge>
      ) : (
        <Badge tone={tone} dot>
          {health.failed}/{health.total}
          {suffix} failed
        </Badge>
      )}
      {health.pending > 0 && (
        <span className="text-[10px] text-[var(--color-muted-fg)]">
          {health.pending} waiting or retrying
        </span>
      )}
    </span>
  );
}

const ERR: Record<string, string> = {
  missing: 'A URL and at least one event are required.',
  WEBHOOK_URL_UNSAFE:
    'That URL is not allowed. Use a public https:// URL. Private addresses are blocked unless the server sets WEBHOOK_ALLOW_PRIVATE_TARGETS=true; a development server also accepts http://localhost.',
  URL_NOT_HTTPS: 'That URL is plain http. This deployment only delivers to https:// URLs.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can manage webhook endpoints.',
  APPLICATION_NOT_FOUND: 'Product not found.',
};

// No action here pairs revalidatePath with redirect: that pairing is what
// blanked this page after an endpoint was added (reasoning in
// `(authed)/layout.tsx`). Creating one revalidates and returns its secret.

async function createEndpoint(applicationId: string, formData: FormData): Promise<RevealResult> {
  'use server';
  const url = String(formData.get('url') ?? '').trim();
  const events = formData.getAll('events').map(String).filter(Boolean);
  const wildcard = String(formData.get('wildcard') ?? '');
  const selected = wildcard ? ['*'] : events.length > 0 ? events : [];
  // Round-trip the URL so a rejected submit doesn't blank what was typed,
  // the operator can fix a typo instead of re-pasting the whole endpoint.
  const keep = url ? `&url=${encodeURIComponent(url)}` : '';
  if (!url || selected.length === 0) {
    redirect(`/applications/${applicationId}/webhooks?error=missing&newWebhook=1${keep}`);
  }
  let secret: string;
  try {
    const result = await api<{ id: string; secret: string }>({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/webhooks`,
      body: { url, events: selected },
    });
    secret = result.secret;
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(
        `/applications/${applicationId}/webhooks?${await errorQuery(err, { newWebhook: '1' })}${keep}`,
      );
    }
    throw err;
  }
  // The signing secret goes back in this action's response, to the dialog
  // `RevealActionForm` opens. Never a URL, never a cookie.
  revalidatePath(`/applications/${applicationId}/webhooks`);
  return {
    secret: {
      title: 'Webhook signing secret',
      value: secret,
      flag: 'webhook_created',
      notes: [
        `Deliveries to ${url} are signed with it. Use it to verify the X-Rekey-Signature header in your handler.`,
        'Lost it? Rotate the secret from the endpoint detail page.',
      ],
    },
  };
}

async function deleteEndpoint(applicationId: string, endpointId: string): Promise<void> {
  'use server';
  await api({
    method: 'DELETE',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/webhooks/${encodeURIComponent(endpointId)}`,
  });
  redirect(`/applications/${applicationId}/webhooks?removed=1`);
}

async function toggleEndpoint(applicationId: string, endpointId: string, enabled: boolean): Promise<void> {
  'use server';
  await api({
    method: 'PATCH',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/webhooks/${encodeURIComponent(endpointId)}`,
    body: { enabled },
  });
  redirect(`/applications/${applicationId}/webhooks?toggled=1`);
}

export default async function WebhooksPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const removed = typeof sp.removed === 'string';
  const toggled = typeof sp.toggled === 'string';
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  // The API's own message and fix for this failure, left by `errorQuery`
  // in a short-lived httpOnly cookie. Not in the URL: a query parameter is
  // written by whoever composes the link, and this text renders inside the
  // panel's own error banner.
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  // `createEndpoint` fails back with `?error=…&newWebhook=1`, and that flag
  // reopens the Add-endpoint modal on top of the page. A page-level banner is
  // then behind the backdrop and the operator sees a blank form with no reason
  //, so route the error to whichever surface is actually visible.
  const addModalOpen = sp.newWebhook === '1';
  const lastUrl = typeof sp.url === 'string' ? sp.url : undefined;
  const { items: endpoints, httpsRequired } = await api<Page<EndpointRow> & { httpsRequired: boolean }>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/webhooks`,
  });
  // One request per endpoint, in parallel. The endpoint list is capped at 100
  // API-side and is realistically a handful.
  const healths = await Promise.all(endpoints.map((e) => endpointHealth(id, e.id)));
  const healthById = new Map(endpoints.map((e, i) => [e.id, healths[i] ?? null]));
  const failingCount = healths.filter((h) => h !== null && h.failed > 0).length;

  return (
    <div className="space-y-5">
      <SectionHeader
        title="Webhooks"
        description={
          <>
            Rekey sends a signed POST to your server when something happens, such as a sign-up or
            a payment. A delivery that fails is retried up to 5 more times over about 5 hours.
          </>
        }
        action={
        <Modal
          trigger="+ Add endpoint"
          title="Add webhook endpoint"
          description="Rekey sends a signed POST to this URL for each event the endpoint subscribes to."
          modalKey="newWebhook"
        >
          <RevealActionForm action={createEndpoint.bind(null, id)} clearParams={['url']} className="space-y-3">
            {error && addModalOpen && (
              <WhileUrlHas param="error">
                <Banner tone="error"><ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." /></Banner>
              </WhileUrlHas>
            )}
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">URL</span>
              <input
                type="url"
                name="url"
                required
                defaultValue={lastUrl}
                placeholder="https://your-app.example.com/api/rekey/webhook"
                {...(httpsRequired && {
                  pattern: 'https://.+',
                  title: 'The URL must start with https://',
                })}
                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]"
              />
              {httpsRequired && (
                <span className="block text-xs text-[var(--color-muted-fg)]">
                  Must start with https://. Events carry your customers&apos; data, so this deployment
                  does not send them over plain http.
                </span>
              )}
            </label>
            <MoreOptions
              form="webhook-create"
              summary="Which events"
              mustOpen={addModalOpen && error === 'missing'}
            >
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Events</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="wildcard" value="1" defaultChecked />
                  <span>Subscribe to all events (recommended for new endpoints)</span>
                </label>
                <div className="rounded-md border border-[var(--color-border)] px-3 py-2">
                  <p className="text-xs text-[var(--color-muted-fg)]">Or pick specific events…</p>
                  <div className="grid grid-cols-2 gap-1 mt-2">
                    {ALL_EVENTS.map((e) => (
                      <label key={e} className="flex items-center gap-2 text-xs font-mono">
                        <input type="checkbox" name="events" value={e} />
                        <span>{e}</span>
                      </label>
                    ))}
                  </div>
                  <p className="text-xs text-[var(--color-muted-fg)] mt-2">
                    Untick the wildcard checkbox above to use this list. Otherwise it's ignored.
                  </p>
                </div>
              </fieldset>
            </MoreOptions>
            <SubmitButton pendingLabel="Creating endpoint…">Create endpoint</SubmitButton>
          </RevealActionForm>
        </Modal>
        }
      />

      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--color-muted-fg)]">
        <a
          className="underline underline-offset-2 hover:text-[var(--color-fg)]"
          href="https://rekey.dev/docs/webhooks"
          target="_blank"
          rel="noopener noreferrer"
        >
          Payloads and verifying <code className="font-mono">X-Rekey-Signature</code>
        </a>
        <Link href={`/applications/${id}/billing/events`} className="underline underline-offset-2 hover:text-[var(--color-fg)]">
          Incoming provider events
        </Link>
      </p>

      {(removed || toggled) && (
        <SavedBanner
          params={['removed', 'toggled']}
          message={removed ? 'Endpoint removed.' : 'Endpoint updated.'}
        />
      )}
      {error && !addModalOpen && (
        <WhileUrlHas param="error">
          <Banner tone="error">
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} fallback="Something went wrong. Please try again." />
          </Banner>
        </WhileUrlHas>
      )}

      {failingCount > 0 && (
        <Banner tone="warning">
          {failingCount === 1
            ? 'One endpoint has failed deliveries in the last 24 hours.'
            : `${failingCount} endpoints have failed deliveries in the last 24 hours.`}{' '}
          Open Details to see the payload and the response your server returned.
        </Banner>
      )}

      {endpoints.length === 0 ? (
        <EmptyState
          icon={<Icon name="webhook" size={24} />}
          title="No webhook endpoints yet"
          description="Add an endpoint to receive customer, billing and device events on your server."
          action={<EmptyStateCreate modalKey="newWebhook">Add endpoint</EmptyStateCreate>}
        />
      ) : (
        <Table minWidth="min-w-[44rem]">
          <THead>
            <TR>
              <TH>URL</TH>
              <TH>Events</TH>
              <TH>Status</TH>
              <TH>Last 24h</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {endpoints.map((e) => (
              <TR key={e.id} hover>
                <TD mono className="max-w-[24rem] truncate" title={e.url}>
                  {e.url}
                  {httpsRequired && e.url.startsWith('http://') && (
                    <span className="ml-2 font-sans">
                      <Badge tone="danger">Not delivering: plain http</Badge>
                    </span>
                  )}
                </TD>
                <TD className="text-xs">
                  {e.events.includes('*') ? (
                    <span className="text-[var(--color-muted-fg)]">All events</span>
                  ) : (
                    <span>{e.events.length} event{e.events.length === 1 ? '' : 's'}</span>
                  )}
                </TD>
                <TD>
                  <Badge tone={e.enabled ? 'success' : 'neutral'} dot>
                    {e.enabled ? 'On' : 'Off'}
                  </Badge>
                </TD>
                <TD>
                  <HealthCell health={healthById.get(e.id) ?? null} />
                </TD>
                <TD align="right">
                  <div className="flex items-center justify-end gap-3">
                    <Link
                      href={`/applications/${id}/webhooks/${e.id}`}
                      className="inline-block py-1.5 text-xs font-medium text-[var(--color-fg)] hover:underline"
                    >
                      Details
                    </Link>
                    <ActionForm action={toggleEndpoint.bind(null, id, e.id, !e.enabled)} className="inline">
                      <SubmitButton
                        pendingLabel={e.enabled ? 'Turning off…' : 'Turning on…'}
                        className="inline-block py-1.5 text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] hover:underline disabled:opacity-60"
                      >
                        {e.enabled ? 'Turn off' : 'Turn on'}
                      </SubmitButton>
                    </ActionForm>
                    <ActionForm action={deleteEndpoint.bind(null, id, e.id)} className="inline">
                      <ConfirmButton title="Delete webhook endpoint?" confirm="Delete this webhook endpoint? Pending deliveries are cancelled and its delivery history is deleted.">
                        Delete
                      </ConfirmButton>
                    </ActionForm>
                  </div>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
    </div>
  );
}
