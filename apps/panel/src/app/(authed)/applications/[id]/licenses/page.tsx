import * as React from 'react';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { errorQuery, readErrorFlash, api, PanelApiError, getApplication, unlessBusy } from '@/lib/api';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { ApiErrorText } from '@/components/api-error';
import { Modal } from '@/components/Modal';
import { ConfirmButton } from '@/components/ConfirmButton';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm, type RevealResult } from '@/components/RevealActionForm';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { SubmitButton } from '@/components/SubmitButton';
import { formatDate } from '@/lib/date';
import { systemName } from '@/lib/system-name';
import { CopyButton } from '@/components/CopyButton';
import { Pager, readPageSize } from '@/components/Pager';
import type { Page } from '@/lib/paginate';
import { SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD, RowLink } from '@/components/Table';
import { Badge, type BadgeTone } from '@/components/Badge';
import { EmptyState, EmptyStateCreate } from '@/components/EmptyState';
import { Banner } from '@/components/Banner';
import { plural } from '@/lib/format';
import Link from '@/components/Link';
import { Icon } from '@/components/Icon';
import { releaseActivation } from './seat-actions';
import { LICENCE_ISSUE_QUERY_KEYS, licenceIssueRefusalParams, readLicenceIssueDraft } from '@/lib/licence-grant-form';

/**
 * How many computers a licence is on, against how many it allows.
 *
 * @example
 * computersInUseLabel(1, 2); // '1 of 2 in use'
 * computersInUseLabel(0, null); // 'None yet'
 */
function computersInUseLabel(inUse: number, allowed: number | null): string {
  if (allowed !== null) return `${inUse} of ${allowed} in use`;
  return inUse === 0 ? 'None yet' : `${inUse} in use`;
}

const LICENSE_STATUS: Record<LicenseRow['status'], { tone: BadgeTone; label: string }> = {
  ACTIVE: { tone: 'success', label: 'active' },
  REVOKED: { tone: 'danger', label: 'revoked' },
  EXPIRED: { tone: 'neutral', label: 'expired' },
};

const LICENSE_KIND: Record<LicenseRow['kind'], string> = {
  PERPETUAL: 'Perpetual',
  TIMED: 'Timed',
  SEATS: 'Seats',
};

interface LicenseRow {
  id: string;
  endUserId: string;
  kind: 'PERPETUAL' | 'TIMED' | 'SEATS';
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  subscriptionEnded?: boolean;
  updatesUntil?: string | null;
  keyPrefix: string;
  expiresAt: string | null;
  seatsAllowed: number | null;
  batchId: string | null;
  batchLabel: string | null;
  createdAt: string;
  /** Computers holding a seat now. */
  computersInUse?: number;
  holderEmail?: string | null;
}

interface EndUserRow {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
}

interface IssueResp {
  license: LicenseRow;
  rawKey: string;
  email?: 'sent' | 'no_email_delivery' | 'not_sent';
}

interface BatchResp {
  batchId: string;
  licenses: IssueResp[];
}

const BATCH_MAX = 500;

