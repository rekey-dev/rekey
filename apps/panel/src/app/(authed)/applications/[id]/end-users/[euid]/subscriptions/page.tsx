/**
 * End-user Subscriptions, what they are paying for, what they have paid, and
 * what has been issued to them.
 *
 * An OWNER or ADMIN can grant a subscription here, and cancel one. Granting was
 * super-admin-only until the tenant routes existed, because it is the one
 * billing write that CREATES entitlement on an assertion rather than following
 * money that demonstrably moved, so two things gate that affordance: the
 * operator's role, and `TENANT_SUBSCRIPTION_GRANTS`, which a deployment that
 * sells to the workspaces it hosts sets to `disabled`. Both are checked here
 * for the button and again by the API for the action. Cancelling is gated by
 * role only: it removes entitlement and fails safe.
 *
 * Three things this page has to say that the tables cannot:
 *
 *  - An empty list does not mean "not entitled". An Application with a default
 *    plan resolves FEATURE entitlements for users with no subscription at all,
 *    and no row exists to show for it.
 *  - A subscription carried by an inbound-only provider is managed somewhere
 *    else, and cancelling it here would be refused
 *    (`SUBSCRIPTION_MANAGED_EXTERNALLY`). Said in place of the button rather
 *    than discovered by pressing one.
 *  - Granting is not charging. "Grant subscription" reads to a support agent
 *    like "bill them for a subscription", and the two are opposite mistakes, so
 *    the dialog says outright that no money is collected.
 */

import * as React from 'react';
import Link from '@/components/Link';
import {
  apiGet,
  getApplication,
  getMe,
  getSubscriptionGrantsMode,
  readErrorFlash,
  type PlanRow,
  unlessBusy,
} from '@/lib/api';
import { errorMessage } from '@/lib/error-message';
import { ApiErrorText } from '@/components/api-error';
import { cancelEffect } from '@rekey.dev/shared-types';
import type { Page } from '@/lib/paginate';
import { formatDate, formatDateTime } from '@/lib/date';
import { formatMoney } from '@/lib/format';
import { subscriptionPriceLabel } from '@/lib/subscription-price';
import { SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD, RowLink } from '@/components/Table';
import { Badge } from '@/components/Badge';
import { StatusPill } from '@/components/StatusPill';
import { EmptyState } from '@/components/EmptyState';
import { Banner } from '@/components/Banner';
import { Modal } from '@/components/Modal';
import { MoreOptions } from '@/components/MoreOptions';
import { Field } from '@/components/Field';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { ConfirmButton } from '@/components/ConfirmButton';
import { cancelSubscription, grantSubscription, setEntitlementOverrides } from '../actions';
import { grantPlanOptions, type HeldSubscription } from '@/lib/grant-currencies';
import { BillingHistory, SubscriptionHistory } from './BillingHistory';
import { GrantPlanFields } from './GrantPlanFields';
import { getEndUserBilling, type SubscriptionRow } from '../shared';
import { savedStateKey } from '@/lib/saved-state-key';

/**
 * Providers that host no checkout and only receive events. A subscription on
 * one of these is authoritative somewhere else; Rekey mirrors it.
 */
const INBOUND_ONLY_PROVIDERS = new Set(['external']);

/**
 * How many subscription rows load their history into a dialog. Each one is a
 * request made while the page renders, so the rest link to the billing log.
 */
const EMBEDDED_HISTORIES = 5;

/** Statuses a cancel can still act on. */
const CANCELLABLE = new Set(['ACTIVE', 'PAST_DUE', 'TRIALING', 'PENDING']);

