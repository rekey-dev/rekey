import type { ReactElement, ReactNode } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { formatMoney } from '@rekey.dev/shared-types/currency';
import {
  getBilling,
  getCapabilities,
  getCredits,
  getCustomer,
  getDevices,
  getLicences,
  getSessions,
  getSupport,
} from '@/lib/customers';
import { clientName } from '@/lib/client-name';
import { formatDate, formatDateTime, formatRelative } from '@/lib/date';
import { holds, portalOrNull, readsBilling } from '@/lib/portal';
import { pageTitle } from '@/lib/refusal-copy';
import { ActionDialog } from '@/components/ActionDialog';
import { Banner } from '@/components/Banner';
import { INPUT } from '@/components/BrandCard';
import { Badge, Card, Icon, Muted, ROW, StatusPill } from '@/components/ui';
import { EMAIL_REASON_MAX } from '@/lib/support-reason';
import * as actions from './actions';

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  return { title: await pageTitle((await params).slug, 'Customer') };
}

const SUB = 'text-xs text-[var(--color-muted-fg)]';
const LIST = 'divide-y divide-[var(--color-border)]';

function Unread({ what }: { what: string }): ReactElement {
  return <Banner tone="error">{what} could not be read. Reload the page to try again.</Banner>;
}

/** A list inside a flush card, or the card's message when there is nothing to list. */
function Pad({ children }: { children: ReactNode }): ReactElement {
  return <div className="p-4">{children}</div>;
}

function money(amount: number, currency: string): string {
  try {
    return formatMoney(amount, currency, 'en-US');
  } catch {
    return `${amount} ${currency}`;
  }
}

/** What is left to refund of a payment, as the API records it. */
function refundable(p: { amount: number; refundedAmount?: number }): number {
  return Math.max(0, p.amount - (p.refundedAmount ?? 0));
}