async function issueLicense(applicationId: string, customer: string | null, formData: FormData): Promise<RevealResult> {
  'use server';
  const endUserId = String(formData.get('endUserId') ?? '').trim();
  const kind = String(formData.get('kind') ?? 'PERPETUAL') as 'PERPETUAL' | 'TIMED' | 'SEATS';
  const expiresAt = String(formData.get('expiresAt') ?? '').trim() || undefined;
  const seatsRaw = String(formData.get('seatsAllowed') ?? '').trim();
  const seatsAllowed = seatsRaw ? Number(seatsRaw) : undefined;
  const kept = licenceIssueRefusalParams({ endUserId, kind, expiresAt: expiresAt ?? '', seatsAllowed: seatsRaw }, customer);
  const refuse = (error: string): never =>
    redirect(`/applications/${applicationId}/licenses?${new URLSearchParams({ error, ...kept }).toString()}`);

  const count = Math.floor(Number(String(formData.get('count') ?? '1').trim() || '1'));
  const label = String(formData.get('label') ?? '').trim().slice(0, 120);

  const newEmail = String(formData.get('newCustomerEmail') ?? '').trim();
  if (!endUserId && !newEmail) refuse('missing');
  if (kind === 'TIMED' && !expiresAt) refuse('LICENSE_EXPIRES_AT_REQUIRED');
  if (kind === 'SEATS' && !seatsAllowed) refuse('LICENSE_SEATS_REQUIRED');
  if (!Number.isFinite(count) || count < 1 || count > BATCH_MAX) refuse('count');

  let holderId = endUserId;
  if (!holderId) {
    try {
      holderId = (
        await api<{ id: string }>({
          method: 'POST',
          path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users`,
          body: { email: newEmail },
        })
      ).id;
    } catch (err) {
      if (!(err instanceof PanelApiError)) throw err;
      // The list above offers the first hundred customers. An address that is
      // already a customer is that customer, wherever they are in the list.
      const existing =
        err.code === 'EMAIL_ALREADY_EXISTS'
          ? await api<Page<EndUserRow>>({
              method: 'GET',
              path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/end-users?limit=20&search=${encodeURIComponent(newEmail)}`,
            })
              .then((found) => found.items.find((u) => u.email.toLowerCase() === newEmail.toLowerCase()))
              .catch(() => undefined)
          : undefined;
      if (!existing) redirect(`/applications/${applicationId}/licenses?${await errorQuery(err, kept)}`);
      holderId = existing.id;
    }
  }
  const body = {
    endUserId: holderId,
    kind,
    ...(expiresAt && { expiresAt: endOfDay(expiresAt) }),
    ...(seatsAllowed && { seatsAllowed }),
  };
  const emailKey = formData.get('emailKey') === 'on';
  let result: IssueResp;
  let batch: BatchResp | null = null;
  try {
    if (count > 1) {
      batch = await api<BatchResp>({
        method: 'POST',
        path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses/batch`,
        body: { ...body, count, ...(label && { label }) },
      });
      result = batch.licenses[0]!;
    } else {
      result = await api<IssueResp>({
        method: 'POST',
        path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses`,
        body: { ...body, ...(emailKey && { emailKey: true }) },
      });
    }
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/licenses?${await errorQuery(err, kept)}`);
    }
    throw err;
  }
  // The key goes back in this action's response, to the dialog
  // `RevealActionForm` opens: never a URL (history, Referer, access logs),
  // never a cookie. Revalidating puts the new licence in the table behind it.
  revalidatePath(`/applications/${applicationId}/licenses`);
  if (batch) {
    const rows = batch.licenses.map((l) =>
      [l.rawKey, l.license.id, LICENSE_KIND[l.license.kind], l.license.seatsAllowed ?? '', l.license.expiresAt ?? ''].join(','),
    );
    return {
      secret: {
        title: `${batch.licenses.length} new licence keys`,
        value: batch.licenses.map((l) => l.rawKey).join('\n'),
        notes: [
          'One key per line. Each key is its own licence: hand them out one per buyer.',
          `Find these later under "${label || 'Batch'}" in the list, where you can also revoke them together.`,
        ],
        download: {
          filename: `licence-keys-${batch.batchId}.csv`,
          content: ['key,licence_id,kind,seats,ends', ...rows].join('\n') + '\n',
          label: 'Download as CSV',
        },
      },
    };
  }
  return {
    secret: {
      title: 'New licence key',
      value: result.rawKey,
      notes: [
        ...(result.email === 'sent' ? ['Emailed to the customer as well.'] : []),
        ...(result.email === 'no_email_delivery'
          ? ['Not emailed: this server has no email delivery set up. Send the key to the customer yourself.']
          : []),
        ...(result.email === 'not_sent'
          ? ['Not emailed: the email is switched off or the address cannot be mailed. Send the key to the customer yourself.']
          : []),
        "The customer's software validates it with POST /api/v1/licenses/verify.",
      ],
    },
  };
}

async function revokeBatch(applicationId: string, batchId: string): Promise<void> {
  'use server';
  await api({
    method: 'POST',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses/batch/${encodeURIComponent(batchId)}/revoke`,
  });
  redirect(`/applications/${applicationId}/licenses?batch=${encodeURIComponent(batchId)}`);
}