const GRANT_ERR: Record<string, string> = {
  PLAN_REQUIRED: 'Pick a plan.',
  NOTE_REQUIRED: 'Say why this is being granted. It goes in the audit trail.',
  PLAN_NOT_FOUND: 'That plan no longer exists in this product.',
  BILLING_ORGANIZATION_REQUIRED:
    'This product bills per team account, so a grant has to name one. Granting to one person is not possible while it bills team accounts.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can grant a subscription.',
  APP_ACCESS_DENIED: 'Your access to this product does not allow billing changes.',
  TENANT_SUBSCRIPTION_GRANTS_DISABLED:
    'Granting subscriptions from the panel is switched off on this server. Whoever runs it controls this with the TENANT_SUBSCRIPTION_GRANTS setting.',
  ORGANIZATION_NOT_FOUND: 'That team account does not belong to this product.',
  END_USER_ERASED:
    'This customer was erased. Nothing can be granted to an erased account, and an erasure cannot be undone.',
  SUBSCRIPTION_PERIOD_END_IN_PAST: 'The period end has to be in the future.',
  BILLING_PLAN_CURRENCY_UNAVAILABLE:
    'That plan has no price in the currency you picked. Its prices may have changed since this page loaded. Pick the plan again and choose one of the currencies it lists.',
  BILLING_SUBSCRIPTION_PRICE_UNSETTLED:
    'This customer has a subscription to that plan which a checkout opened and nobody has paid yet. Its price is settled by that checkout, so a grant cannot name a currency for it. Nothing was changed. Grant again at the plan default, or wait for the checkout to be paid or to expire.',
  BILLING_SUBSCRIPTION_CURRENCY_KEPT:
    'This customer already has a live subscription to that plan in another currency, and a subscriber keeps their currency for the life of the subscription. Nothing was changed. To bill them in a different currency, cancel that subscription and grant again.',
};

// Codes with panel copy: the panel's own checks and the access refusals. An
// API refusal of the override itself renders the API's message and fix from
// the error flash instead, since one code covers a dozen distinct causes.
const OVERRIDE_ERR: Record<string, string> = {
  OVERRIDE_EMPTY: 'Add at least one row.',
  OVERRIDE_KEY_INVALID:
    'Pick a kind, and give the key as up to 64 letters, digits, dots, colons, dashes or underscores.',
  SUBSCRIPTION_NOT_FOUND: 'That subscription no longer exists for this customer.',
  APP_ACCESS_DENIED: 'Your access to this product does not allow billing changes.',
  SCOPE_INSUFFICIENT: 'Your access to this workspace does not include changing billing.',
  // ENTITLEMENT_OVERRIDE_INVALID and SUBSCRIPTION_NOT_ENTITLING are deliberately
  // NOT mapped: ApiErrorText shows the API's own message and fix only for a
  // code with no panel copy, and for these two the API's words are the ones
  // that name the actual cause.
};

const CANCEL_ERR: Record<string, string> = {
  SUBSCRIPTION_NOT_FOUND: 'That subscription no longer exists for this customer.',
  SUBSCRIPTION_MANAGED_EXTERNALLY:
    'This subscription is run by your own billing system. Cancel it there; Rekey updates it here when your system reports the change.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can cancel a subscription.',
  APP_ACCESS_DENIED: 'Your access to this product does not allow billing changes.',
  PROVIDER_CANCEL_FAILED:
    'The payment provider refused the cancellation. Check your account with that provider, and the Activity page.',
};

