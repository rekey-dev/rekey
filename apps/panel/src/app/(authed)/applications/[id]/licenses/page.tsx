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
  keyPrefix: string;
  expiresAt: string | null;
  seatsAllowed: number | null;
  createdAt: string;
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
}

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

  if (!endUserId) refuse('missing');
  if (kind === 'TIMED' && !expiresAt) refuse('LICENSE_EXPIRES_AT_REQUIRED');
  if (kind === 'SEATS' && !seatsAllowed) refuse('LICENSE_SEATS_REQUIRED');

  let result: IssueResp;
  try {
    result = await api<IssueResp>({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/licenses`,
      body: {
        endUserId,
        kind,
        ...(expiresAt && { expiresAt: new Date(expiresAt).toISOString() }),
        ...(seatsAllowed && { seatsAllowed }),
      },
    });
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
  return {
    secret: {
      title: 'New licence key',
      value: result.rawKey,
      notes: ["The customer's software validates it with POST /api/v1/licenses/verify."],
    },
  };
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
  deviceId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  releasedAt: string | null;
}

const ERR: Record<string, string> = {
  missing: 'Pick a customer.',
  END_USER_NOT_FOUND: 'That customer does not belong to this product.',
  LICENSE_EXPIRES_AT_REQUIRED: 'A timed licence needs an end date.',
  LICENSE_SEATS_REQUIRED: 'A seats licence needs the number of seats.',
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
  const customer = typeof sp.customer === 'string' && sp.customer !== '' ? sp.customer : null;
  const listPath = `/applications/${id}/licenses${customer ? `?customer=${encodeURIComponent(customer)}` : ''}`;
  const withParam = (k: string, v: string): string => `${listPath}${customer ? '&' : '?'}${k}=${encodeURIComponent(v)}`;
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

  const customerQuery = customer ? `&endUserId=${encodeURIComponent(customer)}` : '';
  const [licensePage, endUserPage, filteredCustomer] = await Promise.all([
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
        count={`(${licenses.length})`}
        description={LICENCES_DESCRIPTION}
        action={
          <Modal
            modalKey="newLicense"
            title="Issue a licence"
            description="Give a customer a licence key. They need the key to activate your software, and you see it exactly once, after you issue it."
            trigger="+ Issue licence"
          >
            {endUsers.length === 0 ? (
              <p className="text-sm text-[var(--color-muted-fg)]">
                No customers yet. Someone has to sign up through your software first.
              </p>
            ) : (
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
                <Field label="Customer" hint="Only customers of this product can hold its licences.">
                  <select name="endUserId" required defaultValue={draft.endUserId} autoFocus className={inputCls}>
                    <option value="" disabled>
                      Select a customer…
                    </option>
                    {endUsers.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.email}
                      </option>
                    ))}
                  </select>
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
                <SubmitButton pendingLabel="Issuing licence…">Issue licence</SubmitButton>
              </RevealActionForm>
            )}
          </Modal>
        }
      />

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

      {licenses.length === 0 ? (
        <EmptyState
          icon={<Icon name="key" size={24} />}
          title={customer ? 'This customer has no licences' : 'No licences issued yet'}
          description={
            <>
              Issue a licence to give a customer a key. Your software checks it with
              <code className="mx-1 font-mono">POST /api/v1/licenses/verify</code>.
            </>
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
              <TH>Seats</TH>
              <TH>Status</TH>
              <TH>Computers</TH>
              <TH align="right"> </TH>
            </TR>
          </THead>
          <TBody>
            {licenses.map((l) => {
              const user = endUsers.find((u) => u.id === l.endUserId);
              const status = LICENSE_STATUS[l.status];
              return (
                <TR key={l.id} hover>
                  <TD className="max-w-[14rem] truncate">
                    <RowLink href={`/applications/${id}/end-users/${l.endUserId}`}>{user?.email ?? l.endUserId}</RowLink>
                  </TD>
                  <TD mono>{l.keyPrefix}…</TD>
                  <TD className="text-xs">{LICENSE_KIND[l.kind]}</TD>
                  <TD muted className="text-xs">
                    {l.expiresAt ? formatDate(l.expiresAt) : '—'}
                  </TD>
                  <TD muted className="text-xs">{l.seatsAllowed ?? '—'}</TD>
                  <TD>
                    <Badge tone={status.tone} dot>{status.label}</Badge>
                  </TD>
                  <TD>
                    <a
                      href={openActivations === l.id ? listPath : withParam('activations', l.id)}
                      className="whitespace-nowrap text-xs font-medium text-[var(--color-primary)] hover:underline"
                    >
                      {openActivations === l.id ? 'Hide computers' : 'Show computers'}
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
            <Table minWidth="min-w-[40rem]">
              <THead>
                <TR>
                  <TH>Computer</TH>
                  <TH>Status</TH>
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
                            triggerClassName="inline-block py-1.5 text-xs font-medium text-[var(--color-primary)] hover:underline"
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
    </div>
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
