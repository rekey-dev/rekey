/**
 * A customer's machines, in the two kinds Rekey knows: computers using one of
 * their licences (licence activations, created when their software checks the
 * key) and sign-in devices (created when they sign in with device binding on).
 * The two are counted and freed separately, so this tab lists both and says
 * which is which. The owner looking for "which computers is this customer on"
 * should not have to know that the answer lives on two screens.
 *
 * A device is an opaque fingerprint the customer's client computed, compared
 * only for equality, per (product, customer, fingerprint).
 */

import * as React from 'react';
import Link from '@/components/Link';
import { errorMessage } from '@/lib/error-message';
import { FilterChips } from '@/components/FilterChips';
import { formatDateTime } from '@/lib/date';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Badge, type BadgeTone } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Modal } from '@/components/Modal';
import { Field } from '@/components/Field';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { CopyButton } from '@/components/CopyButton';
import { Pager, readOffset, readPageSize } from '@/components/Pager';
import { ApiErrorText } from '@/components/api-error';
import { getApplication, readErrorFlash } from '@/lib/api';
import { hasScope } from '@/lib/operator-scopes';
import { plural } from '@/lib/format';
import { systemName } from '@/lib/system-name';
import { blockDevice, releaseAllDevices, releaseDevice, unblockDevice } from '../actions';
import { freeCustomerSeat } from '../../../licenses/seat-actions';
import {
  getEndUserDevices,
  getEndUserLicenceSeats,
  shortFingerprint,
  type DeviceRow,
  type DeviceStatus,
  type LicenceSeat,
} from '../shared';
import { dangerButtonClass } from '@/components/Button';

const STATUS_TONE: Record<DeviceStatus, BadgeTone> = {
  ACTIVE: 'success',
  RELEASED: 'neutral',
  BLOCKED: 'danger',
};

const FILTERS: Array<{ value: '' | DeviceStatus; label: string }> = [
  { value: '', label: 'All' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'RELEASED', label: 'Released' },
  { value: 'BLOCKED', label: 'Blocked' },
];

const DEVICE_ERR: Record<string, string> = {
  DEVICE_NOT_FOUND: 'That device no longer exists for this customer.',
  DEVICE_BLOCKED: 'That device is blocked. Unblock it first, then release it.',
  APP_ACCESS_DENIED: 'This change needs Full access to this product. Ask a workspace owner or admin.',
  TENANT_ROLE_INSUFFICIENT: 'Your role cannot change devices on this product.',
};

/** What each completed action says, given how many sessions went with it. */
function resultMessage(op: string, revoked: number): string | null {
  const sessions =
    revoked === 0
      ? 'No sessions were open on it.'
      : `${revoked} session${revoked === 1 ? '' : 's'} on it ${revoked === 1 ? 'was' : 'were'} revoked.`;
  switch (op) {
    case 'release':
      return `Device released, so its slot is free again. ${sessions}`;
    case 'block':
      return `Device blocked. Sign-in from this device is refused until you unblock it. ${sessions}`;
    case 'unblock':
      return 'Device unblocked. It comes back as released: it takes a slot again on its next sign-in, and only if the limit allows.';
    // 'release-all' has its own banner: it reports three counts, not one.
    default:
      return null;
  }
}

