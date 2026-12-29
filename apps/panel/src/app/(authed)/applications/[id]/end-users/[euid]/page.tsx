/**
 * End-user Overview, the triage tab.
 *
 * The question this screen answers is "what is going on with this account",
 * asked by someone holding a support ticket. So it is four numbers and a
 * timeline, each linking to the tab where you can act on it, rather than a wall
 * of every field Rekey stores. The detail lives one click away in the tab it
 * belongs to.
 *
 * The first row of tiles is the four things a ticket is ever about: what they
 * are paying for, how many machines they are on, what they have left to spend,
 * and whether they can get in. The second row is how they use the product
 * (sign-ins, active days, platforms, security), then their onboarding answers
 * and where they sign in from.
 */

import * as React from 'react';
import Link from '@/components/Link';
import { getApplication } from '@/lib/api';
import { hasScope } from '@/lib/operator-scopes';
import { actorLabel, humanizeEventType } from '@/lib/security-events';
import { formatDate, formatDateTime } from '@/lib/date';
import { plural } from '@/lib/format';
import { subscriptionPriceLabel } from '@/lib/subscription-price';
import { Card, SectionHeader } from '@/components/Card';
import { Badge } from '@/components/Badge';
import { EmptyState } from '@/components/EmptyState';
import { Banner } from '@/components/Banner';
import { SavedBanner } from '@/components/SavedBanner';
import { SupportFeedback } from './support-feedback';
import { StatTile } from '@/components/StatTile';
import { EngagementTiles, SignInSources } from './overview-engagement';
import { OnboardingAnswers } from './overview-answers';
import { getEndUserInsights } from './insights';
import { SignInSummary } from './overview-summary';
import { Modal } from '@/components/Modal';
import { Field } from '@/components/Field';
import { ActionForm } from '@/components/ActionForm';
import { RevealActionForm } from '@/components/RevealActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { ConfirmButton } from '@/components/ConfirmButton';
import {
  changeEmail,
  releaseAllDevices,
  revokeAllSessions,
  sendPasswordReset,
  sendVerification,
  unlockAccount,
} from './actions';
import {
  getEndUserBilling,
  getEndUserCredits,
  getEndUserDetail,
  getEndUserDeviceCounts,
  getEndUserEvents,
  getEndUserLicenceSeats,
  machineCount,
  provenanceFrom,
  readSupportFlash,
  LOGIN_LOCK_THRESHOLD,
  LOGIN_LOCK_MINUTES,
  AUTH_EVENT_SCAN,
} from './shared';

/** Statuses that mean "this subscriber is entitled right now". */
const LIVE_SUBSCRIPTION = new Set(['ACTIVE', 'PAST_DUE', 'TRIALING']);

const OVERVIEW_EVENTS_SHOWN = 5;

const ONBOARDING_ERROR_COPY: Record<string, string> = {
  PROFILE_INCOMPLETE: 'Onboarding cannot be marked complete while a required answer is missing. Fill it in with Edit under Onboarding answers first.',
  END_USER_ERASED: 'This customer has been erased, so their onboarding cannot be changed.',
};

const NOT_VISIBLE = 'not visible to your role';