/** A licence that "ends on" a day works through the whole of that day. */
function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59.999Z`).toISOString();
}

async function changeLicence(
  applicationId: string,
  licenseId: string,
  customer: string | null,
  formData: FormData,
): Promise<void> {
  'use server';
  const day = String(formData.get('expiresAt') ?? '').trim();
  const seatsRaw = String(formData.get('seatsAllowed') ?? '').trim();
  const noEnd = formData.get('noEnd') === 'on';
  const updatesDay = String(formData.get('updatesUntil') ?? '').trim();
  const hadUpdatesEnd = formData.get('hadUpdatesEnd') === '1';
  const back = new URLSearchParams({ activations: licenseId, ...(customer && { customer }) });
  const body = {
    ...(noEnd ? { expiresAt: null } : day && { expiresAt: endOfDay(day) }),
    ...(seatsRaw && { seatsAllowed: Number.parseInt(seatsRaw, 10) }),
    // An emptied date on a licence that had one means every version again.
    ...(updatesDay ? { updatesUntil: endOfDay(updatesDay) } : hadUpdatesEnd && { updatesUntil: null }),
  };
  if (Object.keys(body).length > 0) {
    try {
      await api({
        method: 'PATCH',
        path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses/${encodeURIComponent(licenseId)}`,
        body,
      });
    } catch (err) {
      if (err instanceof PanelApiError) {
        redirect(`/applications/${applicationId}/licenses?${await errorQuery(err, Object.fromEntries(back))}`);
      }
      throw err;
    }
    back.set('changed', '1');
  }
  redirect(`/applications/${applicationId}/licenses?${back.toString()}`);
}