export default async function EndUserDevicesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; euid: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, euid } = await params;
  const sp = await searchParams;

  const statusParam = typeof sp.status === 'string' ? sp.status : '';
  const status = (FILTERS.find((f) => f.value === statusParam)?.value || undefined) as
    | DeviceStatus
    | undefined;
  // `readPageSize` clamps to the sizes the Pager actually offers (10/25/100).
  // Reading `?ps=` by hand here meant clicking "25" produced a URL the Pager
  // omits `ps` from, which this then read back as a different default, so the
  // selector silently disagreed with the page it was on.
  const pageSize = readPageSize(sp);
  const offset = readOffset(sp);

  const done = typeof sp.device === 'string' ? sp.device : undefined;
  const revoked = Number(sp.revoked) > 0 ? Number(sp.revoked) : 0;
  const deviceError = typeof sp.deviceError === 'string' ? sp.deviceError : undefined;
  const seatFreed = sp.seat === 'freed';
  const seatError = typeof sp.error === 'string' ? sp.error : undefined;
  const seatErrorFlash = await readErrorFlash(seatError);

  const application = await getApplication(id);
  const canBilling = hasScope(application.access.scopes, 'billing:read');
  const [page, seats] = await Promise.all([
    getEndUserDevices(id, euid, { status, limit: pageSize, offset }),
    canBilling ? getEndUserLicenceSeats(id, euid) : Promise.resolve(null),
  ]);
  const basePath = `/applications/${id}/end-users/${euid}/devices`;
  const banner = done ? resultMessage(done, revoked) : null;
  const releasedAll =
    done === 'release-all'
      ? {
          released: Number(sp.released) || 0,
          revoked,
          blocked: Number(sp.blocked) || 0,
        }
      : null;

  return (
    <div className="space-y-8">
      {canBilling && (
        <section className="space-y-4">
          <SectionHeader
            title="Computers using a licence"
            count={seats ? `(${seats.total})` : undefined}
            description="Each computer the customer's software has activated one of their licences on. Free a seat when they move to a new computer: the licence can then be activated on the new one."
          />
          {seatFreed && <Banner tone="success">Seat freed. The licence can now be activated on another computer.</Banner>}
          {sp.seat === 'gone' && <Banner tone="info">That computer no longer holds a seat, so there was nothing to free.</Banner>}
          {seatError && (
            <Banner tone="error">
              <ApiErrorText code={seatError} detail={seatErrorFlash.detail} fix={seatErrorFlash.fix} fallback="The seat was not freed." />
            </Banner>
          )}
          {seats === null ? (
            <Banner tone="error">
              The computers using a licence could not be read. This is <strong>not</strong> an empty list. Reload to try again.
            </Banner>
          ) : seats.seats.length === 0 ? (
            <EmptyState
              variant="inline"
              title="No computers using a licence"
              description="None of this customer's licences is activated on a computer right now."
            />
          ) : (
            <LicenceSeatsTable applicationId={id} euid={euid} seats={seats.seats} />
          )}
          {seats !== null && seats.total > seats.seats.length && (
            <p className="text-xs text-[var(--color-muted-fg)]">
              Showing the {seats.seats.length} most recently seen.{' '}
              <Link href={`/applications/${id}/licenses?customer=${encodeURIComponent(euid)}`} className="underline underline-offset-2">
                See all of this customer&apos;s licences
              </Link>
              .
            </p>
          )}
        </section>
      )}

      <section className="space-y-4">
        <SectionHeader
          title="Sign-in devices"
          count={page ? `(${page.page.total})` : undefined}
          description="Every device this customer has signed in from, newest activity first. Releasing one frees its slot; blocking one refuses sign-in from that device."
          action={
            page !== null && page.page.total > 0 ? (
              <ActionForm action={releaseAllDevices.bind(null, id, euid, 'devices')}>
                <ConfirmButton
                  variant="subtle"
                  title="Release every sign-in device?"
                  confirm="Frees every active slot and signs them out on those devices, so their next sign-in from any device is admitted. Blocked devices are left blocked, so unblock those one by one. Computers using a licence keep their seats."
                  confirmLabel="Release all"
                >
                  Release all
                </ConfirmButton>
              </ActionForm>
            ) : undefined
          }
        />

        {banner && <Banner tone="success">{banner}</Banner>}
        {releasedAll && (
          <Banner tone={releasedAll.released === 0 ? 'info' : 'success'}>
            {releasedAll.released === 0
              ? 'No sign-in device was active, so there was nothing to release.'
              : `Released ${plural(releasedAll.released, 'sign-in device')}, ending ${plural(releasedAll.revoked, 'session')}. Their next sign-in from any device is admitted.`}
            {releasedAll.blocked > 0 &&
              ` ${releasedAll.blocked} blocked device${releasedAll.blocked === 1 ? ' was' : 's were'} left blocked, so unblock those one by one.`}
          </Banner>
        )}
        {deviceError && <Banner tone="error">{errorMessage(DEVICE_ERR, deviceError)}</Banner>}

        {page === null ? (
          // "No devices" is a statement about the customer. A failed read is a
          // statement about the request, and here the wrong one reads as "their
          // machines are all gone", the complaint that brought the owner here.
          <Banner tone="error">
            The sign-in devices could not be read. Either the request failed, or your access to this product
            does not cover it. This is <strong>not</strong> an empty list. Reload; if it persists, check the
            API and your access.
          </Banner>
        ) : (
          <>
            {/* Outlined chips say "filter", not "go": flat pills here read as a
                fourth row of tabs under the two tab strips. */}
            <FilterChips
              chips={FILTERS.map((f) => ({ value: f.value || undefined, label: f.label }))}
              active={statusParam || undefined}
              hrefFor={(v) => (v ? `${basePath}?status=${v}` : basePath)}
              label="Filter sign-in devices by status"
            />

            {page.items.length === 0 ? (
              <EmptyState
                variant="inline"
                icon={<Icon name="monitor" size={24} />}
                title={
                  offset > 0
                    ? 'Nothing on this page'
                    : status
                      ? `No ${status.toLowerCase()} sign-in devices`
                      : 'No sign-in devices'
                }
                description={
                  offset > 0
                    ? 'Rows may have moved since this link was made. Use Previous to go back.'
                    : status
                      ? 'Try a different filter.'
                      : 'This customer has not signed in from a device Rekey tracks. Sign-in devices appear only when your app sends a device with each sign-in.'
                }
              />
            ) : (
              <Table minWidth="min-w-[52rem]">
                <THead>
                  <TR>
                    <TH>Device</TH>
                    <TH>Status</TH>
                    <TH>Last seen</TH>
                    <TH>First seen</TH>
                    <TH>Last IP</TH>
                    <TH align="right">Actions</TH>
                  </TR>
                </THead>
                <TBody>
                  {page.items.map((d) => (
                    <TR key={d.id} hover>
                      <TD>
                        <div className="font-medium text-[var(--color-fg)]">
                          {d.label ?? <span className="font-normal text-[var(--color-muted-fg)]">unlabelled</span>}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span title={d.fingerprint} className="font-mono text-[11px] text-[var(--color-muted-fg)]">
                            {shortFingerprint(d.fingerprint)}
                          </span>
                          <CopyButton value={d.fingerprint} label="Copy" />
                        </div>
                      </TD>
                      <TD>
                        <Badge tone={STATUS_TONE[d.status]} dot>
                          {d.status.toLowerCase()}
                        </Badge>
                        {d.status === 'BLOCKED' && d.blockedReason && (
                          <div
                            className="mt-0.5 max-w-[14rem] truncate text-[11px] text-[var(--color-muted-fg)]"
                            title={d.blockedReason}
                          >
                            {d.blockedReason}
                          </div>
                        )}
                      </TD>
                      <TD muted className="whitespace-nowrap text-xs">
                        {formatDateTime(d.lastSeenAt)}
                      </TD>
                      <TD muted className="whitespace-nowrap text-xs">
                        {formatDateTime(d.firstSeenAt)}
                      </TD>
                      <TD mono muted className="text-xs">
                        {d.lastSeenIp ?? '—'}
                      </TD>
                      <TD align="right">
                        <DeviceActions applicationId={id} euid={euid} device={d} />
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}

            {/* Outside the branch above: a page that came back empty because rows
                moved, or because somebody edited the offset, still needs a way back. */}
            <Pager
              basePath={basePath}
              offset={offset}
              pageSize={pageSize}
              count={page.items.length}
              hasMore={page.page.hasMore}
              {...(statusParam ? { extraParams: { status: statusParam } } : {})}
            />
          </>
        )}
      </section>

      <Card>
        <details>
          <summary className="cursor-pointer text-sm font-medium text-[var(--color-fg)]">How this works</summary>
          <div className="space-y-2 pt-2 text-xs text-[var(--color-muted-fg)]">
            <p>
              A computer using a licence counts against that licence&apos;s seats. It is added when the
              customer&apos;s software checks the licence key on that computer, and freeing it gives the seat
              back. If that computer checks the key again later, it takes a seat again only if one is free.
            </p>
            <p>
              A sign-in device counts against the device limit a plan includes (the{' '}
              <code className="font-mono">max_devices</code> item under What is included, the number of
              devices one customer may sign in on). It is added when the customer signs in on that device.
            </p>
            <p>
              The two are counted separately. A computer can use a licence without being a sign-in device, and
              the other way round. Releasing sign-in devices never frees a licence seat.
            </p>
          </div>
        </details>
      </Card>
    </div>
  );
}

/** The computers holding a seat on one of the customer's licences, each with a way to free it. */
function LicenceSeatsTable({
  applicationId,
  euid,
  seats,
}: {
  applicationId: string;
  euid: string;
  seats: LicenceSeat[];
}): React.JSX.Element {
  return (
    <Table minWidth="min-w-[48rem]">
      <THead>
        <TR>
          <TH>Computer</TH>
          <TH>Licence</TH>
          <TH>App version</TH>
          <TH>System</TH>
          <TH>Last seen</TH>
          <TH align="right"> </TH>
        </TR>
      </THead>
      <TBody>
        {seats.map((s) => (
          <TR key={s.id} hover>
            <TD>
              <div className="font-medium text-[var(--color-fg)]">
                {s.label ?? <span className="font-normal text-[var(--color-muted-fg)]">unlabelled</span>}
              </div>
              <span title={s.machineFingerprint} className="font-mono text-[11px] text-[var(--color-muted-fg)]">
                {shortFingerprint(s.machineFingerprint)}
              </span>
            </TD>
            <TD className="text-xs">
              {s.licence?.planName ?? 'Licence'}
              {s.licence && (
                <span className="ml-1.5 font-mono text-[11px] text-[var(--color-muted-fg)]">{s.licence.keyPrefix}…</span>
              )}
            </TD>
            <TD muted className="whitespace-nowrap text-xs">
              {s.appVersion ?? '—'}
            </TD>
            <TD muted className="whitespace-nowrap text-xs">
              {systemName(s.os) ?? '—'}
            </TD>
            <TD muted className="whitespace-nowrap text-xs">
              {formatDateTime(s.lastSeenAt)}
            </TD>
            <TD align="right">
              <ActionForm action={freeCustomerSeat.bind(null, applicationId, euid, s.id)} className="inline">
                <ConfirmButton
                  variant="subtle"
                  title={s.label ? `Free the seat used by ${s.label}?` : 'Free the seat used by this computer?'}
                  confirm={`${s.label ?? 'This computer'} stops counting against the licence, so the customer can activate it on another computer. If it checks the licence again later, it takes a seat back only if one is free.`}
                  confirmLabel="Free this seat"
                  triggerClassName="inline-block py-1.5 text-xs font-medium text-[var(--color-primary)] underline underline-offset-2"
                >
                  Free this seat
                </ConfirmButton>
              </ActionForm>
            </TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

/**
 * The per-row controls. Which ones exist follows from the status, because the
 * API refuses the others: a BLOCKED device cannot be released without being
 * unblocked first (409 DEVICE_BLOCKED), and blocking an already-blocked device
 * is a no-op. Offering a button that is going to 409 is how an operator learns
 * to distrust the page.
 */
function DeviceActions({
  applicationId,
  euid,
  device,
}: {
  applicationId: string;
  euid: string;
  device: DeviceRow;
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-end gap-3">
      {device.status === 'ACTIVE' && (
        <ActionForm action={releaseDevice.bind(null, applicationId, euid, device.id)} className="inline">
          <ConfirmButton
            variant="subtle"
            title="Release this device?"
            confirm="The slot is freed and every session on this device ends, so the customer is signed out on it. They can sign in again from it, which takes a slot back if the limit allows."
            confirmLabel="Release"
          >
            Release
          </ConfirmButton>
        </ActionForm>
      )}

      {/* No `modalKey`: nothing redirects with `?blockDevice=<id>`, so the
          reopen-on-error path would never fire. A refusal surfaces in the
          page-level banner instead, and declaring the prop would advertise a
          mechanism that is not wired. */}
      {device.status !== 'BLOCKED' && (
        <Modal
          title="Block this device"
          description="Sign-in from this device is refused until you unblock it, and every session on it ends now. The reason is for your team only. The customer never sees it."
          trigger="Block"
          triggerClassName={dangerButtonClass('xs')}
        >
          <ActionForm
            action={blockDevice.bind(null, applicationId, euid, device.id)}
            className="space-y-3"
          >
            <Field label="Reason" hint="Optional, recorded on the security event.">
              <input
                type="text"
                name="reason"
                maxLength={500}
                placeholder="chargeback, ticket #412"
                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-fg)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)]"
              />
            </Field>
            <SubmitButton pendingLabel="Blocking…">Block device</SubmitButton>
          </ActionForm>
        </Modal>
      )}

      {device.status === 'BLOCKED' && (
        <ActionForm action={unblockDevice.bind(null, applicationId, euid, device.id)} className="inline">
          <ConfirmButton
            variant="subtle"
            title="Unblock this device?"
            confirm="It comes back as released rather than active: it takes a slot again on its next sign-in, and only if the device limit allows."
            confirmLabel="Unblock"
          >
            Unblock
          </ConfirmButton>
        </ActionForm>
      )}
    </div>
  );
}
