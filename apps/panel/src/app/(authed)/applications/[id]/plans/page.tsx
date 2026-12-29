import * as React from 'react';
import Link from '@/components/Link';
import { Icon } from '@/components/Icon';
import { errorMessage } from '@/lib/error-message';
import { api, type PlanRow, type UsageMeterRow, type PlanEntitlementRow, getApplication, readErrorFlash, unlessBusy } from '@/lib/api';
import { emptyPage, type Page } from '@/lib/paginate';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { BillingModeBanner } from '@/components/BillingModeBanner';
import { Modal } from '@/components/Modal';
import { PlanCreateForm } from '@/components/PlanCreateForm';
import { SectionHeader } from '@/components/Card';
import { EmptyState } from '@/components/EmptyState';
import { createPlan } from './plan-actions';
import type { PlanPriceFlash } from './PlanPricesSection';
import { PlansTable } from './PlansTable';
import { CurrencyCatalog } from '@/components/CurrencyCatalog';
import { currencyChoice, toChargingProviders, unchargeableReason } from '@/lib/price-currencies';
import { getBillingProviders, isInboundOnly, providerLabel, soldExternally, unbuyablePlans } from '../billing/shared';
import { UnbuyablePlansNotice } from '../billing/notices';
import { registerCanHelp, repairText } from '@/lib/plan-blockers';
import { priceChangeNote } from '@/lib/money-input';
import { Banner } from '@/components/Banner';
import { ApiErrorText } from '@/components/api-error';

const ERR: Record<string, string> = {
  missing: 'Every field is required, and the amount is typed as the currency is written (19.99), with no more decimals than the currency has.',
  PLAN_SLUG_INVALID: 'A slug takes only lowercase letters, digits, - and _.',
  PLAN_SLUG_TAKEN: 'A plan with that slug already exists.',
  PLAN_PRIORITY_TAKEN: 'Another plan already has that priority. Pick a number no other plan uses, or change the other plan first.',
  PLAN_PRIORITY_NOT_APPLICABLE: 'Only subscription and usage plans can have a priority.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can manage plans.',
  PLAN_ENTITLEMENT_INVALID: 'That item of what is included is missing a field its kind needs.',
  PLAN_ENTITLEMENT_NOT_FOUND: 'That item of what is included no longer exists.',
  // The plan row is written either way and lands as "not registered", say so,
  // rather than leaving the operator with the bare code and no idea whether
  // anything was saved.
  BILLING_PROVIDER_ERROR:
    'Your payment provider refused to register this plan, so it was saved but is not on sale. Check the credentials under Billing setup → Providers, then use “Retry registration” on the plan.',
  BILLING_CREDENTIALS_NOT_CONFIGURED:
    'No payment provider is configured yet. Add one under Billing setup → Providers before creating plans.',
};