export default async function EndUserSubscriptionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; euid: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, euid } = await params;
  const sp = await searchParams;
  const granted = typeof sp.granted === 'string' ? sp.granted : undefined;
  const canceled = typeof sp.canceled === 'string' ? sp.canceled : undefined;
  const grantError = typeof sp.grantError === 'string' ? sp.grantError : undefined;
  const cancelError = typeof sp.cancelError === 'string' ? sp.cancelError : undefined;
  const overridesApplied = typeof sp.overrides === 'string' ? Number(sp.overrides) : null;
  const overridesChanged = sp.changed !== '0';
  const overrideSub = typeof sp.sub === 'string' ? sp.sub : undefined;
  // The overrides dialog is the only form on this page that redirects with
  // `?error=`, and `sub` names the row whose dialog reopens (see Modal).
  const overrideError = overrideSub !== undefined && typeof sp.error === 'string' ? sp.error : undefined;
  const overrideFlash = await readErrorFlash(overrideError);

  const [billing, application, me, grantsMode] = await Promise.all([
    getEndUserBilling(id, euid),
    getApplication(id),
    getMe(),
    getSubscriptionGrantsMode(),
  ]);

  // Both, not either: hiding the affordance is a usability choice, and the API
  // enforces the same floor on its own.
  //
  // Cancel is NOT gated by `grantsMode`. That switch is about the write which
  // creates entitlement; cancelling removes it and fails safe, and the API
  // leaves the cancel route open when the switch is off. Hiding Cancel here
  // would leave a `disabled` deployment unable to cancel from the panel while
  // the operator MCP tool still could.
  const isOperatorAdmin = me.activeRole === 'OWNER' || me.activeRole === 'ADMIN';
  const canGrant = grantsMode === 'enabled' && isOperatorAdmin;
  const canCancel = isOperatorAdmin;
  // Overrides are a billing write with no role floor: OWNER/ADMIN, or a MEMBER
  // holding APP_ADMIN or APP_BILLING on this Application. The panel has no
  // per-application grant helper, so every member sees the control; a viewer's
  // attempt is refused by the API with a mapped message. Hiding it from members
  // would strand the billing role this route exists for.
  const canAdjust = isOperatorAdmin || me.activeRole === 'MEMBER';

  // Only fetched when there is a form to fill. The picker offers active plans;
  // the API accepts withdrawn ones too, but offering the whole historical
  // catalogue in a dropdown is how the wrong one gets picked.
  const plans = canGrant
    ? await apiGet<Page<PlanRow>>(
        `/api/v1/tenant/applications/${encodeURIComponent(id)}/plans?limit=100`,
        { interruptOnAccessError: false },
      )
        .then((p) => p.items.filter((pl) => pl.active))
        .catch(unlessBusy(() => [] as PlanRow[]))
    : [];

  if (billing === null) {
    // Every table on this tab is a claim about what the customer has bought.
    // Rendering three empty ones because the request failed says they have
    // bought nothing, to an operator holding a ticket about a payment.
    return (
      <div className="space-y-4">
        <SectionHeader title="Subscriptions" />
        <Banner tone="error">
          Billing could not be read for this customer. Either the request failed, or your access to this
          product does not cover billing. This is <strong>not</strong> an empty billing history.
          Reload; if it persists, check the API and your access.
        </Banner>
      </div>
    );
  }

  const defaultPlanSlug = application.billingConfig.defaultPlanSlug ?? null;
  const hasExternal = billing.subscriptions.some(
    (s) => s.provider !== null && INBOUND_ONLY_PROVIDERS.has(s.provider),
  );

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <SectionHeader
          title="Subscriptions"
          count={`(${billing.subscriptions.length})`}
          description="Most recent 100, newest first."
          action={
            canGrant ? (
              <GrantForm
                applicationId={id}
                euid={euid}
                plans={plans}
                held={billing.subscriptions.map((s) => ({
                  planSlug: s.plan.slug,
                  status: s.status,
                  currency: s.price?.currency ?? null,
                }))}
                error={grantError}
                keptPlanSlug={typeof sp.planSlug === 'string' ? sp.planSlug : undefined}
                keptCurrency={typeof sp.currency === 'string' ? sp.currency : undefined}
                keptPeriodEnd={typeof sp.periodEnd === 'string' ? sp.periodEnd : undefined}
              />
            ) : undefined
          }
        />

        {granted === '1' && (
          <Banner tone="success">
            Subscription granted. Everything the plan includes is available to them now, and your
            app has been notified.
          </Banner>
        )}
        {granted === 'already' && (
          <Banner tone="info">
            Nothing to do: this customer already has that plan. Granting again does not
            extend a live period; to move it to a new term, cancel it and grant again.
          </Banner>
        )}
        {canceled === 'period-end' && (
          <Banner tone="success">
            Cancellation scheduled. They keep everything the plan includes until the end of the paid
            period.
          </Banner>
        )}
        {canceled === 'now' && (
          <Banner tone="success">Subscription cancelled immediately. They no longer have what the plan included.</Banner>
        )}
        {/* `grantError` renders inside the modal, which reopens on it, showing
            it here as well put the same message twice, one copy behind the
            backdrop. */}
        {cancelError && <Banner tone="error">{errorMessage(CANCEL_ERR, cancelError)}</Banner>}
        {overridesApplied !== null && !Number.isNaN(overridesApplied) && overridesChanged && (
          <Banner tone="success">
            {overridesApplied === 1 ? 'One item' : `${overridesApplied} items`} of what is included adjusted for
            this subscription. Feature and usage values apply the next time your app checks them; a credit
            allowance applies at the next renewal, and an already-issued licence keeps its seat count.
          </Banner>
        )}
        {overridesApplied !== null && !Number.isNaN(overridesApplied) && !overridesChanged && (
          <Banner tone="info">
            Nothing changed. The values sent match what this subscription already gets, or you removed
            changes that were not set.
          </Banner>
        )}
        {/* `overrideError` renders inside the row's dialog, which reopens on it. */}

        {hasExternal && (
          <Banner tone="info">
            One or more of these is run by your own billing system, which reports changes to Rekey.
            Rekey shows its status here but cannot cancel it. Cancel it in your billing system.
          </Banner>
        )}

        {billing.subscriptions.length === 0 ? (
          <EmptyState
            variant="inline"
            title="No subscriptions"
            description={
              defaultPlanSlug
                ? `This customer still gets what is included in the product's default plan (${defaultPlanSlug}). A default plan has no subscription, so there is no row here for it.`
                : 'This customer has no subscription, and the product has no default plan, so no plan applies to them.'
            }
          />
        ) : (
          <Table minWidth="min-w-[48rem]">
            <THead>
              <TR>
                <TH>Plan</TH>
                <TH>Status</TH>
                <TH>Provider</TH>
                <TH>Renews</TH>
                <TH>Started</TH>
                <TH align="right">
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {billing.subscriptions.map((s, index) => (
                <TR key={s.id} hover>
                  <TD>
                    <span className="font-medium text-[var(--color-fg)]">{s.plan.name}</span>{' '}
                    <span className="font-mono text-xs text-[var(--color-muted-fg)]">
                      {s.plan.slug}
                    </span>
                    {s.beneficiaryOrgId && (
                      <Badge tone="info" className="ml-1.5">
                        team
                      </Badge>
                    )}
                    <div className="text-[11px] text-[var(--color-muted-fg)]">
                      {subscriptionPriceLabel(s)}
                    </div>
                    <OverrideChips overrides={s.entitlementOverrides} />
                  </TD>
                  <TD>
                    <StatusPill status={s.status} />
                  </TD>
                  <TD muted className="text-xs">
                    {s.provider ?? '—'}
                    {s.provider !== null && INBOUND_ONLY_PROVIDERS.has(s.provider) && (
                      <div className="text-[11px]">managed externally</div>
                    )}
                  </TD>
                  <TD muted className="text-xs">
                    {s.cancelAt
                      ? `cancels ${formatDate(s.cancelAt)}`
                      : s.currentPeriodEnd
                        ? formatDate(s.currentPeriodEnd)
                        : '—'}
                    {s.accessEndsAt != null && (
                      <div className="text-[11px]">access ends {formatDate(s.accessEndsAt)}</div>
                    )}
                    {s.cancelReason !== null && (
                      <div className="text-[11px]" title={s.cancelFeedback ?? undefined}>
                        Reason: {s.cancelReason.replaceAll('_', ' ')}
                        {s.cancelFeedback !== null && <span className="block italic">“{s.cancelFeedback}”</span>}
                      </div>
                    )}
                  </TD>
                  <TD muted className="text-xs">
                    {formatDate(s.createdAt)}
                  </TD>
                  <TD align="right">
                    <div className="flex items-center justify-end gap-2">
                      {index < EMBEDDED_HISTORIES ? (
                        <SubscriptionHistory applicationId={id} subscriptionId={s.id} planName={s.plan.name} />
                      ) : (
                        <Link
                          href={`/applications/${id}/billing-log?view=all&subscriptionId=${encodeURIComponent(s.id)}`}
                          className="text-xs text-[var(--color-primary)] underline underline-offset-2"
                        >
                          History<span className="sr-only"> of the {s.plan.name} subscription</span>
                        </Link>
                      )}
                      {canAdjust && (
                        <OverridesForm
                          applicationId={id}
                          euid={euid}
                          subscription={s}
                          error={overrideSub === s.id ? overrideError : undefined}
                          detail={overrideSub === s.id ? overrideFlash.detail : undefined}
                          fix={overrideSub === s.id ? overrideFlash.fix : undefined}
                        />
                      )}
                      {canCancel && <CancelAction applicationId={id} euid={euid} subscription={s} />}
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>

      <section className="space-y-3">
        <SectionHeader
          title="Payments"
          count={`(${billing.payments.length})`}
          description="Most recent 50, newest first. Open one to refund it or see its history."
        />
        {billing.payments.length === 0 ? (
          <EmptyState variant="inline" title="No payments recorded" />
        ) : (
          <Table minWidth="min-w-[48rem]">
            <THead>
              <TR>
                <TH>When</TH>
                <TH align="right">Amount</TH>
                <TH>Status</TH>
                <TH>Description</TH>
                <TH>Provider ref</TH>
              </TR>
            </THead>
            <TBody>
              {billing.payments.map((p) => (
                <TR key={p.id} hover className="relative cursor-pointer">
                  <TD className="whitespace-nowrap text-xs">
                    <RowLink href={`/applications/${id}/payments/${encodeURIComponent(p.id)}`} wholeRow>
                      {formatDateTime(p.createdAt)}
                    </RowLink>
                  </TD>
                  <TD align="right" mono className="tabular-nums">
                    {formatMoney(p.amount, p.currency)}
                  </TD>
                  <TD>
                    <StatusPill status={p.status} />
                  </TD>
                  <TD muted className="max-w-[12rem] truncate text-xs">
                    {p.description ?? '—'}
                  </TD>
                  <TD muted mono className="max-w-[12rem] truncate text-[11px]">
                    {p.providerPaymentId ?? '—'}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </section>

      <BillingHistory applicationId={id} endUserId={euid} />

      <section className="space-y-3">
        <SectionHeader
          title="Licences"
          count={`(${billing.licenses.length})`}
          description="Licence keys issued to this customer. The computers using them are on the Devices tab."
          action={
            billing.licenses.length > 0 ? (
              <Link
                href={`/applications/${id}/licenses?customer=${encodeURIComponent(euid)}`}
                className="text-xs text-[var(--color-muted-fg)] underline underline-offset-2 hover:text-[var(--color-fg)]"
              >
                Open in Licences →
              </Link>
            ) : undefined
          }
        />
        {billing.licenses.length === 0 ? (
          <EmptyState variant="inline" title="No licences issued" />
        ) : (
          <Table minWidth="min-w-[48rem]">
            <THead>
              <TR>
                <TH>Key</TH>
                <TH>Plan</TH>
                <TH>Kind</TH>
                <TH>Status</TH>
                <TH align="right">Seats</TH>
                <TH>Expires</TH>
              </TR>
            </THead>
            <TBody>
              {billing.licenses.map((l) => (
                <TR key={l.id} hover>
                  <TD mono>
                    {l.keyPrefix}…
                    {l.organizationId && (
                      <Badge tone="info" className="ml-1.5">
                        team
                      </Badge>
                    )}
                  </TD>
                  <TD muted className="text-xs">
                    {l.plan?.name ?? '—'}
                  </TD>
                  <TD muted className="text-xs">
                    {l.kind.toLowerCase()}
                  </TD>
                  <TD>
                    <StatusPill status={l.status} />
                  </TD>
                  <TD align="right" muted className="text-xs tabular-nums">
                    {l.seatsAllowed ?? '—'}
                  </TD>
                  <TD muted className="text-xs">
                    {l.expiresAt ? formatDate(l.expiresAt) : 'never'}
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

/**
 * Grant a subscription with nothing behind it but the operator's word.
 *
 * The confirmation copy says what it is NOT, no money is collected, nothing is
 * charged, because "grant subscription" reads to a support agent like
 * "charge them for a subscription", and the two are opposite mistakes.
 */
function GrantForm({
  applicationId,
  euid,
  plans,
  held,
  error,
  keptPlanSlug,
  keptCurrency,
  keptPeriodEnd,
}: {
  applicationId: string;
  euid: string;
  plans: PlanRow[];
  held: HeldSubscription[];
  error?: string | undefined;
  /** Echoed back on a refusal so the form is not lost. The note is not, see `grantSubscription`. */
  keptPlanSlug: string | undefined;
  keptCurrency: string | undefined;
  keptPeriodEnd: string | undefined;
}): React.JSX.Element {
  if (plans.length === 0) {
    return (
      <span className="text-xs text-[var(--color-muted-fg)]">
        No active plans to grant.{' '}
        <Link
          href={`/applications/${applicationId}/plans`}
          className="underline underline-offset-2 hover:text-[var(--color-fg)]"
        >
          Create one
        </Link>
      </span>
    );
  }
  return (
    <Modal
      modalKey="grant"
      title="Grant a subscription"
      description="Starts a subscription to a plan with no payment provider behind it: an invoiced sale, a bank transfer, a free account you give away, or a move from another billing system. No money is collected and nothing is charged."
      trigger="Grant subscription"
    >
      <ActionForm
        key={savedStateKey({ keptPlanSlug, keptCurrency, keptPeriodEnd })}
        action={grantSubscription.bind(null, applicationId, euid)}
        className="space-y-3"
      >
        {error && <Banner tone="error">{errorMessage(GRANT_ERR, error)}</Banner>}
        <GrantPlanFields plans={grantPlanOptions(plans)} held={held} keptPlanSlug={keptPlanSlug} keptCurrency={keptCurrency} />
        <Field
          label="Reason"
          required
          hint="Recorded on the subscription and in the security log. Required here, because a free subscription with no reason is hard to explain six months later."
        >
          <input
            type="text"
            name="note"
            required
            maxLength={500}
            placeholder="paid by bank transfer, INV-4012"
            className={inputCls}
          />
        </Field>
        <MoreOptions
          form="customer-subscription-grant"
          summary="End date"
          mustOpen={Boolean(keptPeriodEnd) || error === 'SUBSCRIPTION_PERIOD_END_IN_PAST'}
        >
        <Field
          label="Period ends"
          hint="Optional. Leave it blank and the grant has no end. A grant does not renew and nothing expires it, so a free account stays free until somebody cancels it. Set a date to make it end then. Cancelling a grant with no end date takes effect immediately, because there is no paid period left to run out."
        >
          <input
            type="date"
            name="currentPeriodEnd"
            defaultValue={keptPeriodEnd ?? ""}
            min={new Date().toISOString().slice(0, 10)}
            className={inputCls}
          />
        </Field>
        </MoreOptions>
        <SubmitButton pendingLabel="Granting…">Grant subscription</SubmitButton>
      </ActionForm>
    </Modal>
  );
}

/** Current overrides as compact chips under the plan name. */
function OverrideChips({ overrides }: { overrides: Record<string, unknown> | null }): React.JSX.Element | null {
  const entries = Object.entries(overrides ?? {});
  if (entries.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <Badge key={k} tone="warning" className="font-mono text-[10px] font-normal" title="Overrides the plan for this subscription only">
          {k} = {typeof v === 'object' ? JSON.stringify(v) : String(v)}
        </Badge>
      ))}
    </div>
  );
}

const OVERRIDE_ROWS = 3;

/**
 * Adjust what one subscription grants without minting a private plan.
 *
 * The dialog carries the two facts an operator gets wrong: the map is sparse,
 * so only the rows sent change; and already-materialised grants are not
 * retroactive, so a raised credit allowance lands at the next renewal, not now.
 */
function OverridesForm({
  applicationId,
  euid,
  subscription,
  error,
  detail,
  fix,
}: {
  applicationId: string;
  euid: string;
  subscription: SubscriptionRow;
  error?: string | undefined;
  /** The API's own message and fix for `error`, from the error flash. */
  detail?: string | undefined;
  fix?: string | undefined;
}): React.JSX.Element {
  const existing = Object.entries(subscription.entitlementOverrides ?? {});
  return (
    <Modal
      modalKey="sub"
      modalValue={subscription.id}
      title="Adjust what is included"
      description="Change what the plan gives for this one subscription. Each row names something the plan already includes and the value this customer gets instead; leave the value empty to remove a change. Feature and usage values apply immediately; a credit allowance applies at the next renewal; an issued licence keeps its seat count."
      trigger="Adjust"
    >
      <ActionForm action={setEntitlementOverrides.bind(null, applicationId, euid, subscription.id)} className="space-y-3">
        {error && (
          <Banner tone="error">
            <ApiErrorText code={error} detail={detail} fix={fix} map={OVERRIDE_ERR} fallback="The API refused the change." />
          </Banner>
        )}
        {existing.length > 0 && (
          <div className="text-xs text-[var(--color-muted-fg)]">
            Changed for this subscription:{' '}
            {existing.map(([k, v]) => (
              <code key={k} className="mr-1.5 font-mono">
                {k}={String(v)}
              </code>
            ))}
          </div>
        )}
        {Array.from({ length: OVERRIDE_ROWS }).map((_, i) => (
          <div key={i} className="grid grid-cols-[7rem_1fr_1fr] gap-2">
            <select name="kind" defaultValue={i === 0 ? 'FEATURE' : ''} className={inputCls} aria-label="Kind">
              <option value="">Choose a kind…</option>
              <option value="FEATURE">Feature</option>
              <option value="CREDIT">Credits</option>
              <option value="LICENSE">Licence</option>
              <option value="USAGE">Usage</option>
            </select>
            <input type="text" name="key" placeholder="max_devices" className={inputCls} aria-label="Item key, as written under What is included on the plan" />
            <input type="text" name="value" placeholder="value, or empty to remove" className={inputCls} aria-label="Value" />
          </div>
        ))}
        <p className="text-[11px] text-[var(--color-muted-fg)]">
          Values: a number, <code className="font-mono">true</code>/<code className="font-mono">false</code>, or text; the literal words true, false and null cannot be stored as text. Keys may contain colons. Rows with no key are ignored.
        </p>
        <SubmitButton pendingLabel="Applying…">Apply changes</SubmitButton>
      </ActionForm>
    </Modal>
  );
}

/**
 * Cancel one subscription.
 *
 * The dialog has to say which cancel it is. A provider-backed subscription is
 * cancelled at the provider; a granted one ends locally; one carried by an
 * inbound-only provider cannot be cancelled here at all, and saying so beats
 * letting the operator discover it from a 409.
 */
function CancelAction({
  applicationId,
  euid,
  subscription,
}: {
  applicationId: string;
  euid: string;
  subscription: SubscriptionRow;
}): React.JSX.Element | null {
  if (!CANCELLABLE.has(subscription.status)) return null;

  if (subscription.provider !== null && INBOUND_ONLY_PROVIDERS.has(subscription.provider)) {
    return (
      <span
        className="text-xs text-[var(--color-muted-fg)]"
        title="Your own billing system runs this subscription. Cancel it there and Rekey updates it here when your system reports the change."
      >
        managed externally
      </span>
    );
  }

  // `cancelEffect` is exported from shared-types for exactly this: one rule,
  // read by the server that applies it and by the UI that has to describe it
  // BEFORE the call is made. Guessing here is how the copy and the behaviour
  // drift apart, and they would have, immediately: a granted subscription is
  // open-ended by default, so `currentPeriodEnd` is null and cancelling it
  // stops access on the spot. "Cancels at the end of the paid period" would
  // have been a promise the button breaks the moment it is pressed.
  const effect = cancelEffect(subscription);
  const timing =
    effect === 'period-end'
      ? `They keep what the plan includes until ${
          subscription.currentPeriodEnd ? formatDate(subscription.currentPeriodEnd) : 'the end of the paid period'
        }, which is what happens when the customer cancels it themselves.`
      : 'There is no paid period left to run out, so access stops immediately. What the plan includes is taken away the moment you confirm.';
  const where =
    subscription.provider === null
      ? 'No payment provider is behind this subscription, so it ends locally.'
      : `This subscription is carried by ${subscription.provider}, so it is cancelled there too.`;

  return (
    <ActionForm action={cancelSubscription.bind(null, applicationId, euid, subscription.id)}>
      <ConfirmButton
        title={effect === 'period-end' ? 'Cancel at the end of the period?' : 'Cancel immediately?'}
        confirm={`${where} ${timing}`}
        confirmLabel={effect === 'period-end' ? 'Cancel at period end' : 'Cancel now'}
      >
        Cancel
      </ConfirmButton>
    </ActionForm>
  );
}

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-fg)] focus:border-[var(--color-primary)] focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)]';
