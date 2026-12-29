/**
 * End-user Security, can they get in, who has been in, and who has acted as
 * them.
 *
 * The activity table here is the one that changed most in the split. It used to
 * scan `actorType=end_user` only, which meant everything an OPERATOR did to
 * this person (block a device, unblock it, release one on their behalf, erase
 * them) and everything the SYSTEM did (create them from a billing event) was
 * recorded and then shown nowhere on their page. `getEndUserEvents` now asks
 * the API for events ABOUT this user (`?endUserId=`), which covers all three
 * actor types in one indexed read.
 */

import * as React from 'react';
import { errorMessage } from '@/lib/error-message';
import { actorLabel, eventSummary, humanizeEventType } from '@/lib/security-events';
import { formatDateTime } from '@/lib/date';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { EmptyState } from '@/components/EmptyState';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm } from '@/components/RevealActionForm';
import { Modal } from '@/components/Modal';
import { Field } from '@/components/Field';
import { WhileUrlHas } from '@/components/WhileUrlHas';
import { SubmitButton } from '@/components/SubmitButton';
import Link from '@/components/Link';
import { ConfirmButton } from '@/components/ConfirmButton';
import {
  endImpersonations,
  impersonate,
  removeTwoFactor,
  revokeAllSessions,
  revokeSession,
  unlockAccount,
} from '../actions';
import { SupportFeedback } from '../support-feedback';
import {
  getEndUserDetail,
  getEndUserEvents,
  getEndUserSessions,
  AUTH_EVENTS_SHOWN,
  LOGIN_LOCK_MINUTES,
  LOGIN_LOCK_THRESHOLD,
} from '../shared';

const IMPERSONATE_ERR: Record<string, string> = {
  END_USER_NOT_FOUND: 'That customer no longer exists in this product.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can sign in as a customer.',
  END_USER_BANNED: 'This customer is banned. Lift the ban on the Access tab to sign in as them.',
  END_USER_ERASED: 'This customer was erased. There is no account left to sign in to.',
};

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-fg)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)]';