async function revokeLicense(applicationId: string, licenseId: string, customer: string | null): Promise<void> {
  'use server';
  await api({
    method: 'DELETE',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses/${encodeURIComponent(licenseId)}`,
  });
  redirect(`/applications/${applicationId}/licenses${customer ? `?customer=${encodeURIComponent(customer)}` : ''}`);
}

/**
 * One computer's hold on a licence seat. Distinct from a sign-in device: it is
 * keyed by `machineFingerprint`, capped by `seatsAllowed`, and created by key
 * verification rather than by sign-in. The two pools do not interact.
 */
interface ActivationRow {
  id: string;
  licenseId: string;
  machineFingerprint: string;
  label: string | null;
  appVersion?: string | null;
  os?: string | null;
  deviceId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  releasedAt: string | null;
}

/** One computer's free trial, started by the software with no account. */
interface TrialRow {
  id: string;
  planSlug: string;
  machineFingerprint: string;
  label: string | null;
  startedAt: string;
  expiresAt: string;
}

const TRIALS_SHOWN = 25;

const ERR: Record<string, string> = {
  missing: 'Pick a customer, or enter a new customer’s email.',
  EMAIL_ALREADY_EXISTS: 'That email already belongs to a customer. Pick them from the list.',
  VALIDATION_ERROR: 'Check the email address.',
  END_USER_NOT_FOUND: 'That customer does not belong to this product.',
  LICENSE_EXPIRES_AT_REQUIRED: 'A timed licence needs an end date.',
  LICENSE_SEATS_REQUIRED: 'A seats licence needs the number of seats.',
  count: `Issue between 1 and ${BATCH_MAX} licences at a time.`,
  LICENSE_REVOKED: 'A revoked licence cannot be changed. Issue a new one instead.',
  LICENSE_SEATS_NOT_APPLICABLE: 'Only a Seats licence has a number of seats.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can issue licences.',
};

/** What the section is, said where it is reached both from the nav and from a customer's page. */
const LICENCES_DESCRIPTION =
  "Licence keys issued to your customers, and the computers using them. Free a seat from a licence's computers when a customer moves to a new computer. Sign-in devices are listed on each customer's Devices tab.";

function holdingSeatCount(activations: readonly { releasedAt: string | null }[]): number {
  return activations.filter((a) => a.releasedAt === null).length;
}

export default async function LicensesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  // The API's own message and fix for this failure, left by `errorQuery`
  // in a short-lived httpOnly cookie. Not in the URL: a query parameter is
  // written by whoever composes the link, and this text renders inside the
  // panel's own error banner.
  const { detail: errorDetail, fix: errorFix } = await readErrorFlash(error);
  const PAGE_SIZE = readPageSize(sp);
  const offset = typeof sp.offset === 'string' ? Math.max(0, parseInt(sp.offset, 10) || 0) : 0;
  // Which licence's activations to expand, if any. A query parameter rather
  // than a modal per row: the activations of ONE licence are wanted at a time,
  // and rendering a modal for every row would fetch every row's activations on
  // page load.
  const openActivations = typeof sp.activations === 'string' ? sp.activations : undefined;
  const releasedOk = sp.released === '1';
  const changedOk = sp.changed === '1';
  const customer = typeof sp.customer === 'string' && sp.customer !== '' ? sp.customer : null;
  const batch = typeof sp.batch === 'string' && /^[\w-]{1,64}$/.test(sp.batch) ? sp.batch : null;
  const search = typeof sp.q === 'string' ? sp.q.trim().slice(0, 254) : '';
  const filter = customer
    ? `customer=${encodeURIComponent(customer)}`
    : batch
      ? `batch=${encodeURIComponent(batch)}`
      : search
        ? `q=${encodeURIComponent(search)}`
        : '';
  const listPath = `/applications/${id}/licenses${filter ? `?${filter}` : ''}`;
  const withParam = (k: string, v: string): string => `${listPath}${filter ? '&' : '?'}${k}=${encodeURIComponent(v)}`;
  const draft = readLicenceIssueDraft(sp, customer);

  // Billing master switch off → point at the switch instead of an empty table.
  const app = await getApplication(id);
  if (!app.billingConfig.enabled) {
    return (
      <div className="space-y-5">
        <SectionHeader title="Licences" description={LICENCES_DESCRIPTION} />
        <BillingDisabledState applicationId={id} />
      </div>
    );
  }

  const customerQuery = customer
    ? `&endUserId=${encodeURIComponent(customer)}`
    : batch
      ? `&batchId=${encodeURIComponent(batch)}`
      : search
        ? `&search=${encodeURIComponent(search)}`
        : '';
  const [licensePage, endUserPage, filteredCustomer, trials] = await Promise.all([
    api<Page<LicenseRow>>({ method: 'GET', path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/licenses?limit=${PAGE_SIZE}&offset=${offset}${customerQuery}` }),
    // Customer picker for the issue-licence modal, one window, never paged.
    api<Page<EndUserRow>>({ method: 'GET', path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/end-users?limit=100` }),
    customer
      ? api<{ endUser: EndUserRow }>({
          method: 'GET',
          path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/end-users/${encodeURIComponent(customer)}`,
          interruptOnAccessError: false,
        })
          .then((r) => r.endUser)
          .catch(unlessBusy(() => null))
      : Promise.resolve(null),
    filter || offset > 0
      ? undefined
      : api<Page<TrialRow>>({
          method: 'GET',
          path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/license-trials?limit=${TRIALS_SHOWN}`,
        }).catch(unlessBusy(() => null)),
  ]);
  const { items: licenses, page } = licensePage;
  const endUsers = filteredCustomer && !endUserPage.items.some((u) => u.id === filteredCustomer.id)
    ? [...endUserPage.items, filteredCustomer]
    : endUserPage.items;

  // Only for the expanded licence, and only when it is on the page in front of
  // us, an id from the querystring is user input, and the API would 404 a
  // foreign one anyway, but there is no reason to ask.
  const expanded = openActivations ? licenses.find((l) => l.id === openActivations) : undefined;
  const activations = expanded
    ? await api<Page<ActivationRow>>({
        method: 'GET',
        path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/licenses/${encodeURIComponent(expanded.id)}/activations?limit=100`,
      }).catch(() => null)
    : null;

  return (
    <div className="space-y-5">
      <SectionHeader
        title="Licences"
        count={`(${page.total})`}
        description={LICENCES_DESCRIPTION}
        action={
          <Modal
            modalKey="newLicense"
            title="Issue a licence"
            description="Give a customer a licence key. They need the key to activate your software, and you see it exactly once, after you issue it."
            trigger="+ Issue licence"
          >
            {(
              <RevealActionForm
                key={JSON.stringify(draft)}
                action={issueLicense.bind(null, id, customer)}
                clearParams={LICENCE_ISSUE_QUERY_KEYS}
                className="space-y-3"
              >
                {error && (
                  <WhileUrlHas param="error">
                    <Banner tone="error">
                      <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
                    </Banner>
                  </WhileUrlHas>
                )}
                {endUsers.length > 0 && (
                  <Field label="Customer" hint="Who holds the licence.">
                    <select name="endUserId" defaultValue={draft.endUserId} autoFocus className={inputCls}>
                      <option value="">Someone else (enter their email below)</option>
                      {endUsers.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.email}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
                <Field
                  label={endUsers.length > 0 ? 'Or type a customer’s email' : 'Customer’s email'}
                  hint="An existing customer is found by this address. Anyone else is added as a customer and can set a password later to see the licence in your portal."
                >
                  <input
                    type="email"
                    name="newCustomerEmail"
                    maxLength={254}
                    placeholder="buyer@example.com"
                    autoFocus={endUsers.length === 0}
                    className={inputCls}
                  />
                </Field>
                <Field
                  label="Kind"
                  hint="Perpetual never ends. Timed ends on a date. Seats works on a set number of computers at once."
                >
                  <select name="kind" defaultValue={draft.kind} className={inputCls}>
                    <option value="PERPETUAL">Perpetual</option>
                    <option value="TIMED">Timed (ends on a date)</option>
                    <option value="SEATS">Seats (a set number of computers)</option>
                  </select>
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Ends on" hint="Needed for Timed.">
                    <input type="date" name="expiresAt" defaultValue={draft.expiresAt} className={inputCls} />
                  </Field>
                  <Field label="Seats" hint="Needed for Seats.">
                    <input type="number" name="seatsAllowed" min={1} placeholder="e.g. 5" defaultValue={draft.seatsAllowed} className={`${inputCls} font-mono`} />
                  </Field>
                </div>
                <label className="flex items-center gap-2 text-sm text-[var(--color-fg)]">
                  <input type="checkbox" name="emailKey" /> Email the key to the customer
                </label>
                <details className="rounded-md border border-[var(--color-border)] px-3 py-2">
                  <summary className="cursor-pointer text-sm font-medium">Issue several at once</summary>
                  <p className="mt-2 text-xs text-[var(--color-muted-fg)]">
                    For a reseller or a company buying for its staff. Every licence gets its own key, all held by the
                    customer above, and you get the keys as a list and a CSV file.
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <Field label="How many" hint={`Up to ${BATCH_MAX}.`}>
                      <input type="number" name="count" min={1} max={BATCH_MAX} defaultValue={1} className={`${inputCls} font-mono`} />
                    </Field>
                    <Field label="Batch name" hint="Optional. Only you see it.">
                      <input type="text" name="label" maxLength={120} placeholder="e.g. Acme reseller, March" className={inputCls} />
                    </Field>
                  </div>
                </details>
                <SubmitButton pendingLabel="Issuing licence…">Issue licence</SubmitButton>
              </RevealActionForm>
            )}
          </Modal>
        }
      />

      {!customer && !batch && (page.total > 0 || search !== '') && (
        <form method="get" role="search" className="flex flex-wrap items-center gap-2">
          <label htmlFor="licence-search" className="sr-only">
            Find a licence
          </label>
          <input
            id="licence-search"
            type="search"
            name="q"
            defaultValue={search}
            placeholder="Customer email, or a licence key"
            className={`${inputCls} max-w-sm`}
          />
          <button
            type="submit"
            className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm font-medium hover:bg-[var(--color-surface-muted)]"
          >
            Find
          </button>
          {search !== '' && (
            <Link href={`/applications/${id}/licenses`} className="text-sm text-[var(--color-muted-fg)] underline underline-offset-2 hover:text-[var(--color-fg)]">
              Show every licence
            </Link>
          )}
        </form>
      )}

      {customer && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[var(--color-muted-fg)]">
          <span>
            Showing the licences of{' '}
            {filteredCustomer ? (
              <Link href={`/applications/${id}/end-users/${filteredCustomer.id}`} className="font-medium text-[var(--color-fg)] underline underline-offset-2">
                {filteredCustomer.email}
              </Link>
            ) : (
              'one customer'
            )}
            .
          </span>
          <Link href={`/applications/${id}/licenses`} className="underline underline-offset-2 hover:text-[var(--color-fg)]">
            Show every customer
          </Link>
        </p>
      )}

      {batch && licenses.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-[var(--color-muted-fg)]">
          <span>
            Showing the {plural(page.total, 'licence')} issued together as{' '}
            <span className="font-medium text-[var(--color-fg)]">{licenses[0]!.batchLabel ?? 'one batch'}</span>.
          </span>
          <Link href={`/applications/${id}/licenses`} className="underline underline-offset-2 hover:text-[var(--color-fg)]">
            Show every licence
          </Link>
          {licenses.some((l) => l.status === 'ACTIVE') && (
            <ActionForm action={revokeBatch.bind(null, id, batch)}>
              <ConfirmButton
                title="Revoke every licence in this batch?"
                confirm="Every key in the batch that still works stops working, on every computer using it, straight away. This cannot be undone."
                confirmLabel="Revoke the batch"
              >
                Revoke the batch
              </ConfirmButton>
            </ActionForm>
          )}
        </div>
      )}

      {licenses.length === 0 ? (
        <EmptyState
          icon={<Icon name="key" size={24} />}
          title={search !== '' ? 'No licence matches that' : customer ? 'This customer has no licences' : 'No licences issued yet'}
          description={
            search !== '' ? (
              <>Search by any part of the customer’s email, or paste the key they have.</>
            ) : (
              <>
                Issue a licence to give a customer a key. Your software checks it with
                <code className="mx-1 font-mono">POST /api/v1/licenses/verify</code>.
              </>
            )
          }
          action={<EmptyStateCreate modalKey="newLicense">Issue licence</EmptyStateCreate>}
        />
      ) : (
        <Table minWidth="min-w-[48rem]">
          <THead>
            <TR>
              <TH>Customer</TH>
              <TH>Key</TH>
              <TH>Kind</TH>
              <TH>Ends</TH>
              <TH>Status</TH>
              <TH>Computers</TH>
              <TH align="right"> </TH>
            </TR>
          </THead>
          <TBody>
            {licenses.map((l) => {
              const user = endUsers.find((u) => u.id === l.endUserId);
              const status = l.subscriptionEnded ? { tone: 'neutral' as const, label: 'subscription ended' } : LICENSE_STATUS[l.status];
              return (
                <TR key={l.id} hover>
                  <TD className="max-w-[14rem] truncate">
                    <RowLink href={`/applications/${id}/end-users/${l.endUserId}`}>{l.holderEmail ?? user?.email ?? l.endUserId}</RowLink>
                  </TD>
                  <TD>
                    <span className="font-mono">{l.keyPrefix}…</span>
                    {l.batchId && !batch && (
                      <Link
                        href={`/applications/${id}/licenses?batch=${encodeURIComponent(l.batchId)}`}
                        className="ml-2 whitespace-nowrap text-xs text-[var(--color-muted-fg)] underline underline-offset-2 hover:text-[var(--color-fg)]"
                      >
                        {l.batchLabel ?? 'Batch'}
                      </Link>
                    )}
                  </TD>
                  <TD className="text-xs">{LICENSE_KIND[l.kind]}</TD>
                  <TD muted className="text-xs">
                    {l.expiresAt ? formatDate(l.expiresAt) : '—'}
                  </TD>
                  <TD>
                    <Badge tone={status.tone} dot>{status.label}</Badge>
                  </TD>
                  <TD>
                    <a
                      href={openActivations === l.id ? listPath : withParam('activations', l.id)}
                      className="whitespace-nowrap text-xs font-medium text-[var(--color-primary)] underline underline-offset-2"
                    >
                      {openActivations === l.id
                        ? 'Hide'
                        : l.status === 'ACTIVE'
                          ? computersInUseLabel(l.computersInUse ?? 0, l.seatsAllowed)
                          : 'History'}
                    </a>
                  </TD>
                  <TD align="right">
                    {l.status === 'ACTIVE' && (
                      <ActionForm action={revokeLicense.bind(null, id, l.id, customer)}>
                        <ConfirmButton
                          title={`Revoke licence ${l.keyPrefix}…?`}
                          confirm={`The key stops working on every computer using it, straight away${user ? `, for ${user.email}` : ''}. To move one computer to another, free its seat instead.`}
                          confirmLabel="Revoke licence"
                        >
                          Revoke
                        </ConfirmButton>
                      </ActionForm>
                    )}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}

      {expanded && (
        <section className="space-y-3">
          <SectionHeader
            title={`Computers using ${expanded.keyPrefix}…`}
            count={activations ? `(${holdingSeatCount(activations.items)} in use)` : undefined}
            description={
              expanded.kind === 'SEATS'
                ? `Each computer this key was activated on. ${plural(expanded.seatsAllowed ?? 0, 'seat')} in all; a freed seat does not count.`
                : 'Each computer this key was activated on. Only a Seats licence has a limit, so for this one the list is a record, not a limit.'
            }
            action={
              <a href={listPath} className="text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)] hover:underline">
                Close
              </a>
            }
          />

          {releasedOk && <Banner tone="success">Seat freed. The licence can now be activated on another computer.</Banner>}
          {changedOk && <Banner tone="success">Licence changed. The key is the same, so nothing changes for the customer.</Banner>}
          {error && (
            <Banner tone="error">
              <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
            </Banner>
          )}

          {expanded.status !== 'REVOKED' && (
            <details className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3">
              <summary className="cursor-pointer text-sm font-medium text-[var(--color-fg)]">
                {expanded.status === 'EXPIRED' ? 'Extend this licence' : 'Change the end date, seats or updates'}
              </summary>
              <ActionForm action={changeLicence.bind(null, id, expanded.id, customer)} className="mt-3 flex flex-wrap items-end gap-3">
                <Field label="Ends on" hint={expanded.expiresAt ? `Now ${formatDate(expanded.expiresAt)}.` : 'No end date now.'}>
                  <input type="date" name="expiresAt" defaultValue={expanded.expiresAt?.slice(0, 10) ?? ''} className={inputCls} />
                </Field>
                {expanded.kind === 'SEATS' && (
                  <Field label="Seats" hint="Lowering it removes no computer.">
                    <input type="number" name="seatsAllowed" min={1} defaultValue={expanded.seatsAllowed ?? ''} className={`${inputCls} font-mono`} />
                  </Field>
                )}
                {expanded.kind !== 'TIMED' && (
                  <Field label="Updates until" hint={expanded.updatesUntil ? 'Empty = every version.' : 'Every version now.'}>
                    <input type="date" name="updatesUntil" defaultValue={expanded.updatesUntil?.slice(0, 10) ?? ''} className={inputCls} />
                    {expanded.updatesUntil && <input type="hidden" name="hadUpdatesEnd" value="1" />}
                  </Field>
                )}
                {expanded.kind !== 'TIMED' && expanded.expiresAt && (
                  <label className="flex items-center gap-2 pb-2 text-sm text-[var(--color-fg)]">
                    <input type="checkbox" name="noEnd" /> Remove the end date
                  </label>
                )}
                <SubmitButton>Save</SubmitButton>
              </ActionForm>
              <p className="mt-2 text-xs text-[var(--color-muted-fg)]">
                The key stays the same. A new end date in the future makes an expired licence work again.
              </p>
            </details>
          )}

          {activations === null ? (
            <Banner tone="error">The computers using this licence could not be read. Reload to try again.</Banner>
          ) : activations.items.length === 0 ? (
            <EmptyState
              variant="inline"
              icon={<Icon name="monitor" size={24} />}
              title="No computers yet"
              description="No computer has activated this key yet. One appears here the first time your software checks the key on it."
            />
          ) : (
            <Table minWidth="min-w-[52rem]">
              <THead>
                <TR>
                  <TH>Computer</TH>
                  <TH>Status</TH>
                  <TH>App version</TH>
                  <TH>System</TH>
                  <TH>First seen</TH>
                  <TH>Last seen</TH>
                  <TH align="right"> </TH>
                </TR>
              </THead>
              <TBody>
                {activations.items.map((a) => (
                  <TR key={a.id} hover>
                    <TD>
                      <div className="font-medium text-[var(--color-fg)]">
                        {a.label ?? <span className="font-normal text-[var(--color-muted-fg)]">unlabelled</span>}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span title={a.machineFingerprint} className="font-mono text-[11px] text-[var(--color-muted-fg)]">
                          {a.machineFingerprint.length > 20 ? `${a.machineFingerprint.slice(0, 20)}…` : a.machineFingerprint}
                        </span>
                        <CopyButton value={a.machineFingerprint} label="Copy" />
                      </div>
                    </TD>
                    <TD>
                      {a.releasedAt ? (
                        <Badge tone="neutral">seat freed</Badge>
                      ) : (
                        <Badge tone="success" dot>
                          using a seat
                        </Badge>
                      )}
                    </TD>
                    <TD muted className="whitespace-nowrap text-xs">
                      {a.appVersion ?? '—'}
                    </TD>
                    <TD muted className="whitespace-nowrap text-xs">
                      {systemName(a.os) ?? '—'}
                    </TD>
                    <TD muted className="whitespace-nowrap text-xs">
                      {formatDate(a.firstSeenAt)}
                    </TD>
                    <TD muted className="whitespace-nowrap text-xs">
                      {formatDate(a.lastSeenAt)}
                    </TD>
                    <TD align="right">
                      {a.releasedAt === null && (
                        <ActionForm action={releaseActivation.bind(null, id, expanded.id, a.id, customer)}>
                          <ConfirmButton
                            variant="subtle"
                            title={a.label ? `Free the seat used by ${a.label}?` : 'Free the seat used by this computer?'}
                            confirm={`${a.label ?? 'This computer'} stops counting against the licence, so it can be activated on another computer. If it checks the licence again later, it takes a seat back only if one is free.`}
                            confirmLabel="Free this seat"
                            triggerClassName="inline-block py-1.5 text-xs font-medium text-[var(--color-primary)] underline underline-offset-2"
                          >
                            Free this seat
                          </ConfirmButton>
                        </ActionForm>
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}

          <p className="text-xs text-[var(--color-muted-fg)]">
            A computer appears here when your software checks the licence key on it. Sign-in devices are
            counted separately, on each customer&apos;s Devices tab, and freeing a seat here does not sign anyone
            out.
          </p>
        </section>
      )}

      <Pager
        basePath={`/applications/${id}/licenses`}
        offset={offset}
        pageSize={PAGE_SIZE}
        count={licenses.length}
        hasMore={page.hasMore}
        {...(customer ? { extraParams: { customer } } : {})}
      />

      {trials === null && (
        <Banner tone="error">The free trials could not be read. Reload to try again.</Banner>
      )}
      {trials && trials.items.length > 0 && <TrialsSection trials={trials} />}
    </div>
  );
}

function TrialsSection({ trials }: { trials: Page<TrialRow> }): React.JSX.Element {
  const now = Date.now();
  return (
    <section className="space-y-3">
      <SectionHeader
        title="Trials"
        count={`(${trials.page.total})`}
        description="Computers that started a free trial without an account. A trial is not a licence and uses no seat."
      />
      <Table minWidth="min-w-[36rem]">
        <THead>
          <TR>
            <TH>Computer</TH>
            <TH>Plan</TH>
            <TH>Started</TH>
            <TH>Ends</TH>
          </TR>
        </THead>
        <TBody>
          {trials.items.map((t) => (
            <TR key={t.id} hover>
              <TD>
                <div className="font-medium text-[var(--color-fg)]">
                  {t.label ?? <span className="font-normal text-[var(--color-muted-fg)]">unlabelled</span>}
                </div>
                <span title={t.machineFingerprint} className="font-mono text-[11px] text-[var(--color-muted-fg)]">
                  {t.machineFingerprint.length > 20 ? `${t.machineFingerprint.slice(0, 20)}…` : t.machineFingerprint}
                </span>
              </TD>
              <TD className="text-xs">{t.planSlug}</TD>
              <TD muted className="whitespace-nowrap text-xs">
                {formatDate(t.startedAt)}
              </TD>
              <TD muted className="whitespace-nowrap text-xs">
                {formatDate(t.expiresAt)}
                {Date.parse(t.expiresAt) <= now && ' (ended)'}
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
      {trials.page.total > trials.items.length && (
        <p className="text-xs text-[var(--color-muted-fg)]">Showing the {trials.items.length} newest.</p>
      )}
    </section>
  );
}

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-fg)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium text-[var(--color-fg)]">{label}</span>
      {children}
      {hint && <span className="block text-xs text-[var(--color-muted-fg)]">{hint}</span>}
    </label>
  );
}
