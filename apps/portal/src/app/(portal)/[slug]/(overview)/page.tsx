import { isEntitlingStatus, type CancelReason } from '@rekey.dev/shared-types';
import * as React from 'react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cancelCopy } from '@/lib/cancel-copy';
import { billingOrganization, planReviewPath } from '@/lib/billing-subject';
import { activeOrganizationOf, organizationPath } from '@/lib/organizations';
import { managedElsewhere } from '@/lib/provider-capabilities';
import { getPortalConfig, supportLink } from '@/lib/config';
import { checkoutLocale } from '@/lib/checkout-format';
import {
  PORTAL_TIME_ZONE,
  formatDate,
  formatMoney,
  planGives,
  planPriceBesideName,
  refundLine,
  subscriptionPriceLabel,
} from '@/lib/format';
import { planOffer } from '@/lib/plan-offer';
import { planSwitchPath, switchableSubscription } from '@/lib/plan-switch';
import { getPortalUser, portalClientFor } from '@/lib/session';
import { redirectWhileTwoFactorOutstanding } from '@/lib/two-factor';
import { redirectWhileProfileOutstanding } from '@/lib/profile-completion';
import { cancelSubscriptionAction, resumeSubscriptionAction, updatePaymentMethodAction } from '@/lib/actions';
import { cardUpdateFor } from '@/lib/payment-method';
import { KeepPlanButton } from '@/components/keep-plan-button';
import { Banner } from '@/components/banner';
import { CheckoutActivation } from '@/components/checkout-activation';
import { Card } from '@/components/card';
import { StatusBadge } from '@/components/status-badge';
import { ConfirmSubmit } from '@/components/confirm-submit';
import { SubmitButton } from '@/components/submit-button';
import { CreditsCard, EntitlementsCard, UsageCard } from '@/components/account-usage-cards';
import { entitlements, licenses, recentCredits, trialEligibility, usageRemaining } from '@/lib/account-usage';
import { FREE_PLAN_STARTED, freePlanErrorCopy, trialNote } from '@/lib/account-usage-copy';
import { startFreePlanAction } from '@/lib/free-tier-actions';
import { DOWNLOAD_UNAVAILABLE, accountDownloads, visitorPlatform } from '@/lib/account-downloads';
import { machinesOfLiveLicenses } from '@/lib/license-machines';
import { MACHINE_REMOVED, isLicenseMachineError, licenseMachineErrorCopy } from '@/lib/license-machines-copy';
import type { PortalConfig } from '@/lib/config';
import { DesktopDownloadCard, DesktopLicenseCard } from '@/components/desktop-account';

/**
 * Checkout / cancel failures, translated for the merchant's customer.
 *
 * Audience rule from not-found.tsx applies: no error codes, and none of the
 * API's operator `fix` text, "configure a provider in Panel → Billing" is an
 * instruction the person reading this cannot act on. Each string says what it
 * means for them instead.
 *
 * BILLING_CREDENTIALS_NOT_CONFIGURED matters most: with the stub providers
 * gone, an app whose operator hasn't connected a provider now fails EVERY
 * subscribe click. Left generic, that reads as "try again" and the customer
 * loops forever on an error no retry can clear.
 */