/** A fingerprint is an opaque, often 64-character value: the leading run is what a ticket quotes. */
function short(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 12)}…`;
}

function Fingerprint({ value }: { value: string }): ReactElement {
  return (
    <span className="font-mono text-[11px] text-[var(--color-faint-fg)]" title={value}>
      {short(value)}
    </span>
  );
}

const EVENT_WORDS: Readonly<Record<string, string>> = {
  'end_user.support_opened': 'Support mode turned on',
  'end_user.support_closed': 'Support mode turned off',
};

export default async function CustomerPage({
  params,
}: {
  params: Promise<{ slug: string; euid: string }>;
}): Promise<ReactElement | null> {
  const { slug, euid } = await params;
  const portal = await portalOrNull(slug);
  if (portal === null) return null;
  const applicationId = portal.application.id;
  const reason = portal.config.requireReason ? 'required' : 'optional';
  const can = {
    unlock: holds(portal, 'sign-in.unlock'),
    verification: holds(portal, 'sign-in.send-verification'),
    passwordReset: holds(portal, 'sign-in.send-password-reset'),
    sessions: holds(portal, 'sessions.revoke'),
    release: holds(portal, 'devices.release'),
    block: holds(portal, 'devices.block'),
    licences: holds(portal, 'licenses.release-activation'),
    supportMode: holds(portal, 'support-mode.manage'),
    ban: holds(portal, 'ban'),
    unban: holds(portal, 'unban'),
    refund: holds(portal, 'billing.refund'),
    credits: holds(portal, 'billing.grant-credits'),
  };
  const billing = readsBilling(portal);

  // A read this level does not hold is not asked for: the API records a
  // refused support request, and a page view is not an attempt at anything.
  const [{ endUser }, sessions, devices, support, capabilities, licences, bill, credits] = await Promise.all([
    getCustomer(applicationId, euid),
    getSessions(applicationId, euid),
    getDevices(applicationId, euid),
    getSupport(applicationId, euid),
    can.supportMode ? getCapabilities(applicationId) : Promise.resolve(undefined),
    can.licences ? getLicences(applicationId, euid) : Promise.resolve(undefined),
    billing ? getBilling(applicationId, euid) : Promise.resolve(undefined),
    billing ? getCredits(applicationId, euid) : Promise.resolve(undefined),
  ]);

  const erased = endUser.erasedAt !== null;
  const banned = endUser.bannedAt !== null;
  const locked = endUser.lockedUntil !== null && new Date(endUser.lockedUntil).getTime() > Date.now();
  const openCase = support?.open ?? null;
  const showCredits = credits !== undefined && (credits !== null || can.credits);

  const banAction =
    !erased && can.ban && !banned ? (
      <ActionDialog
        label="Ban"
        title={`Ban ${endUser.email}`}
        description="Ends every session and refuses sign-in until the ban is lifted. Billing is not changed."
        confirmLabel="Ban customer"
        danger
        reason="required"
        action={actions.ban.bind(null, slug, euid)}
      />
    ) : !erased && can.unban && banned ? (
      <ActionDialog
        label="Lift ban"
        title={`Lift the ban on ${endUser.email}`}
        description="The customer can sign in again."
        confirmLabel="Lift ban"
        reason={reason}
        action={actions.unban.bind(null, slug, euid)}
      />
    ) : null;

  return (
    <>
      <Link
        href={`/${slug}`}
        className="inline-flex items-center gap-1.5 rounded-md text-sm text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
      >
        <Icon name="arrow-left" size={14} />
        Open cases
      </Link>

      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="break-all text-xl font-semibold tracking-tight">{endUser.email}</h1>
            {openCase && (
              <Badge tone="brand" dot>
                Support mode
              </Badge>
            )}
            {banned && <Badge tone="danger">Banned</Badge>}
            {locked && <Badge tone="warning">Locked out</Badge>}
            {erased && <Badge tone="danger">Erased</Badge>}
            {!endUser.emailVerified && <Badge>Email not verified</Badge>}
          </div>
          <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-[var(--color-muted-fg)]">
            <div className="flex gap-1.5">
              <dt>ID</dt>
              <dd className="select-all font-mono text-[var(--color-fg)]">{endUser.id}</dd>
            </div>
            <div className="flex gap-1.5">
              <dt>Joined</dt>
              <dd className="text-[var(--color-fg)]">{formatDate(endUser.createdAt)}</dd>
            </div>
            <div className="flex gap-1.5">
              <dt>Role</dt>
              <dd className="text-[var(--color-fg)]">{endUser.role}</dd>
            </div>
          </dl>
          {banned && (
            <p className="text-sm text-[var(--color-danger)]">
              Banned {formatDate(endUser.bannedAt!)}
              {endUser.banReason ? `: ${endUser.banReason}` : ''}
            </p>
          )}
        </div>
        {banAction}
      </header>

      {erased ? (
        <Banner tone="warn">This customer was erased. There is no account left to act on.</Banner>
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
          {/* The case comes first in reading order, and on a narrow screen; on a
              wide one it sits in the right column beside the account. */}
          <aside className="space-y-5 lg:sticky lg:top-20 lg:col-start-2 lg:row-start-1">
            <Card
              title="Support case"
              action={
                can.supportMode && openCase ? (
                  <ActionDialog
                    size="row"
                    label="End case"
                    title="End support mode"
                    description="Closes the case and turns its capabilities off for this customer."
                    confirmLabel="End support mode"
                    danger
                    reason={reason}
                    action={actions.endCase.bind(null, slug, euid)}
                  />
                ) : undefined
              }
            >
              {support === null && <Unread what="Support mode" />}
              {support && !openCase && <Muted>Support mode is off.</Muted>}
              {openCase && (
                <div className="space-y-3 text-sm">
                  {openCase.reason && <p className="font-medium">{openCase.reason}</p>}
                  <p className={SUB}>
                    Opened {formatDateTime(openCase.openedAt)} UTC
                    {openCase.openedByEmail ? ` by ${openCase.openedByEmail}` : ''}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {openCase.capabilities.map((cap) => (
                      <Badge key={cap} mono>
                        {cap}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
              {openCase && (
                <section aria-labelledby="case-notes" className="space-y-2 border-t border-[var(--color-border)] pt-3">
                  <h3 id="case-notes" className="text-xs font-medium text-[var(--color-muted-fg)]">
                    Notes {(openCase.notes?.length ?? 0) > 0 ? openCase.notes!.length : ''}
                  </h3>
                  {(openCase.notes?.length ?? 0) === 0 ? (
                    <Muted>No notes yet.</Muted>
                  ) : (
                    <ol className="space-y-3">
                      {openCase.notes!.map((n) => (
                        <li key={n.id} className="border-l-2 border-[var(--color-border)] pl-3">
                          <p className="whitespace-pre-wrap break-words text-sm">{n.body}</p>
                          <p className={SUB}>
                            {n.authorEmail ?? 'A former member'} · {formatRelative(n.createdAt)}
                          </p>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              )}
              {can.supportMode && support && (
                <div className="flex flex-wrap gap-2">
                  {openCase && (
                    <ActionDialog
                      label="Add note"
                      shortcut="n"
                      title="Add a note"
                      description="Only your team sees notes. Never put a password or card number in one."
                      confirmLabel="Add note"
                      reason="none"
                      action={actions.addNote.bind(null, slug, euid)}
                    >
                      <label className="block space-y-1.5">
                        <span className="text-xs font-medium">Note</span>
                        <textarea name="body" required maxLength={2000} rows={5} className={INPUT} />
                      </label>
                    </ActionDialog>
                  )}
                  {capabilities === null && <Unread what="The capability list" />}
                  {capabilities && capabilities.length === 0 && !openCase && (
                    <Muted>No support capabilities yet. A workspace admin adds them in the Rekey panel.</Muted>
                  )}
                  {capabilities && capabilities.length > 0 && (
                    <ActionDialog
                      label={openCase ? 'Change capabilities' : 'Turn on support mode'}
                      title={openCase ? 'Change capabilities' : 'Turn on support mode'}
                      description="The customer's app reads these and decides what each one does."
                      confirmLabel={openCase ? 'Save' : 'Turn on'}
                      reason={openCase ? reason : 'required'}
                      action={(openCase ? actions.changeCase : actions.openCase).bind(null, slug, euid)}
                    >
                      <fieldset className="space-y-2">
                        <legend className="mb-1 text-xs font-medium">Capabilities</legend>
                        {capabilities.map((cap) => (
                          <label
                            key={cap.id}
                            className="flex items-start gap-2.5 rounded-md border border-[var(--color-border)] px-3 py-2 text-sm hover:bg-[var(--color-surface-muted)]"
                          >
                            <input
                              type="checkbox"
                              name="capabilities"
                              value={cap.name}
                              defaultChecked={openCase?.capabilities.includes(cap.name) ?? false}
                              className="mt-0.5"
                            />
                            <span>
                              <span className="font-mono text-xs">{cap.name}</span>
                              {cap.description ? <span className={`block ${SUB}`}>{cap.description}</span> : null}
                            </span>
                          </label>
                        ))}
                      </fieldset>
                    </ActionDialog>
                  )}
                </div>
              )}
            </Card>

            {support && support.events.length > 0 && (
              <Card title="Case history" flush>
                <ol className={LIST}>
                  {support.events.slice(0, 15).map((e) => (
                    <li key={e.id} className="px-4 py-2 text-sm">
                      {EVENT_WORDS[e.type] ?? 'Support case changed'}
                      <p className={SUB}>
                        {e.actorEmail ? `${e.actorEmail} · ` : ''}
                        {formatRelative(e.createdAt)}
                      </p>
                    </li>
                  ))}
                </ol>
              </Card>
            )}
          </aside>

          <div className="space-y-5 lg:col-start-1 lg:row-start-1">
            <Card
              title="Sign-in"
              action={
                <>
                  {can.unlock && (
                    <ActionDialog
                      size="row"
                      label="Unlock"
                      title="Unlock this account"
                      description="Clears the lockout so the customer can try to sign in again. Their password is not changed."
                      confirmLabel="Unlock"
                      reason={reason}
                      action={actions.unlock.bind(null, slug, euid)}
                    />
                  )}
                  {can.verification && !endUser.emailVerified && (
                    <ActionDialog
                      size="row"
                      label="Resend verification"
                      title="Resend the verification email"
                      description={`Sends a new verification link to ${endUser.email}.`}
                      confirmLabel="Send"
                      reason={reason}
                      reasonMax={EMAIL_REASON_MAX}
                      action={actions.sendVerification.bind(null, slug, euid)}
                    />
                  )}
                  {can.passwordReset && (
                    <ActionDialog
                      size="row"
                      label="Send password reset"
                      title="Send a password reset email"
                      description={`Sends a reset link to ${endUser.email}. You never see or set the password.`}
                      confirmLabel="Send"
                      reason="required"
                      reasonMax={EMAIL_REASON_MAX}
                      action={actions.sendPasswordReset.bind(null, slug, euid)}
                    />
                  )}
                </>
              }
            >
              {locked ? (
                <p className="text-sm text-[var(--color-warn-fg)]">
                  Locked out until {formatDateTime(endUser.lockedUntil!)} UTC after too many failed sign-ins.
                </p>
              ) : (
                <Muted>
                  Not locked out. {endUser.failedSignInAttempts} failed {endUser.failedSignInAttempts === 1 ? 'attempt' : 'attempts'}{' '}
                  in the current window.
                </Muted>
              )}
            </Card>

            <Card
              title="Sessions"
              count={sessions?.items.length}
              flush
              action={
                can.sessions && sessions && sessions.items.length > 0 ? (
                  <ActionDialog
                    size="row"
                    label="Sign out everywhere"
                    title="End every session"
                    description="Signs the customer out on every device. They can sign in again straight away."
                    confirmLabel="End all sessions"
                    danger
                    reason={reason}
                    action={actions.endAllSessions.bind(null, slug, euid)}
                  />
                ) : undefined
              }
            >
              {sessions === null && (
                <Pad>
                  <Unread what="The sessions" />
                </Pad>
              )}
              {sessions && sessions.items.length === 0 && (
                <Pad>
                  <Muted>No open sessions.</Muted>
                </Pad>
              )}
              {sessions && sessions.items.length > 0 && (
                <ul className={LIST}>
                  {sessions.items.map((s) => (
                    <li key={s.id} className={ROW}>
                      <div className="min-w-0 text-sm">
                        <p className="truncate" title={s.userAgent ?? undefined}>
                          {clientName(s.userAgent)}
                        </p>
                        <p className={SUB}>
                          Started {formatRelative(s.createdAt)}
                          {s.ip ? ` · ${s.ip}` : ''}
                        </p>
                      </div>
                      {can.sessions && (
                        <ActionDialog
                          size="row"
                          label="End"
                          title="End this session"
                          description="Signs the customer out of this one session."
                          confirmLabel="End session"
                          reason={reason}
                          action={actions.endSession.bind(null, slug, euid, s.id)}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card
              title="Devices"
              count={devices?.items.length}
              flush
              action={
                can.release && devices && devices.items.some((d) => d.status === 'ACTIVE') ? (
                  <ActionDialog
                    size="row"
                    label="Release all"
                    title="Release every device"
                    description="Frees every device slot and signs those devices out. Blocked devices stay blocked."
                    confirmLabel="Release all"
                    danger
                    reason={reason}
                    action={actions.releaseAllDevices.bind(null, slug, euid)}
                  />
                ) : undefined
              }
            >
              {devices === null && (
                <Pad>
                  <Unread what="The devices" />
                </Pad>
              )}
              {devices && devices.items.length === 0 && (
                <Pad>
                  <Muted>No device has signed in on this account.</Muted>
                </Pad>
              )}
              {devices && devices.items.length > 0 && (
                <ul className={LIST}>
                  {devices.items.map((d) => (
                    <li key={d.id} className={ROW}>
                      <div className="min-w-0 space-y-0.5 text-sm">
                        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="truncate">{d.label ?? 'Unnamed device'}</span>
                          <StatusPill status={d.status} />
                          <Fingerprint value={d.fingerprint} />
                        </p>
                        <p className={SUB}>
                          Last seen {formatRelative(d.lastSeenAt)}
                          {d.status === 'BLOCKED' && d.blockedReason ? ` · ${d.blockedReason}` : ''}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {can.release && d.status === 'ACTIVE' && (
                          <ActionDialog
                            size="row"
                            label="Release"
                            title="Release this device"
                            description="Frees its slot and signs it out. The customer can use the device again by signing in."
                            confirmLabel="Release"
                            reason={reason}
                            action={actions.releaseDevice.bind(null, slug, euid, d.id)}
                          />
                        )}
                        {can.block && d.status !== 'BLOCKED' && (
                          <ActionDialog
                            size="row"
                            label="Block"
                            title="Block this device"
                            description="The device is signed out and cannot sign in to this account until it is unblocked."
                            confirmLabel="Block device"
                            danger
                            reason={reason}
                            action={actions.blockDevice.bind(null, slug, euid, d.id)}
                          />
                        )}
                        {can.block && d.status === 'BLOCKED' && (
                          <ActionDialog
                            size="row"
                            label="Unblock"
                            title="Unblock this device"
                            description="The device may sign in to this account again."
                            confirmLabel="Unblock"
                            reason={reason}
                            action={actions.unblockDevice.bind(null, slug, euid, d.id)}
                          />
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            {licences !== undefined && (
              <Card title="Licences" count={licences?.length} flush>
                {licences === null && (
                  <Pad>
                    <Unread what="The licences" />
                  </Pad>
                )}
                {licences && licences.length === 0 && (
                  <Pad>
                    <Muted>No licence.</Muted>
                  </Pad>
                )}
                {licences?.map((licence) => (
                  <div key={licence.id} className="border-b border-[var(--color-border)] last:border-b-0">
                    <p className="flex flex-wrap items-center gap-2 px-4 pt-3 text-sm">
                      <span className="font-mono">{licence.keyPrefix}…</span>
                      <StatusPill status={licence.status} />
                      <span className={SUB}>
                        {licence.seatsAllowed !== null ? `${licence.seatsAllowed} seats` : ''}
                        {licence.expiresAt ? ` · expires ${formatDate(licence.expiresAt)}` : ''}
                      </span>
                    </p>
                    {licence.activations === null && (
                      <Pad>
                        <Unread what="Computers using this licence" />
                      </Pad>
                    )}
                    {licence.activations && licence.activations.length === 0 && (
                      <p className={`px-4 pb-3 pt-1 ${SUB}`}>No computer has activated it.</p>
                    )}
                    {licence.activations && licence.activations.length > 0 && (
                      <ul className={LIST}>
                        {licence.activations.map((m) => (
                          <li key={m.id} className={ROW}>
                            <div className="min-w-0 space-y-0.5 text-sm">
                              <p className="flex flex-wrap items-center gap-2">
                                <span className="truncate">{m.label ?? 'Unnamed computer'}</span>
                                <Fingerprint value={m.machineFingerprint} />
                              </p>
                              <p className={SUB}>
                                {m.releasedAt
                                  ? `Seat freed ${formatRelative(m.releasedAt)}`
                                  : `Holding a seat · last seen ${formatRelative(m.lastSeenAt)}`}
                              </p>
                            </div>
                            {m.releasedAt === null && (
                              <ActionDialog
                                size="row"
                                label="Free this seat"
                                title="Free the seat used by this computer?"
                                description="Gives its seat back. The computer takes a seat again the next time it verifies the licence, if one is free."
                                confirmLabel="Free seat"
                                reason={reason}
                                action={actions.releaseMachine.bind(null, slug, euid, licence.id, m.id)}
                              />
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </Card>
            )}

            {(bill !== undefined || showCredits) && (
              <Card title="Plan and payments" flush>
                {bill === null && (
                  <Pad>
                    <Unread what="The plan and payments" />
                  </Pad>
                )}
                {bill && (
                  <ul className={LIST}>
                    {bill.subscriptions.length === 0 && (
                      <li className={`${ROW} text-sm text-[var(--color-muted-fg)]`}>No subscription.</li>
                    )}
                    {bill.subscriptions.map((s) => (
                      <li key={s.id} className={ROW}>
                        <p className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="font-medium">{s.plan.name}</span>
                          <StatusPill status={s.status} />
                        </p>
                        {s.currentPeriodEnd && <span className={SUB}>Period ends {formatDate(s.currentPeriodEnd)}</span>}
                      </li>
                    ))}
                    {bill.payments.map((p) => (
                      <li key={p.id} className={ROW}>
                        <div className="min-w-0 space-y-0.5 text-sm">
                          <p className="flex flex-wrap items-center gap-2">
                            <span className="font-medium tabular-nums">{money(p.amount, p.currency)}</span>
                            <StatusPill status={p.status} />
                          </p>
                          <p className={SUB}>
                            {formatDate(p.createdAt)}
                            {p.description ? ` · ${p.description}` : ''}
                          </p>
                        </div>
                        {can.refund && (p.status === 'SUCCEEDED' || p.status === 'PARTIALLY_REFUNDED') && refundable(p) > 0 && (
                          <ActionDialog
                            size="row"
                            label="Refund"
                            title={`Refund ${money(refundable(p), p.currency)}`}
                            description={
                              refundable(p) === p.amount
                                ? 'Returns the whole payment to the customer, through the payment provider. This cannot be undone here.'
                                : `Returns the ${money(refundable(p), p.currency)} not yet refunded of this ${money(p.amount, p.currency)} payment to the customer, through the payment provider. This cannot be undone here.`
                            }
                            confirmLabel="Refund payment"
                            danger
                            reason={reason}
                            idempotent
                            action={actions.refund.bind(null, slug, euid, p.id)}
                          >
                            <input type="hidden" name="amount" value={refundable(p)} />
                          </ActionDialog>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {showCredits && (
                  <div className={`${ROW} border-t border-[var(--color-border)]`}>
                    {credits === null ? (
                      <Unread what="The credit balance" />
                    ) : (
                      <p className="text-sm">
                        <span className="text-[var(--color-muted-fg)]">Credits</span>{' '}
                        <span className="font-medium tabular-nums">{credits.balance}</span>
                      </p>
                    )}
                    {can.credits && (
                      <ActionDialog
                        size="row"
                        label="Grant credits"
                        title="Grant credits"
                        description="Adds credits to this customer's balance. The reason is kept with the grant."
                        confirmLabel="Grant"
                        reason={reason}
                        idempotent
                        action={actions.grantCredits.bind(null, slug, euid)}
                      >
                        <label className="block space-y-1.5">
                          <span className="text-xs font-medium">Credits to add</span>
                          <input type="number" name="amount" required min={1} max={1000000} step={1} className={INPUT} />
                        </label>
                      </ActionDialog>
                    )}
                  </div>
                )}
              </Card>
            )}
          </div>
        </div>
      )}
    </>
  );
}