export default async function EndUserSecurityPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; euid: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, euid } = await params;
  const sp = await searchParams;
  const impError = typeof sp.impError === 'string' ? sp.impError : undefined;
  // Three of the six support actions land HERE, not on Overview: clearing a
  // lockout, revoking one session, and signing every session out. Without
  // these two lines their outcome, success and refusal alike, was never
  // rendered anywhere, so a refused action looked exactly like a successful
  // one.
  const supportDone = typeof sp.support === 'string' ? sp.support : undefined;
  const supportError = typeof sp.supportError === 'string' ? sp.supportError : undefined;

  const [detail, events, sessions] = await Promise.all([
    getEndUserDetail(id, euid),
    getEndUserEvents(id, euid),
    getEndUserSessions(id, euid),
  ]);

  const lockedUntil = detail.endUser.lockedUntil ? new Date(detail.endUser.lockedUntil) : null;
  const lockedNow = lockedUntil !== null && lockedUntil > new Date();
  const shown = events?.slice(0, AUTH_EVENTS_SHOWN) ?? [];

  return (
    <div className="space-y-6">
      <SupportFeedback done={supportDone} error={supportError} />
      {impError && (
        <WhileUrlHas param="impError">
          <Banner tone="error">{errorMessage(IMPERSONATE_ERR, impError)}</Banner>
        </WhileUrlHas>
      )}

      <Card className="space-y-3">
        <SectionHeader
          title="Sign-in health"
          description="Temporary lockouts after repeated failed sign-ins. They expire on their own and are not part of the customer's record."
        />
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt
              className="text-xs text-[var(--color-muted-fg)]"
              title={
                lockedNow
                  ? 'At least this many failures locked the account. The count is reset when the lock starts, so this is the limit, not a live count.'
                  : 'Failures in the current 15-minute window. Resets on a successful sign-in.'
              }
            >
              Failed sign-in attempts
            </dt>
            {/* A bare "7" told the operator nothing: 7 of what? The threshold
                is the whole point of the number, so show the denominator. */}
            <dd className="text-[var(--color-fg)]">
              {lockedNow ? '≥ ' : ''}
              {detail.endUser.failedSignInAttempts}
              <span className="text-[var(--color-muted-fg)]"> of {LOGIN_LOCK_THRESHOLD}</span>
              {!lockedNow && detail.endUser.failedSignInAttempts > 0 && (
                <span className="block text-xs text-[var(--color-muted-fg)]">
                  {LOGIN_LOCK_THRESHOLD - detail.endUser.failedSignInAttempts} more locks the account
                  for {LOGIN_LOCK_MINUTES} minutes
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--color-muted-fg)]">Lockout</dt>
            <dd>
              {lockedNow ? (
                <Badge tone="danger" dot>
                  locked until {formatDateTime(lockedUntil)}
                </Badge>
              ) : (
                <span className="text-[var(--color-muted-fg)]">none</span>
              )}
            </dd>
          </div>
        </dl>
        <div className="flex flex-wrap items-center gap-3">
          <ActionForm action={unlockAccount.bind(null, id, euid)}>
            <SubmitButton
              className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)]"
              pendingLabel="Unlocking…"
            >
              Unlock account
            </SubmitButton>
          </ActionForm>
          <span className="text-[11px] text-[var(--color-muted-fg)]">
            {lockedNow
              ? 'The lock also ends on its own after a while; this ends it now.'
              : 'Nothing is locked. Unlocking anyway resets the count of failed sign-ins, which is harmless.'}
          </span>
        </div>
      </Card>

      {detail.mfa?.enrolled && (
        <Card className="space-y-3">
          <SectionHeader
            title="Two-step sign-in"
            description={`On since ${detail.mfa.enrolledAt ? formatDateTime(new Date(detail.mfa.enrolledAt)) : 'an unknown date'}. A customer who lost their authenticator app and their backup codes cannot sign in, and cannot turn it off themselves.`}
          />
          <Modal
            title="Remove two-step sign-in?"
            trigger="Remove two-step sign-in"
            triggerClassName="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)]"
          >
            <ActionForm action={removeTwoFactor.bind(null, id, euid)} className="space-y-3">
              <Banner tone="warning">
                Be sure who is asking. This is what someone who stole a password would ask for, so the reason below is
                recorded under your name.
              </Banner>
              <Field label="Reason" required hint="Recorded in the activity trail.">
                <input
                  type="text"
                  name="reason"
                  required
                  maxLength={280}
                  placeholder="lost phone, identity verified on call"
                  className={inputCls}
                />
              </Field>
              <SubmitButton pendingLabel="Removing…">Remove two-step sign-in</SubmitButton>
            </ActionForm>
          </Modal>
          <p className="text-[11px] text-[var(--color-muted-fg)]">
            Owners and admins only. Removes the authenticator app and its backup codes, so the next sign-in needs no
            code. Passkeys and open sessions are left alone.
          </p>
        </Card>
      )}

      <section className="space-y-3">
        <SectionHeader
          title="Sessions"
          count={sessions ? `(${sessions.page.total})` : undefined}
          description="Places this customer is signed in right now, newest first. A session is not a device: releasing a device ends its sessions, but a session can exist with no device when this product does not tie sign-ins to devices."
          action={
            sessions && sessions.items.length > 0 ? (
              <ActionForm action={revokeAllSessions.bind(null, id, euid)}>
                <ConfirmButton
                  variant="subtle"
                  title="Sign out everywhere?"
                  confirm="Ends every session, so they must sign in again. An access token already issued keeps working until it expires (15 minutes by default)."
                  confirmLabel="Sign out everywhere"
                >
                  Sign out everywhere
                </ConfirmButton>
              </ActionForm>
            ) : undefined
          }
        />
        {sessions === null ? (
          <Banner tone="error">
            Sessions could not be read. Either the request failed, or your access does not cover it. This
            is <strong>not</strong> an empty session list.
          </Banner>
        ) : sessions.items.length === 0 ? (
          <EmptyState
            variant="inline"
            title="No live sessions"
            description="Nobody is signed in on this account right now, or every session has expired."
          />
        ) : (
          <Table minWidth="min-w-[44rem]">
            <THead>
              <TR>
                <TH>Started</TH>
                <TH>Expires</TH>
                <TH>IP</TH>
                <TH>Device</TH>
                <TH align="right"> </TH>
              </TR>
            </THead>
            <TBody>
              {sessions.items.map((s) => (
                <TR key={s.id} hover>
                  <TD muted className="whitespace-nowrap text-xs">
                    <span title={s.userAgent ?? undefined}>{formatDateTime(s.createdAt)}</span>
                  </TD>
                  <TD muted className="whitespace-nowrap text-xs">
                    {formatDateTime(s.expiresAt)}
                  </TD>
                  <TD mono muted className="text-xs">
                    {s.ip ?? '—'}
                  </TD>
                  <TD muted className="text-xs">
                    {s.deviceId ? (
                      <Link
                        href={`/applications/${id}/end-users/${euid}/devices`}
                        className="font-mono underline underline-offset-2"
                      >
                        {s.deviceId.slice(0, 10)}…
                      </Link>
                    ) : (
                      <span title="This session was started without a device ID, so it is not tied to a device.">
                        no device
                      </span>
                    )}
                  </TD>
                  <TD align="right">
                    <ActionForm action={revokeSession.bind(null, id, euid, s.id)}>
                      <ConfirmButton
                        variant="subtle"
                        title="Revoke this session?"
                        confirm="Ends this one session. Any access token already issued from it keeps working until it expires."
                        confirmLabel="Revoke"
                      >
                        Revoke
                      </ConfirmButton>
                    </ActionForm>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>

      <section className="space-y-3">
        <SectionHeader
          title="Activity"
          count={`(${shown.length})`}
          description={`Last ${AUTH_EVENTS_SHOWN} recorded events for this customer, newest first: theirs, your team's on them, and Rekey's own.`}
        />

        <Banner tone="info">
          Sign-ins, password and sign-in changes and your team&apos;s actions, including{' '}
          <strong>failed</strong> sign-ins and lockouts for this customer. Attempts against an
          address that was never registered are deliberately not recorded here. Repeated guessing
          like that shows in the request log instead. The counter above is the live lockout state
          and it resets on a successful sign-in.
        </Banner>

        {events === null ? (
          <EmptyState
            variant="inline"
            title="Activity is not visible to your role"
            description="Only workspace owners and admins can see security events."
          />
        ) : shown.length === 0 ? (
          <EmptyState
            variant="inline"
            title="No recorded events"
            description="Nothing has been recorded for this customer yet."
          />
        ) : (
          <Table minWidth="min-w-[44rem]">
            <THead>
              <TR>
                <TH>Event</TH>
                <TH>Actor</TH>
                <TH>Detail</TH>
                <TH>IP</TH>
                <TH>When</TH>
              </TR>
            </THead>
            <TBody>
              {shown.map((e) => (
                <TR key={e.id} hover>
                  <TD>
                    <div className="font-medium text-[var(--color-fg)]">
                      {humanizeEventType(e.type)}
                    </div>
                    <div className="font-mono text-xs text-[var(--color-muted-fg)]">{e.type}</div>
                  </TD>
                  <TD muted className="max-w-[16rem] truncate text-xs" title={e.actorId ?? undefined}>
                    {actorLabel(e, euid)}
                  </TD>
                  <TD className="text-xs text-[var(--color-muted-fg)]">
                    {eventSummary(e.metadata) ?? '—'}
                  </TD>
                  <TD mono muted className="text-xs">
                    <span title={e.userAgent ?? undefined}>{e.ip ?? '—'}</span>
                  </TD>
                  <TD muted className="whitespace-nowrap text-xs">
                    {formatDateTime(e.createdAt)}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>

      <Card className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-[var(--color-fg)]">Sign in as this customer (support)</h3>
          <p className="text-xs text-[var(--color-muted-fg)]">
            Owners and admins only. Creates a token that lets you act as this customer in your app for
            5 minutes, so you can see what they see. Creating it is recorded in the audit log under your
            name; what you do with it shows in their activity as their own.
          </p>
        </div>
        <RevealActionForm action={impersonate.bind(null, id, euid)} clearParams={['impError']} className="flex items-end gap-2">
          <label className="block flex-1 space-y-1.5">
            <span className="text-sm font-medium text-[var(--color-fg)]">
              Reason (optional, kept in the audit log)
            </span>
            <input
              type="text"
              name="reason"
              maxLength={280}
              placeholder="debugging ticket #42"
              className={inputCls}
            />
          </label>
          <SubmitButton pendingLabel="Creating…">Sign in as this customer</SubmitButton>
        </RevealActionForm>
      </Card>

      <section className="space-y-3">
        <SectionHeader title="Passkeys" count={`(${detail.passkeys.length})`} />
        {detail.passkeys.length === 0 ? (
          <EmptyState variant="inline" title="No passkeys registered yet" />
        ) : (
          <>
            <Table minWidth="min-w-[40rem]">
              <THead>
                <TR>
                  <TH>Device</TH>
                  <TH>Credential id</TH>
                  <TH>Last used</TH>
                </TR>
              </THead>
              <TBody>
                {detail.passkeys.map((p) => (
                  <TR key={p.id} hover>
                    <TD className="font-medium">
                      {p.deviceName ?? (
                        <span className="font-normal text-[var(--color-muted-fg)]">unnamed</span>
                      )}
                    </TD>
                    <TD mono className="max-w-[14rem] truncate">
                      {p.credentialId}
                    </TD>
                    <TD muted className="text-xs">
                      {p.lastUsedAt ? formatDateTime(p.lastUsedAt) : 'never'}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            <p className="text-xs text-[var(--color-muted-fg)]">
              Passkeys are managed by the customer in your app. To remove one, they delete it there.
              Erasing the account removes all of them. A passkey is not a device: it is a way to
              sign in, and it takes no device slot.
            </p>
          </>
        )}
      </section>

      <section className="space-y-3">
        <SectionHeader
          title="Recent sign-ins as this customer"
          count={`(${detail.recentImpersonations.length})`}
          action={
            detail.recentImpersonations.some((r) => r.endedAt === null) ? (
              <ActionForm action={endImpersonations.bind(null, id, euid)}>
                <ConfirmButton
                  title="End every live sign-in as this customer?"
                  confirm="Every open sign-in as this customer ends now, whoever started it, and its tokens stop working at once. The audit log entries stay."
                  confirmLabel="End them"
                >
                  End live sign-ins as this customer
                </ConfirmButton>
              </ActionForm>
            ) : undefined
          }
        />
        {detail.recentImpersonations.length === 0 ? (
          <EmptyState variant="inline" title="Nobody on your team has signed in as this customer" />
        ) : (
          <Table minWidth="min-w-[40rem]">
            <THead>
              <TR>
                <TH>Started</TH>
                <TH>Team member</TH>
                <TH>Reason</TH>
                <TH>IP</TH>
              </TR>
            </THead>
            <TBody>
              {detail.recentImpersonations.map((r) => (
                <TR key={r.id} hover>
                  <TD className="whitespace-nowrap text-xs">{formatDateTime(r.startedAt)}</TD>
                  <TD className="max-w-[16rem] truncate text-xs" title={r.operatorUserId}>
                    {r.operatorEmail ?? <span className="font-mono">{r.operatorUserId}</span>}
                  </TD>
                  <TD className="text-xs">
                    {r.reason ?? <span className="text-[var(--color-muted-fg)]">none</span>}
                  </TD>
                  <TD muted className="text-xs">
                    {r.ip ?? '—'}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>
    </div>
  );
}