export default async function PlansPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const created = typeof sp.created === 'string' ? sp.created : undefined;
  const planSaved = typeof sp.planSaved === 'string' ? sp.planSaved : undefined;
  const licencesIssued = typeof sp.licencesIssued === 'string' ? Number(sp.licencesIssued) : undefined;
  const entError = typeof sp.entError === 'string' ? sp.entError : undefined;
  const entSaved = typeof sp.entSaved === 'string' ? sp.entSaved : undefined;
  // Set when the save came from a plan's "What's included" dialog, which then
  // reopens and shows the failure itself.
  const entSlug = typeof sp.entSlug === 'string' ? sp.entSlug : undefined;
  const entErrorFlash = await readErrorFlash(entError);
  const editError = typeof sp.editError === 'string' ? sp.editError : undefined;
  const editSlug = typeof sp.editSlug === 'string' ? sp.editSlug : undefined;
  const priceError = typeof sp.priceError === 'string' ? sp.priceError : undefined;
  const priceErrorFlash = await readErrorFlash(priceError);
  const priceFlash: PlanPriceFlash = {
    error: priceError,
    errorDetail: priceErrorFlash.detail,
    errorFix: priceErrorFlash.fix,
    saved: typeof sp.priceSaved === 'string' ? sp.priceSaved : undefined,
    added: typeof sp.priceAdded === 'string' ? sp.priceAdded : undefined,
    removed: typeof sp.priceRemoved === 'string' ? sp.priceRemoved : undefined,
    localPrices: typeof sp.localPricesSaved === 'string' ? sp.localPricesSaved : undefined,
  };

  // Billing master switch off → point at the switch instead of an empty table
  // (same guard the Revenue page renders; the tab group is hidden but the URL
  // stays reachable).
  const app = await getApplication(id);
  if (!app.billingConfig.enabled) {
    return (
      <div className="space-y-5">
        <SectionHeader
          title="Plans"
          description="What customers buy: subscriptions, licences, usage-based pricing, or credit packs."
        />
        <BillingDisabledState applicationId={id} />
      </div>
    );
  }

  const [planPage, meterPage, providers] = await Promise.all([
    api<Page<PlanRow>>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/plans`,
    }),
    api<Page<UsageMeterRow>>({
      method: 'GET',
      path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/usage-meters`,
    }).catch(unlessBusy(() => emptyPage<UsageMeterRow>())),
    // The currency fields say which currencies no provider can charge. With
    // the provider list unreadable they still work, and say nothing about that.
    getBillingProviders(id).catch(unlessBusy(() => [])),
  ]);
  const reportingCurrency = app.billingConfig.reportingCurrency;
  const plans = planPage.items;
  const meters = meterPage.items;
  // Per-plan entitlement bundles (one round-trip each; plan counts are small).
  const entLists = await Promise.all(
    plans.map((p) =>
      api<PlanEntitlementRow[]>({
        method: 'GET',
        path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/plans/${encodeURIComponent(p.slug)}/entitlements`,
      }).catch(unlessBusy(() => [] as PlanEntitlementRow[])),
    ),
  );
  const entBySlug: Record<string, PlanEntitlementRow[]> = {};
  plans.forEach((p, i) => {
    entBySlug[p.slug] = entLists[i] ?? [];
  });
  const action = createPlan.bind(null, id);
  const meterOptions = meters.filter((m) => m.active).map((m) => ({ slug: m.slug, name: m.name }));

  const active = plans.filter((p) => p.active);
  const inactive = plans.filter((p) => !p.active);

  // Plans on the pricing page right now that no provider will honour. Scoped to
  // `active` deliberately: an archived plan nobody can buy is not a problem,
  // and warning about it buries the ones that are costing money. The status
  // column already covers PENDING and FAILED, so they are left out here rather
  // than counted twice.
  const unbuyable = unbuyablePlans(plans);
  // Selling through an external billing system is a configuration, not a
  // fault: it gets the same note the Billing tabs show, not the red banner.
  const external = soldExternally(unbuyable);
  // The subset the per-row Register button is actually offered for. That button
  // is withheld when registering cannot clear what blocks the plan: nothing is
  // configured, or no provider can charge its currency. The banner's remedy
  // text has to follow the same rule or it names a control that is not on
  // screen, which is exactly the state the banner exists to explain.
  const registerable = unbuyable.filter((p) => registerCanHelp(p.checkout?.blockers ?? []));
  // A product that sells only through its own billing system charges whatever
  // that system charges, so "no provider can charge this currency" is not a
  // problem there and is not said.
  const enabledProviders = providers.filter((d) => d.status?.enabled === true);
  const ownBilling = enabledProviders.length > 0 && enabledProviders.every(isInboundOnly);
  const priceNote = priceChangeNote(ownBilling ? 'own' : enabledProviders.some(isInboundOnly) ? 'both' : 'checkout');
  const noProvider = unbuyable.some((p) =>
    (p.checkout?.blockers ?? []).some((b) => b.code === 'NO_BILLING_PROVIDER'),
  );
  const onlyMissingProvider = unbuyable.every((p) =>
    (p.checkout?.blockers ?? []).every((b) => b.code === 'NO_BILLING_PROVIDER'),
  );

  return (
    <CurrencyCatalog providers={ownBilling ? null : toChargingProviders(providers)} first={reportingCurrency}>
    <div className="space-y-5">
      <BillingModeBanner applicationId={id} />
      {created && (
        <Banner tone="success">
          Plan <code className="font-mono">{created}</code> created.
        </Banner>
      )}
      {licencesIssued !== undefined && (
        <Banner tone="success">
          {licencesIssued === 0
            ? 'Every current buyer of that plan already has a licence.'
            : `Issued ${licencesIssued} ${licencesIssued === 1 ? 'licence' : 'licences'}.`}
        </Banner>
      )}
      {planSaved && (
        <Banner tone="success">
          Saved {plans.find((p) => p.slug === planSaved)?.name ?? planSaved}. New buyers get the new details now. {priceNote}
        </Banner>
      )}
      {entSaved && (
        <Banner tone="success">
          Saved what is included in <code className="font-mono">{entSaved}</code>.
        </Banner>
      )}
      {entError && !entSlug && (
        <Banner tone="error">
          <ApiErrorText
            code={entError}
            detail={entErrorFlash.detail}
            fix={entErrorFlash.fix}
            fallback={errorMessage(ERR, entError)}
          />
        </Banner>
      )}
      {external && (
        <UnbuyablePlansNotice
          applicationId={id}
          plans={unbuyable}
          soldExternally
          checkoutProviderLabels={providers.filter((d) => !isInboundOnly(d)).map((d) => d.label)}
        />
      )}
      {unbuyable.length > 0 && !external && onlyMissingProvider && (
        // One cause, said once: listing it under every plan buried the remedy.
        <Banner tone="warning">
          <p>
            No payment provider is connected yet, so{' '}
            {unbuyable.length === 1 ? 'your paid plan cannot' : `none of your ${unbuyable.length} paid plans can`} be bought.
            A buyer who clicks Buy is refused.
          </p>
          <p className="mt-2">
            <Link href={`/applications/${id}/billing/providers`} className="font-medium underline underline-offset-2">
              Connect a payment provider
            </Link>
          </p>
        </Banner>
      )}
      {unbuyable.length > 0 && !external && !onlyMissingProvider && (
        // The one state nothing else on this page reveals. Every other signal
        // says these plans are fine, so the notice has to say what the symptom
        // will be rather than only naming the state.
        <Banner tone="error">
          <p>
            {unbuyable.length === 1 ? 'One live plan cannot' : `${unbuyable.length} live plans cannot`}{' '}
            be bought. A buyer who clicks Buy is refused.
          </p>
          <ul className="mt-2 space-y-1">
            {unbuyable.map((p) => (
              <li key={p.id} className="text-xs">
                <code className="font-mono">{p.slug}</code>
                {(p.checkout?.blockers ?? []).map((b) => (
                  <span key={`${p.id}-${b.provider ?? 'none'}-${b.code}`} className="block">
                    {b.provider !== null && `${providerLabel(providers, b.provider)}: `}
                    {b.message}
                    {/* No provider connected gets the paragraph below, once. */}
                    {b.code !== 'NO_BILLING_PROVIDER' && <span className="block opacity-90">To repair: {repairText(b, id)}</span>}
                  </span>
                ))}
              </li>
            ))}
          </ul>
          {registerable.length > 0 && (
            <p className="mt-2 text-xs">
              Plans register with the payment provider when they are created, so a plan created
              before you connected one was never registered and connecting it afterwards does not
              repair them. Use <strong>Register</strong> on each row that offers it, or recreate
              them.
            </p>
          )}
          {noProvider && (
            <p className="mt-2 text-xs">
              Connect a billing provider in{' '}
              <Link href={`/applications/${id}/billing/providers`} className="underline">
                Billing setup, Providers
              </Link>{' '}
              first. Until one is
              configured there is nothing to register these plans with, so <strong>Register</strong>{' '}
              is not offered on the rows below.
            </p>
          )}
        </Banner>
      )}

      <SectionHeader
        title="Plans"
        count={`(${plans.length})`}
        description={
          <>
            What customers buy. The main kinds:{' '}
            <strong>Subscription</strong> (recurring access),{' '}
            <strong>Licence</strong> (one purchase issues a licence key),{' '}
            <strong>Usage</strong> (pay for each unit used). Archiving a plan stops new purchases,
            and current subscribers stay. To see which price and provider a buyer in one country gets, use the{' '}
            <Link href={`/applications/${id}/billing/preview`} className="underline hover:text-[var(--color-fg)]">
              routing preview
            </Link>
            .
          </>
        }
        action={
          <Modal
            modalKey="newPlan"
            size="lg"
            title="Create a plan"
            description="Pick the kind first, and the form adapts to show only the fields that kind needs. Every kind needs a slug, a name and an amount. The slug is the short name your code uses for the plan."
            trigger="+ New plan"
          >
            <PlanCreateForm
              action={action}
              meters={meterOptions}
              plans={plans.map((p) => ({ slug: p.slug, name: p.name }))}
              defaultCurrency={reportingCurrency}
              error={error}
            />
          </Modal>
        }
      />

      {plans.length === 0 ? (
        <EmptyState
          icon={<Icon name="tag" size={24} />}
          title="No plans yet"
          description="Create your first plan: a subscription, a licence, usage-based pricing or a credit pack. Pick the kind in “+ New plan” and the form adapts."
        />
      ) : (
        <PlansTable
          rows={[...active, ...inactive]}
          applicationId={id}
          entBySlug={entBySlug}
          editError={editError}
          editSlug={editSlug}
          priceFlash={priceFlash}
          entFlash={{ slug: entSlug, error: entError, detail: entErrorFlash.detail, fix: entErrorFlash.fix }}
          reportingCurrency={reportingCurrency}
          providerLabel={(name) => providerLabel(providers, name)}
          // With the provider list unreadable there is nothing to judge by, so nothing is claimed.
          unchargeable={(currency) =>
            providers.length === 0 || ownBilling ? null : unchargeableReason(currencyChoice(currency, providers))
          }
          priceNote={priceNote}
        />
      )}
    </div>
    </CurrencyCatalog>
  );
}