const CHECKOUT_ERR: Record<string, string> = {
  PAYMENT_UPDATE_NOT_AVAILABLE:
    'Your payment method can’t be changed from here. Use the link in the email from the payment provider.',
  BILLING_CREDENTIALS_NOT_CONFIGURED:
    'Payments aren’t set up here yet, so checkout isn’t available.',
  // The payment option picked is not on offer (any more). Refused rather than
  // quietly swapped for another processor the buyer did not choose.
  BILLING_PROVIDER_NOT_AVAILABLE:
    'That payment option isn’t available here any more. Reload the page and choose another.',
  BILLING_PROVIDER_INBOUND_ONLY:
    'That payment option isn’t available here any more. Reload the page and choose another.',
  // Portal-side code: the router found no provider that can take a buyer, and
  // the buyer picked none, so there is nothing else to choose.
  CHECKOUT_UNAVAILABLE: 'Checkout isn’t available here, so plans can’t be bought on this page.',
  PLAN_NOT_FOUND: 'That plan isn’t available any more.',
  PLAN_INACTIVE: 'That plan isn’t available any more.',
  // Portal-side code: the catalogue says a checkout for this plan would be refused.
  PLAN_UNAVAILABLE: 'That plan can’t be bought here right now.',
  // A subscriber is never moved to another currency, and theirs can no longer
  // be charged. Only the business can repair it.
  BILLING_CURRENCY_CONFLICT:
    'Your subscription is billed in a currency that can’t be charged here right now, so a new checkout can’t be started. Nothing was charged.',
  BILLING_NO_PROVIDER_FOR_CURRENCY:
    'That plan can’t be paid for in your currency here right now. Nothing was charged.',
  BILLING_ORGANIZATION_REQUIRED:
    'This plan is billed to your team, so a team owner or admin has to start it.',
  // One string, two binder states: a paid subscription and an unfinished
  // checkout both raise this, and the old text ("It needs to be canceled")
  // told a buyer who had never paid to cancel something that does not exist.
  BILLING_PROVIDER_SWITCH_BLOCKED:
    'You already have a subscription or an unfinished checkout with a different payment provider. That one has to finish first. If you meant to keep it, choose that same provider here; otherwise cancel it before starting this one.',
  // Same two binder states as the code above, and this one is now the more
  // likely of the two to be reached: checkout answers "the bound provider is
  // gone" before it judges the provider you picked.
  BILLING_BOUND_PROVIDER_UNAVAILABLE:
    'The payment provider holding your subscription or unfinished checkout isn’t available here any more, so a new one can’t be started.',
  BILLING_SUBSCRIPTION_SUBJECT_CONFLICT:
    'You already have this plan on another account of yours. It has to be cancelled and finish before you can start it here.',
  BILLING_ALREADY_SUBSCRIBED:
    'You already have that plan, so there is nothing to buy. If you cancelled it and want to keep it, use “Keep my plan” below.',
  SUBSCRIPTION_RESUME_NOT_AVAILABLE:
    'Your payment provider ended this subscription when it was cancelled, so it can’t be switched back on. It works until the date shown; you can subscribe again after that.',
  BILLING_SUBSCRIPTION_PAUSED:
    'Your subscription to that plan is paused with the payment provider. Resume it there, or cancel it below, before buying it again.',
  SUBSCRIPTION_NOT_FOUND: 'We couldn’t find that subscription. It may already be cancelled.',
  SUBSCRIPTION_NOT_CANCELABLE: 'That was a one-time purchase, so there is nothing to cancel. It will not bill again.',
  SUBSCRIPTION_MANAGED_EXTERNALLY:
    'This subscription is managed through your billing account, not here. Cancel it there and this page updates shortly after.',
};

const CANCEL_REASON_OPTIONS: ReadonlyArray<readonly [CancelReason, string]> = [
  ['too_expensive', 'It costs too much'],
  ['missing_features', 'It is missing something I need'],
  ['switched_service', 'I switched to something else'],
  ['unused', 'I am not using it'],
  ['too_complex', 'It is too hard to use'],
  ['low_quality', 'It did not work well enough'],
  ['customer_service', 'Support did not help'],
  ['other', 'Something else'],
];

function homeErrorCopy(code: string): string {
  if (code === DOWNLOAD_UNAVAILABLE) return 'That download link has expired or is no longer available. Use the download button again.';
  if (isLicenseMachineError(code)) return licenseMachineErrorCopy(code);
  return CHECKOUT_ERR[code] ?? 'Something went wrong. Please try again.';
}