export default async function EndUserOverviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; euid: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, euid } = await params;
  const sp = await searchParams;
  // The URL first, then the cookie the action left behind. The support forms
  // below do not rely on the action's redirect committing (rekey issue #569):
  // the page re-renders in place, and that render may carry no query to read.
  const flash = await readSupportFlash();
  const done = typeof sp.support === 'string' ? sp.support : flash.done;
  const supportError = typeof sp.supportError === 'string' ? sp.supportError : flash.error;
  const application = await getApplication(id);
  const scopes = application.access.scopes;
  const canReadBilling = hasScope(scopes, 'billing:read');
  const [detail, billing, credits, devices, seats, events, insights] = await Promise.all([
    getEndUserDetail(id, euid),
    canReadBilling ? getEndUserBilling(id, euid) : Promise.resolve(null),
    canReadBilling ? getEndUserCredits(id, euid) : Promise.resolve(null),
    getEndUserDeviceCounts(id, euid),
    canReadBilling ? getEndUserLicenceSeats(id, euid) : Promise.resolve(null),
    getEndUserEvents(id, euid),
    getEndUserInsights(id, euid),
  ]);
  const canWrite = hasScope(scopes, 'end-users:write');
  const erased = detail.endUser.erasedAt !== null;

  const base = `/applications/${id}/end-users/${euid}`;
  const seatsInUse = seats === null ? null : { count: seats.total, names: seats.seats.map((s) => s.label).filter((l): l is string => l !== null), href: `${base}/devices` };
  const provenance = provenanceFrom(events);

  const lockedUntil = detail.endUser.lockedUntil ? new Date(detail.endUser.lockedUntil) : null;
  const lockedNow = lockedUntil !== null && lockedUntil > new Date();

  const live = billing?.subscriptions.find((s) => LIVE_SUBSCRIPTION.has(s.status));
  /**
   * Free-tier fallback: the plan whose FEATURE entitlements apply to a user
   * with no subscription. Read-time only, no Subscription row stands behind
   * it, which is exactly why an operator looking at an empty subscriptions list
   * needs telling that the user is nonetheless on a plan.
   *
   * This is the plan, not the resolved entitlement set: per-subscription
   * overrides are not in this response and are not reflected here.
   */
  const defaultPlanSlug = application.billingConfig.defaultPlanSlug ?? null;

  const planValue = billing === null ? '—' : live ? live.plan.name : (defaultPlanSlug ?? 'None');
  const planFooter = !canReadBilling
    ? NOT_VISIBLE
    : live
      ? `${subscriptionPriceLabel(live)} · ${live.status.toLowerCase()}`
      : billing === null
        ? 'billing could not be read'
        : defaultPlanSlug
          ? "the product's default plan, no subscription"
          : 'no subscription and no default plan';

  return (
    <div className="space-y-5">
      <Card className="space-y-3">
        <SectionHeader
          title="Profile"
          action={
            <span className="text-xs text-[var(--color-muted-fg)]">
              Joined {formatDate(detail.endUser.createdAt)}
            </span>
          }
        />
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <div className="min-w-0">
            <dt className="text-xs text-[var(--color-muted-fg)]">Email</dt>
            <dd className="flex items-center gap-2 text-[var(--color-fg)]">
              <span className="truncate">{detail.endUser.email}</span>
              {detail.endUser.emailVerified ? (
                <Badge tone="success" dot>
                  verified
                </Badge>
              ) : (
                <Badge tone="warning">unverified</Badge>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--color-muted-fg)]">Role</dt>
            <dd>
              <Badge tone="neutral" mono>
                {detail.endUser.role}
              </Badge>
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--color-muted-fg)]">Origin</dt>
            <dd>
              {/* A hit is a fact. A miss is NOT "signed up": `provenanceFrom`
                  returns null just as readily because the operator is a MEMBER
                  and cannot read security events at all, or because the
                  creation fell outside the scanned window on a busy
                  application. Asserting "sign-up" there would state the exact
                  thing this field exists to stop somebody assuming, and would
                  do it every single time for a MEMBER. */}
              {provenance ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Badge tone="info">billing event</Badge>
                  <span className="text-xs text-[var(--color-muted-fg)]">
                    {provenance.provider ? `${provenance.provider}, ` : ''}
                    {formatDate(provenance.at)}
                  </span>
                </span>
              ) : (
                <span
                  className="text-xs text-[var(--color-muted-fg)]"
                  title={
                    events === null
                      ? 'Only workspace owners and admins can see security events, so this cannot be shown for your role.'
                      : `No sign-up event among this customer's ${AUTH_EVENT_SCAN} most recent events. Older events may have been deleted after a while, so this does not show how the account was made.`
                  }
                >
                  {events === null ? 'not visible to your role' : 'not on record'}
                </span>
              )}
            </dd>
          </div>
        </dl>
        <SignInSummary
          insights={insights}
          createdAt={detail.endUser.createdAt}
          onboardingActions={canWrite && !erased ? { applicationId: id, euid } : undefined}
        />
        {sp.onboarding === 'completed' && <SavedBanner params={['onboarding']} message="Onboarding marked complete." />}
        {sp.onboarding === 'skipped' && <SavedBanner params={['onboarding']} message="Skip recorded." />}
        {typeof sp.onboardingError === 'string' && (
          <Banner tone="error">
            {ONBOARDING_ERROR_COPY[sp.onboardingError] ?? `Onboarding was not updated (${sp.onboardingError}).`}
          </Banner>
        )}
        {provenance && (
          <p className="text-[11px] text-[var(--color-muted-fg)]">
            Created from a billing event rather than a sign-up, so it may carry no password and an
            address verified on the provider&apos;s word. That is expected, not a broken
            registration.
          </p>
        )}
      </Card>

      <SupportBar
        applicationId={id}
        euid={euid}
        erased={erased}
        email={detail.endUser.email}
        emailVerified={detail.endUser.emailVerified}
        canChangeEmail={canWrite && detail.endUser.bannedAt === null}
        done={done}
        error={supportError}
        seatsInUse={seatsInUse}
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          title="Plan"
          value={planValue}
          footer={planFooter}
          href={canReadBilling ? `${base}/subscriptions` : null}
          muted={!canReadBilling}
        />
        {/* A tile shows a dash rather than "0" when the read failed. Zero is a
            statement about the account; the request having failed is not. */}
        <StatTile
          title="Devices"
          value={devices === null ? '—' : String(machineCount(devices.activeIds, seats?.seats ?? []))}
          footer={
            devices === null
              ? 'device list could not be read'
              : [
                  seats === null
                    ? canReadBilling
                      ? 'computers using a licence could not be read'
                      : null
                    : `${plural(seats.total, 'computer')} using a licence`,
                  `${plural(devices.active, 'sign-in device')}${devices.blocked > 0 ? ` · ${devices.blocked} blocked` : ''}`,
                ]
                  .filter(Boolean)
                  .join(' · ')
          }
          href={`${base}/devices`}
          tone={devices !== null && devices.blocked > 0 ? 'warn' : undefined}
        />
        <StatTile
          title="Credits"
          value={credits === null ? '—' : String(credits.balance)}
          footer={
            !canReadBilling
              ? NOT_VISIBLE
              : credits === null
                ? 'credit balance could not be read'
                : plural(credits.ledger.length, 'recent entry', 'recent entries')
          }
          href={canReadBilling ? `${base}/credits` : null}
          muted={!canReadBilling}
        />
        <StatTile
          title="Sign-in"
          value={lockedNow ? 'Locked' : 'OK'}
          footer={
            lockedNow
              ? `locked until ${formatDateTime(lockedUntil)}`
              : detail.endUser.failedSignInAttempts > 0
                ? `${detail.endUser.failedSignInAttempts} of ${LOGIN_LOCK_THRESHOLD} failures this window`
                : `no failed sign-ins · ${LOGIN_LOCK_THRESHOLD} within ${LOGIN_LOCK_MINUTES} min lock it for ${LOGIN_LOCK_MINUTES} min`
          }
          href={`${base}/security`}
          tone={lockedNow ? 'warn' : undefined}
        />
      </div>

      {!erased && (
        <p className="text-sm text-[var(--color-muted-fg)]">
          Did an email arrive?{' '}
          <a
            href={`/applications/${id}/email/logs?to=${encodeURIComponent(detail.endUser.email)}`}
            className="font-medium text-[var(--color-fg)] underline"
          >
            See every email sent to this address
          </a>
        </p>
      )}

      <EngagementTiles insights={insights} base={base} />

      <OnboardingAnswers
        applicationId={id}
        euid={euid}
        profile={insights?.profile ?? null}
        metadata={detail.endUser.metadata}
        canWrite={canWrite}
        erased={erased}
        saved={sp.profileSaved === '1'}
        error={typeof sp.profileError === 'string' ? sp.profileError : undefined}
      />

      <SignInSources insights={insights} base={base} />

      <section className="space-y-3">
        <SectionHeader
          title="Recent activity"
          description="Newest first: what this customer did, and what your team did to their account."
          action={
            <Link
              href={`${base}/security`}
              className="text-xs text-[var(--color-muted-fg)] underline underline-offset-2 hover:text-[var(--color-fg)]"
            >
              All activity →
            </Link>
          }
        />
        {events === null ? (
          <EmptyState
            variant="inline"
            title="Activity is not visible to your role"
            description="Only workspace owners and admins can see security events."
          />
        ) : events.length === 0 ? (
          <EmptyState
            variant="inline"
            title="No recorded events"
            description="Nothing for this customer in this product's most recent events."
          />
        ) : (
          <Card padded={false}>
            <ul className="divide-y divide-[var(--color-border)]">
              {events.slice(0, OVERVIEW_EVENTS_SHOWN).map((e) => (
                <li key={e.id} className="flex items-baseline justify-between gap-3 px-4 py-2.5">
                  <span className="min-w-0 truncate text-sm text-[var(--color-fg)]">
                    {humanizeEventType(e.type)}
                    {/* Who, when it was not this user: operators by email. */}
                    {e.actorType !== 'end_user' || e.actorId !== euid ? (
                      <span className="ml-2 text-xs text-[var(--color-muted-fg)]" title={e.actorId ?? undefined}>
                        {actorLabel(e, euid)}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 whitespace-nowrap text-xs text-[var(--color-muted-fg)]">
                    {formatDateTime(e.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </section>
    </div>
  );
}

/**
 * The support bar: one row of controls, each one API call.
 *
 * This is the part that was missing entirely. Before it, an operator holding
 * "I cannot sign in" could read a lockout counter and a device list and act on
 * neither: every actual remedy needed a developer with an API client.
 *
 * The two that put mail in somebody's inbox are dialogs rather than bare
 * buttons, and the reset asks for a reason, because at the recipient's end an
 * unrequested reset mail and an attacker who reached the panel look the same.
 */
function SupportBar({
  applicationId,
  euid,
  erased,
  email,
  emailVerified,
  canChangeEmail,
  done,
  error,
  seatsInUse,
}: {
  applicationId: string;
  euid: string;
  erased: boolean;
  email: string;
  emailVerified: boolean;
  canChangeEmail: boolean;
  done?: string | undefined;
  error?: string | undefined;
  /** Computers using one of the customer's licences. Null when they could not be read. */
  seatsInUse: { count: number; names: string[]; href: string } | null;
}): React.JSX.Element | null {
  // Every one of these is refused on a tombstone by the API. Rendering them
  // would offer an operator a row of buttons that all answer 410.
  if (erased) return null;

  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-[var(--color-fg)]">Support actions</h3>
        <p className="text-xs text-[var(--color-muted-fg)]">
          The common remedies, applied to this customer. Each one is recorded in the activity trail
          under your name.
        </p>
      </div>

      <SupportFeedback done={done} error={error} seatsInUse={seatsInUse} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionForm action={unlockAccount.bind(null, applicationId, euid)}>
          <SubmitButton className={supportBtnCls} pendingLabel="Unlocking…">
            Unlock account
          </SubmitButton>
        </ActionForm>

        {!emailVerified && (
          <Modal
            title="Re-send the verification email"
            description="Makes a new verification link and sends the email again, through this product's email settings."
            trigger="Resend verification"
            triggerClassName={supportBtnCls}
          >
            <ActionForm
              action={sendVerification.bind(null, applicationId, euid)}
              className="space-y-3"
            >
              <Field label="Reason" hint="Optional, recorded in the activity trail.">
                <input
                  type="text"
                  name="reason"
                  maxLength={280}
                  placeholder="customer says it never arrived"
                  className={supportInputCls}
                />
              </Field>
              <SubmitButton pendingLabel="Sending…">Send verification email</SubmitButton>
            </ActionForm>
          </Modal>
        )}

        <Modal
          title="Send a password-reset email"
          description="Starts the same reset the customer's own forgot-password link starts. The link goes to them by email. If this product cannot send email, you get the link to pass on yourself."
          trigger="Send password reset"
          triggerClassName={supportBtnCls}
        >
          <RevealActionForm action={sendPasswordReset.bind(null, applicationId, euid)} className="space-y-3">
            <Banner tone="warning">
              They did not ask for this. At their inbox it is indistinguishable from someone who got
              into your panel, so the reason below is recorded under your name.
            </Banner>
            <Field label="Reason" required hint="Recorded in the activity trail.">
              <input
                type="text"
                name="reason"
                required
                maxLength={280}
                placeholder="locked out, identity verified on call"
                className={supportInputCls}
              />
            </Field>
            <SubmitButton pendingLabel="Sending…">Send reset email</SubmitButton>
          </RevealActionForm>
        </Modal>

        {canChangeEmail && (
          <Modal
            title="Change this customer's email address?"
            description={`For a customer who mistyped their address. It is ${email} now.`}
            trigger="Change email"
            triggerClassName={supportBtnCls}
          >
            <ActionForm action={changeEmail.bind(null, applicationId, euid)} className="space-y-3">
              <Banner tone="warning">
                Be sure who is asking. Whoever reads the new address can reset the password and take over the
                account. The change is immediate, signs the customer out everywhere, and sends a notice to the
                old address when email can be sent.
              </Banner>
              <Field label="New email address" required>
                <input
                  type="email"
                  name="email"
                  required
                  maxLength={254}
                  autoComplete="off"
                  className={supportInputCls}
                />
              </Field>
              <Field label="Reason" required hint="Recorded in the activity trail.">
                <input
                  type="text"
                  name="reason"
                  required
                  maxLength={280}
                  placeholder="typo at checkout, order number checked"
                  className={supportInputCls}
                />
              </Field>
              <label className="flex items-start gap-2 text-sm text-[var(--color-fg)]">
                <input
                  type="checkbox"
                  name="confirmedWithCustomer"
                  className="mt-0.5 h-4 w-4 rounded border-[var(--color-border)]"
                />
                <span>
                  I have confirmed this address with the customer
                  <span className="block text-xs text-[var(--color-muted-fg)]">
                    Marks it verified. Leave it unticked and the customer confirms it from an email.
                  </span>
                </span>
              </label>
              <SubmitButton pendingLabel="Changing…">Change email address</SubmitButton>
            </ActionForm>
          </Modal>
        )}

        <ActionForm action={releaseAllDevices.bind(null, applicationId, euid, 'overview')}>
          <ConfirmButton
            variant="subtle"
            triggerClassName={supportBtnCls}
            title="Release every sign-in device?"
            confirm={resetDevicesText(seatsInUse)}
            confirmLabel="Release all sign-in devices"
          >
            Reset devices
          </ConfirmButton>
        </ActionForm>

        <ActionForm action={revokeAllSessions.bind(null, applicationId, euid)}>
          <ConfirmButton
            variant="subtle"
            triggerClassName={supportBtnCls}
            title="Sign out everywhere?"
            confirm="Ends every session, so they must sign in again. An access token already issued keeps working until it expires (15 minutes by default)."
            confirmLabel="Sign out everywhere"
          >
            Sign out everywhere
          </ConfirmButton>
        </ActionForm>
      </div>
    </Card>
  );
}

/** What "Reset devices" does, and what it leaves alone when the customer has computers using a licence. */
function resetDevicesText(seatsInUse: { count: number; names: string[] } | null): string {
  const base =
    'Frees every active sign-in device slot and signs them out on those devices, so their next sign-in from any device is admitted. Blocked devices are left blocked.';
  if (seatsInUse === null || seatsInUse.count === 0) return base;
  const named = seatsInUse.names.length > 0 ? ` (${seatsInUse.names.slice(0, 3).join(', ')})` : '';
  return `${base} It does not free licence seats: ${plural(seatsInUse.count, 'computer')}${named} keep${seatsInUse.count === 1 ? 's' : ''} using a licence. To free one of those, use Free this seat on the Devices tab.`;
}

const supportBtnCls =
  'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]';

const supportInputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-fg)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)]';