async function desktopLicenses(config: PortalConfig, accessToken: string) {
  const live = ((await licenses(config, accessToken)) ?? []).filter((l) => l.status === 'ACTIVE');
  if (live.length === 0) return null;
  return { licenses: live, ...(await machinesOfLiveLicenses(config, accessToken, live)) };
}

/** A credit pack or a perpetual licence bills once, so there is nothing to cancel. Mirrors the API's isOneTimePlan. */
function ShortcutCard({ title, text, href, action }: { title: string; text: string; href: string; action: string }): React.JSX.Element {
  return (
    <Card className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        <h2 className="portal-section-title">{title}</h2>
        <p className="mt-0.5 text-sm text-[var(--color-muted-fg)]">{text}</p>
      </div>
      <a
        href={href}
        className="inline-flex min-h-11 flex-none items-center rounded-md border border-[var(--color-border)] px-4 text-sm font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] sm:min-h-10"
      >{action}</a>
    </Card>
  );
}

function boughtOnce(plan: { kind: string; licenseKind: string | null } | undefined): boolean {
  return plan?.kind === 'CREDIT' || (plan?.kind === 'LICENSE' && plan.licenseKind !== 'TIMED');
}

export default async function DashboardPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { slug } = await params;
  const sp = await searchParams;
  const paymentLimit = sp.payments === 'all' ? 100 : 12;
  const session = await getPortalUser(slug);
  if (!session) redirect(`/${slug}/login`);
  await redirectWhileTwoFactorOutstanding(slug, session.accessToken);
  await redirectWhileProfileOutstanding(slug, session.user, null);

  const config = await getPortalConfig(slug);
  const client = await portalClientFor(slug);
  // client/config are non-null here (layout already resolved the slug).
  const isOrgBilled = config!.billingSubject === 'org';

  // On org-billed apps, the subscription belongs to a team: the active one, or
  // the first the user owns or admins. Only an owner or admin manages its
  // billing here; a member can look.
  const billingOrg = isOrgBilled
    ? await billingOrganization(client!, session.accessToken, activeOrganizationOf(session.user))
    : null;
  const orgId = billingOrg?.id ?? null;

  const subjectOpts = orgId ? { organizationId: orgId } : undefined;
  const [current, live, planPage, payments, features, usage, credits, held, trials, downloads] = await Promise.all([
    client!.getSubscription(session.accessToken, subjectOpts),
    // Every live subscription: a buyer can hold several, and the singular read
    // shows one. Without this the page offered checkout for a plan they already
    // pay for.
    client!
      .listSubscriptions(session.accessToken, subjectOpts)
      .then((r) => r.items)
      .catch(() => null),
    // With the buyer's token, so each plan's price is the one THEIR checkout
    // would charge: the currency they already pay in, not a stranger's default.
    config!.billingEnabled
      ? client!.getPlans({ limit: 100 }, { accessToken: session.accessToken })
      : Promise.resolve({ items: [], defaultPlanSlug: null }),
    // Billing history. Non-critical, never let it break the dashboard.
    config!.billingEnabled
      ? client!
          .listPayments(session.accessToken, paymentLimit)
          .then((r) => r.items)
          .catch(() => [])
      : Promise.resolve([]),
    entitlements(config!, session.accessToken),
    usageRemaining(config!, session.accessToken),
    recentCredits(config!, session.accessToken),
    licenses(config!, session.accessToken, 1),
    // Org-billed trials are answered for the team checkout would bill, so none without one.
    !isOrgBilled || orgId ? trialEligibility(config!, session.accessToken, orgId) : Promise.resolve(new Map()),
    accountDownloads(config!, session.accessToken),
  ]);
  // A desktop customer: the product ships installers and they hold a live licence that allows one.
  const desktop = downloads.length > 0 ? await desktopLicenses(config!, session.accessToken) : null;
  const plans = planPage.items;
  // The live list when there is one; otherwise the singular read, which also
  // reports an unfinished (PENDING) checkout.
  const subscriptions = live && live.length > 0 ? live : current ? [current] : [];
  const heldPlanIds = new Set(subscriptions.map((s) => s.planId));
  // The row the cancel banner describes: the one the action names, and only
  // when it is one of the caller's. An immediate cancellation leaves the live
  // list, so it falls back to the generic sentence.
  const canceledId = typeof sp.sub === 'string' ? sp.sub : undefined;
  const canceled = canceledId ? subscriptions.find((s) => s.id === canceledId) : undefined;
  const canceledPlanName = canceled ? plans.find((p) => p.id === canceled.planId)?.name : undefined;
  /**
   * When access actually stops. `cancelAt` first, because the two diverge on
   * exactly the path this page used to get wrong: on an immediate cancellation
   * `currentPeriodEnd` is the date the customer had been paid up to, while
   * `cancelAt` is the day they really lose access.
   */
  const endsOn = canceled?.cancelAt ?? canceled?.currentPeriodEnd ?? null;
  // Individual apps: always self-checkout. Org apps: only when we resolved a
  // team the user can manage. Members of org-billed apps get a read-only view.
  const canCheckout = !isOrgBilled || billingOrg?.canManage === true;
  const canStartFree = subscriptions.length === 0;
  const switchable = canCheckout ? switchableSubscription(subscriptions, plans) : null;
  const freeError = typeof sp.free_error === 'string' ? sp.free_error : undefined;

  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const notice = typeof sp.e === 'string' ? sp.e : undefined;
  const checkout = typeof sp.checkout === 'string' ? sp.checkout : undefined;
  const supportHref = supportLink(config!.branding);
  const requestHeaders = await headers();
  const locale = checkoutLocale(requestHeaders.get('accept-language'));
  const dateOf = (value: Date | string): string => formatDate(value, locale, PORTAL_TIME_ZONE);
  const appName = config!.branding.displayName || config!.name;

  return (
    <div className="space-y-6">
      <h1 className="portal-title">Your account</h1>
      {checkout === 'success' && (
        // A checkout's row stays PENDING until the provider's webhook lands.
        <CheckoutActivation activated={subscriptions.length > 0 && !subscriptions.some((s) => s.status === 'PENDING' && s.providerSubId === null)} />
      )}
      {checkout === 'canceled' && <Banner tone="info">Checkout cancelled.</Banner>}
      {sp.free === FREE_PLAN_STARTED && <Banner tone="success">You are on the free plan.</Banner>}
      {freeError && <Banner tone="error">{freePlanErrorCopy(freeError)}</Banner>}
      {/* Reports what happened, rather than assuming the request was granted:
          the same redirect lands here after an immediate cancellation, where
          "will end at the close of the current period" was simply untrue. */}
      {notice === 'canceled' && (
        <Banner tone="info">
          {canceled?.cancelAt && endsOn
            ? `Your ${canceledPlanName ? `${canceledPlanName} ` : ''}subscription will end on ${dateOf(endsOn)}.`
            : 'Your subscription has been cancelled.'}
        </Banner>
      )}
      {notice === 'resumed' && <Banner tone="success">Your plan will renew as before. The cancellation is withdrawn.</Banner>}
      {notice === 'switched' && <Banner tone="success">Your plan has changed.</Banner>}
      {error && (
        <Banner tone="error">
          {homeErrorCopy(error)}
          {error === 'BILLING_ORGANIZATION_REQUIRED' && (
            <>
              {' '}
              <a href={organizationPath(slug)} className="underline">
                Choose or create a team
              </a>
              .
            </>
          )}
          {supportHref && (
            <>
              {' '}
              <a
                href={supportHref}
                className="underline"
                {...(supportHref.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
              >
                Contact support
              </a>{' '}
              if you need help.
            </>
          )}
        </Banner>
      )}
      {sp.done === MACHINE_REMOVED && <Banner tone="success">The computer was removed, and its seat is free for another.</Banner>}

      {desktop && (
        <>
          <DesktopDownloadCard
            slug={slug}
            appName={appName}
            downloads={downloads}
            visitor={visitorPlatform(requestHeaders.get('user-agent'))}
            dateOf={dateOf}
          />
          <DesktopLicenseCard
            slug={slug}
            appName={appName}
            licenses={desktop.licenses}
            machines={desktop.machines}
            canRemove={desktop.canRemove}
            dateOf={dateOf}
          />
        </>
      )}

      <Card>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="portal-section-title">{subscriptions.length > 0 && subscriptions.every((sub) => boughtOnce(plans.find((p) => p.id === sub.planId))) ? 'Your plan' : 'Subscription'}</h2>
          {billingOrg && (
            <span className="rounded-full bg-[var(--color-surface-muted)] px-2 py-0.5 text-xs text-[var(--color-muted-fg)]">
              Team: {billingOrg.name}
            </span>
          )}
        </div>
        {subscriptions.length > 0 ? (
          <ul className="space-y-4 text-sm">
            {subscriptions.map((sub) => {
              const plan = plans.find((p) => p.id === sub.planId);
              const subCanceling = Boolean(sub.cancelAt);
              // Sold and billed by the operator's own system (an inbound-only
              // provider): Rekey cannot stop the money there, so the cancel
              // button would only 409. Asked of the provider's capabilities.
              const subManagedExternally = managedElsewhere(sub);
              /** Which of the two cancellations this customer is actually about to get. */
              const cancelText = cancelCopy(sub, dateOf);
              // Paused at the provider: grants nothing now, bills again when resumed there.
              const subPaused = sub.status === 'PENDING' && sub.providerSubId !== null;
              const subEndsOn = subPaused ? null : (sub.cancelAt ?? sub.currentPeriodEnd ?? null);
              // The subscription's own price, which can differ from the
              // plan's price today and from its default.
              const priceLabel = subscriptionPriceLabel(sub.price, plan);
              const cardUpdate =
                (isEntitlingStatus(sub.status) || sub.status === 'PAST_DUE') && !boughtOnce(plan) ? cardUpdateFor(sub) : null;
              return (
                <li key={sub.id} className="space-y-2">
                  <div className="flex items-center gap-3">
                    <span className="font-medium text-[var(--color-fg)]">{plan?.name ?? 'Your plan'}</span>
                    <StatusBadge status={sub.status} />
                  </div>
                  {priceLabel && <p className="text-[var(--color-fg)]">{priceLabel}</p>}
                  {subEndsOn && (
                    <p className="text-[var(--color-muted-fg)]">
                      {subCanceling ? 'Ends' : 'Renews'} on {dateOf(subEndsOn)}
                    </p>
                  )}
                  {sub.status === 'PAST_DUE' && (
                    <p className="text-[var(--color-fg)]">
                      Your last payment did not go through.{' '}
                      {cardUpdate?.kind === 'page'
                        ? 'Update your payment method to keep your access.'
                        : 'Pay from the email your payment provider sent you to keep your access.'}
                    </p>
                  )}
                  {cardUpdate?.kind === 'told' && <p className="text-xs text-[var(--color-muted-fg)]">{cardUpdate.text}</p>}
                  {cardUpdate?.kind === 'page' && (
                    <form action={updatePaymentMethodAction.bind(null, slug, orgId, sub.id)} className="pt-1">
                      <SubmitButton variant={sub.status === 'PAST_DUE' ? 'primary' : 'secondary'} pendingLabel="Opening…">
                        Update payment method
                      </SubmitButton>
                    </form>
                  )}
                  {subCanceling && isEntitlingStatus(sub.status) && (sub.provider === 'stripe' || sub.providerSubId === null) && !subManagedExternally && !boughtOnce(plan) && (
                    <div className="pt-1">
                      <KeepPlanButton resume={resumeSubscriptionAction.bind(null, slug, orgId, sub.id)} />
                    </div>
                  )}
                  {subManagedExternally && isEntitlingStatus(sub.status) && (
                    <p className="text-xs text-[var(--color-muted-fg)]">
                      Managed through your billing account. Changes and cancellations are made there.
                    </p>
                  )}
                  {subPaused && (
                    <p className="text-[var(--color-muted-fg)]">
                      Paused with the payment provider. It gives no access now and bills again if it is resumed there.
                    </p>
                  )}
                  {(isEntitlingStatus(sub.status) || subPaused) && !subCanceling && canCheckout && !subManagedExternally && !boughtOnce(plan) && (
                    <form action={cancelSubscriptionAction.bind(null, slug, orgId, sub.id)} className="pt-2">
                      <ConfirmSubmit
                        variant="danger"
                        label={cancelText.label}
                        title={`Cancel ${plan?.name ?? 'this subscription'}?`}
                        message={cancelText.message}
                        confirmLabel={cancelText.confirmLabel}
                        pendingLabel="Cancelling…"
                      >
                        <label className="block space-y-1 text-sm">
                          <span className="text-[var(--color-muted-fg)]">Why are you cancelling? (optional)</span>
                          <select name="reason" defaultValue="" className="portal-input">
                            <option value="">Prefer not to say</option>
                            {CANCEL_REASON_OPTIONS.map(([value, text]) => (
                              <option key={value} value={value}>
                                {text}
                              </option>
                            ))}
                          </select>
                        </label>
                      </ConfirmSubmit>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-[var(--color-muted-fg)]">
            {billingOrg ? 'This team has no active subscription.' : "You don't have an active subscription."}
          </p>
        )}
      </Card>

      {config!.auth.devices && (
        <ShortcutCard title="Devices" text="The devices you sign in from." href={`/${slug}/devices`} action="Manage devices" />
      )}

      <EntitlementsCard
        entitlements={features}
        locale={locale}
        devicesHref={config!.auth.devices ? `/${slug}/devices` : null}
      />
      <UsageCard usage={usage} locale={locale} dateOf={dateOf} />
      <CreditsCard balance={features?.creditBalance ?? null} ledger={credits} locale={locale} dateOf={dateOf} />
      {!desktop && held !== null && held.length > 0 && (
        <ShortcutCard title="Licences" text="Your licence keys and their seats." href={`/${slug}/licenses`} action="View licences" />
      )}

      {config!.billingEnabled && plans.length === 0 && (
        <Card id="plans">
          <h2 className="mb-3 portal-section-title">Plans</h2>
          <p className="text-sm text-[var(--color-muted-fg)]">No plans are available right now.</p>
        </Card>
      )}

      {config!.billingEnabled && plans.length > 0 && (
        <Card id="plans">
          <h2 className="mb-3 portal-section-title">Plans</h2>
          {!canCheckout && (
            <p className="mb-3 rounded-md bg-[var(--color-surface-muted)] px-3 py-2 text-xs text-[var(--color-muted-fg)]">
              Only a team owner or admin can change the plan. Ask them, or{' '}
              <a href={organizationPath(slug)} className="portal-link">
                choose another team
              </a>
              .
            </p>
          )}
          <ul className="space-y-2">
            {plans.map((plan) => {
              const offer = planOffer(plan, { held: heldPlanIds.has(plan.id), canCheckout });
              // A free plan is started, never checked out: there is nothing to pay.
              const sells = offer.kind === 'buy' && !plan.isFree;
              // An add-on is bought beside the plan it needs, not instead of it.
              const switches = sells && switchable !== null && plan.kind === 'SUBSCRIPTION' && plan.requiresPlan === null;
              const trial = sells && !switches ? trialNote(trials.get(plan.slug)) : null;
              const startsFree = plan.isFree && !heldPlanIds.has(plan.id) && canCheckout && canStartFree;
              const priceBeside = planPriceBesideName(plan);
              const gives = planGives(plan);
              return (
                <li key={plan.id} className="rounded-lg border border-[var(--color-border)] px-3 py-2.5 sm:px-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="text-sm">
                      <span className="font-medium text-[var(--color-fg)]">{plan.name}</span>
                      {priceBeside && (
                        <>
                          {' '}
                          <span className="text-[var(--color-muted-fg)]">{priceBeside}</span>
                        </>
                      )}
                    </div>
                    {offer.kind === 'current' && (
                      <span className="flex-none rounded-full bg-[var(--color-primary-soft)] px-2 py-0.5 text-xs font-medium text-[var(--color-primary-soft-fg)]">Current</span>
                    )}
                    {offer.kind === 'unavailable' && (
                      <span className="text-right text-xs text-[var(--color-muted-fg)]">{offer.reason}</span>
                    )}
                    {/* The price, its currency and the checkout button are on
                        the plan's own page, so nothing is bought from a list. */}
                    {switches && (
                      <a
                        href={planSwitchPath(slug, plan.slug, switchable.id)}
                        className="inline-flex min-h-11 flex-none items-center rounded-md border border-[var(--color-border)] px-4 text-sm font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] sm:min-h-10"
                      >
                        Switch to this plan<span className="sr-only">: {plan.name}</span>
                      </a>
                    )}
                    {sells && !switches && (
                      <a
                        href={planReviewPath(slug, plan.slug)}
                        className="inline-flex min-h-11 flex-none items-center rounded-md bg-[var(--color-primary)] px-4 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] sm:min-h-10"
                      >
                        {plan.kind === 'SUBSCRIPTION' ? 'Subscribe' : 'Buy'}
                        <span className="sr-only">{plan.kind === 'SUBSCRIPTION' ? ' to' : ''} {plan.name}</span>
                      </a>
                    )}
                    {startsFree && (
                      <form action={startFreePlanAction.bind(null, slug, orgId, plan.slug)}>
                        <SubmitButton pendingLabel="Starting…" className="text-xs">
                          Start<span className="sr-only"> {plan.name}</span>
                        </SubmitButton>
                      </form>
                    )}
                  </div>
                  {gives && !trial && <p className="mt-1 text-xs text-[var(--color-muted-fg)]">{gives}</p>}
                  {trial && <p className="mt-1 text-xs text-[var(--color-muted-fg)]">{trial}</p>}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {config!.billingEnabled && payments.length > 0 && (
        <Card>
          <h2 className="mb-3 portal-section-title">Billing history</h2>
          <table className="w-full table-fixed text-sm">
            <thead className="sr-only">
              <tr>
                <th scope="col">Payment</th>
                <th scope="col">Amount and status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border)]">
              {payments.map((p) => (
                <tr key={p.id}>
                  <td className="py-2 pr-3 align-top">
                    <span className="block text-[var(--color-fg)]">{dateOf(p.createdAt)}</span>
                    <span className="block truncate text-[var(--color-muted-fg)]">{p.description ?? p.planSlug ?? ''}</span>
                    {refundLine(p, locale) && <span className="block text-xs text-[var(--color-muted-fg)]">{refundLine(p, locale)}</span>}
                  </td>
                  <td className="w-36 py-2 align-top sm:w-72">
                    <div className="flex flex-col items-end gap-1 sm:flex-row sm:items-center sm:justify-end sm:gap-3">
                      <span className="font-medium tabular-nums text-[var(--color-fg)]">
                        {formatMoney(p.amount, p.currency, locale)}
                      </span>
                      <StatusBadge status={p.status} />
                      {p.receiptUrl && (
                        <a
                          href={p.receiptUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-xs underline text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
                        >
                          Receipt
                        </a>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {payments.length >= paymentLimit && paymentLimit < 100 && (
            <p className="mt-3 text-sm">
              <a href="?payments=all" className="underline text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]">
                Show older payments
              </a>
            </p>
          )}
        </Card>
      )}
    </div>
  );
}
