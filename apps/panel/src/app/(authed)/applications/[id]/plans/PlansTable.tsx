import * as React from 'react';
import type { PlanEntitlementRow, PlanRow } from '@/lib/api';
import { additionalCurrenciesLabel, additionalPricesOf, defaultPriceOf, planPriceText } from '@/lib/plan-prices';
import { registerCanHelp } from '@/lib/plan-blockers';
import { ActionForm } from '@/components/ActionForm';
import { Badge } from '@/components/Badge';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Modal } from '@/components/Modal';
import { PlanEditForm } from '@/components/PlanEditForm';
import { SubmitButton } from '@/components/SubmitButton';
import { Table, THead, TBody, TR, TH, TD, RowLink } from '@/components/Table';
import { EntitlementForm } from './EntitlementForm';
import { addEntitlement, removeEntitlement } from './entitlement-actions';
import { editPlan, issueMissingLicences, registerPlan, setPlanActive } from './plan-actions';
import { PlanBlockers } from './PlanBlockers';
import { soldExternally } from '../billing/shared';
import { PlanPricesSection, type PlanPriceFlash } from './PlanPricesSection';
import { requiredPlanNotOnSaleText, skippedStepText } from '@/lib/plan-ladder';

/** Compact human label for an entitlement chip. */
/**
 * What a plan gives by its kind alone, shown when nothing else is listed as included.
 *
 * @example
 * planGivesByKind({ kind: 'LICENSE', licenseKind: 'SEATS', licenseSeatsAllowed: 2 }); // 'Key for 2 computers'
 */
function planGivesByKind(
  p: Pick<PlanRow, 'kind' | 'licenseKind' | 'licenseSeatsAllowed' | 'licenseDurationDays' | 'creditsAmount'> & {
    licenseUpdateDays?: number | null;
  },
): string | null {
  if (p.kind === 'LICENSE') {
    const updates = p.licenseUpdateDays ? `, ${p.licenseUpdateDays === 365 ? 'a year' : `${p.licenseUpdateDays} days`} of updates` : '';
    if (p.licenseKind === 'SEATS' && p.licenseSeatsAllowed) {
      return `Key for ${p.licenseSeatsAllowed} ${p.licenseSeatsAllowed === 1 ? 'computer' : 'computers'}${updates}`;
    }
    if (p.licenseKind === 'TIMED' && p.licenseDurationDays) return `Key for ${p.licenseDurationDays} days`;
    return `Key that does not expire${updates}`;
  }
  if (p.kind === 'CREDIT' && p.creditsAmount) return `${p.creditsAmount} credits`;
  return null;
}

function entitlementLabel(e: PlanEntitlementRow): string {
  switch (e.kind) {
    case 'FEATURE':
      return `${e.key}=${e.value}`;
    case 'CREDIT':
      return `${e.quantity} credits`;
    case 'LICENSE':
      return e.licenseKind === 'SEATS' ? `${e.quantity ?? 0} seats` : `licence (${e.licenseKind?.toLowerCase()})`;
    case 'USAGE':
      // Deliberately does NOT claim "hard cap" when the entitlement carries no
      // price: the meter itself may price the overage as a fallback, and this
      // view cannot see the meter. Saying "hard cap" over a meter that is
      // charging is the worse of the two wrong answers, so say less.
      return e.creditsPerUnit == null
        ? `${e.key} ≤ ${e.quantity}`
        : `${e.key}: ${e.quantity} included, then ${e.creditsPerUnit}cr/unit`;
    default:
      return e.kind;
  }
}

const REMOVAL_EFFECT: Partial<Record<PlanEntitlementRow['kind'], string>> = {
  FEATURE: 'Current subscribers lose it straight away, not only new buyers.',
  USAGE: 'This changes usage limits for current subscribers straight away, not only for new buyers.',
  CREDIT: 'Credits already granted stay. Renewals stop granting them.',
  LICENSE: 'Licences already issued stay. New subscriptions get none.',
};

const FEATURE_TYPE = { BOOL: 'bool', INT: 'number', STRING: 'string' } as const;

/**
 * The stored type of a FEATURE entry, beside its `key=value`. The value alone
 * does not say how it resolves: `plan=plus` stored as a Boolean reads as false.
 * A Boolean holding anything but true/false predates the API refusing it, and
 * is marked.
 */
function FeatureType({ e }: { e: PlanEntitlementRow }): React.JSX.Element | null {
  if (e.kind !== 'FEATURE' || !e.valueType) return null;
  const mistyped = e.valueType === 'BOOL' && e.value !== 'true' && e.value !== 'false';
  return (
    <span
      title={mistyped ? 'An on-or-off value only reads true or false, so this one counts as false. Save it again as Text.' : undefined}
      className={`font-mono text-[10px] ${mistyped ? 'text-red-700 dark:text-red-400' : 'text-[var(--color-muted-fg)]'}`}
    >
      {FEATURE_TYPE[e.valueType]}
      {mistyped && ' (reads as false)'}
    </span>
  );
}

export function PlansTable({
  rows,
  applicationId,
  entBySlug,
  editError,
  editSlug,
  priceFlash,
  entFlash,
  reportingCurrency,
  providerLabel,
  unchargeable,
  priceNote,
}: {
  rows: PlanRow[];
  /** What a price change does to current subscribers, from `priceChangeNote`. */
  priceNote: string;
  applicationId: string;
  /** The currency of a plan with no flat price. */
  reportingCurrency: string;
  providerLabel: (name: string) => string;
  /** Why no enabled provider can charge a currency, or null when one can. */
  unchargeable: (currency: string) => string | null;
  entBySlug: Record<string, PlanEntitlementRow[]>;
  /** Failure from the last Edit submit, rendered inside that plan's modal. */
  editError?: string | undefined;
  editSlug?: string | undefined;
  /** Result of the last price action, rendered inside that plan's edit modal. */
  priceFlash: PlanPriceFlash;
  /** Failure from the last entitlement save, rendered inside that plan's dialog. */
  entFlash: { slug?: string | undefined; error?: string | undefined; detail?: string | undefined; fix?: string | undefined };
}): React.JSX.Element {
  return (
    <Table minWidth="min-w-[60rem]">
      <THead>
        <TR>
          <TH>Plan</TH>
          <TH>Kind</TH>
          <TH>What&apos;s included</TH>
          <TH align="right">Price</TH>
          <TH>Interval</TH>
          <TH>Status</TH>
          <TH align="right" pinned> </TH>
        </TR>
      </THead>
      <TBody>
        {rows.map((p) => {
          const ents = entBySlug[p.slug] ?? [];
          const defaultPrice = defaultPriceOf(p);
          const planCurrency = defaultPrice?.currency ?? reportingCurrency;
          const moreCurrencies = additionalCurrenciesLabel(additionalPricesOf(p));
          // A plan sold externally has nothing to repair, so no "cannot be bought" panel.
          const blockers = soldExternally([p]) ? [] : (p.checkout?.blockers ?? []);
          const skipped = skippedStepText(p.name, p.ladderWarnings ?? []);
          const requiredNotOnSale = requiredPlanNotOnSaleText(p.ladderWarnings ?? []);
          const requiredName = p.requiresPlan && (rows.find((r) => r.slug === p.requiresPlan)?.name ?? p.requiresPlan);
          return (
            <TR key={p.id} hover>
              <TD>
                <RowLink href={`/applications/${applicationId}/plans?editSlug=${encodeURIComponent(p.slug)}`}>{p.name}</RowLink>
                <span className="block font-mono text-[11px] text-[var(--color-muted-fg)]">{p.slug}</span>
                {p.priority !== null && (
                  <span className="block text-[11px] font-normal text-[var(--color-muted-fg)]">priority {p.priority}</span>
                )}
                {requiredName && (
                  <span className="block text-[11px] font-normal text-[var(--color-muted-fg)]">only after {requiredName}</span>
                )}
                {requiredNotOnSale && (
                  <span role="note" className="mt-1 block max-w-[22rem] text-[11px] font-normal text-amber-800 dark:text-amber-300">
                    {requiredNotOnSale}
                  </span>
                )}
                {skipped && (
                  <span role="note" className="mt-1 block max-w-[22rem] text-[11px] font-normal text-amber-800 dark:text-amber-300">
                    {skipped}
                  </span>
                )}
              </TD>
              <TD className="whitespace-nowrap text-xs">
                <Badge tone="brand" mono>{(p.kind ?? 'SUBSCRIPTION').toLowerCase()}</Badge>
                {p.kind === 'LICENSE' && p.licenseKind && (
                  <span className="ml-1.5 text-[var(--color-muted-fg)]">· {p.licenseKind.toLowerCase()}</span>
                )}
                {p.kind === 'USAGE' && p.meterSlug && (
                  <span className="ml-1.5 font-mono text-[var(--color-muted-fg)]">
                    · {p.meterSlug}
                  </span>
                )}
                {p.kind === 'CREDIT' && p.creditsAmount && (
                  <span className="ml-1.5 font-mono text-[var(--color-muted-fg)]">
                    · {p.creditsAmount} credits
                  </span>
                )}
              </TD>
              <TD>
                <div className="flex max-w-[16rem] flex-wrap items-center gap-1">
                  {ents.slice(0, 4).map((e) => (
                    <Badge key={e.id} tone="neutral">
                      {entitlementLabel(e)}
                      <FeatureType e={e} />
                    </Badge>
                  ))}
                  {ents.length > 4 && (
                    <span className="text-[11px] text-[var(--color-faint-fg)]">+{ents.length - 4}</span>
                  )}
                  {ents.length === 0 && (
                    <span className="whitespace-nowrap text-[11px] text-[var(--color-faint-fg)]">{planGivesByKind(p) ?? 'None'}</span>
                  )}
                </div>
              </TD>
              <TD align="right" mono>
                {planPriceText(p)}
                {moreCurrencies && (
                  <span className="block font-sans text-[11px] text-[var(--color-muted-fg)]">{moreCurrencies}</span>
                )}
              </TD>
              <TD muted className="text-xs">
                {p.kind === 'CREDIT' || (p.kind === 'LICENSE' && p.licenseKind !== 'TIMED') ? 'one-time' : p.interval}
              </TD>
              <TD>
                {p.registrationStatus === 'FAILED' ? (
                  // The provider's own reason is the only actionable thing
                  // here ("Invalid API Key provided: sk_test_…"), and it was
                  // reachable only by hovering, invisible on touch and to
                  // keyboard users. Show it inline; keep the title for the
                  // full text when it is truncated.
                  <span
                    className="inline-flex flex-col items-start gap-0.5"
                    title={p.registrationError ?? undefined}
                  >
                    <Badge tone="danger" dot>not registered</Badge>
                    {p.registrationError && (
                      <span className="block max-w-[9rem] truncate text-[10px] text-[var(--color-muted-fg)]">
                        {p.registrationError}
                      </span>
                    )}
                  </span>
                ) : p.registrationStatus === 'PENDING' ? (
                  <Badge tone="neutral" dot>registering…</Badge>
                ) : p.active && p.checkout?.ready === false && soldExternally([p]) ? (
                  // Sold through an external billing system: checkout is off by
                  // design, so this is the plan's normal state, not a fault.
                  <Badge tone="neutral" dot>sold externally</Badge>
                ) : p.checkout?.ready === false && !soldExternally([p]) ? (
                  // `active` and buyable are different facts, and this is the
                  // row where they disagree. Showing "active" here would be
                  // technically true and the most misleading thing on the page.
                  <span
                    className="inline-flex flex-col items-start gap-0.5"
                    title={p.checkout.blockers.map((b) => b.message).join(' ')}
                  >
                    {p.checkout.blockers.every((b) => b.code === 'NO_BILLING_PROVIDER') ? (
                      // Nothing is wrong with the plan: it waits for the one step the notice above names.
                      <Badge tone="warning" dot>not on sale yet</Badge>
                    ) : (
                      <Badge tone="danger" dot>cannot be bought</Badge>
                    )}
                    <span className="block max-w-[9rem] truncate text-[10px] text-[var(--color-muted-fg)]">
                      {p.checkout.blockers[0]?.code === 'NO_BILLING_PROVIDER'
                        ? 'No payment provider'
                        : (p.checkout.blockers[0]?.message ?? 'No provider will accept this plan.')}
                    </span>
                  </span>
                ) : p.active ? (
                  <Badge tone="success" dot>active</Badge>
                ) : (
                  <Badge tone="neutral" dot>archived</Badge>
                )}
              </TD>
              <TD align="right" pinned>
                <div className="flex items-center justify-end gap-3 whitespace-nowrap">
                  <Modal
                    modalKey="editSlug"
                    modalValue={p.slug}
                    size="lg"
                    title={`Edit plan: ${p.name}`}
                    description="Rename the plan, correct its default price while no provider holds it, and manage its prices in other currencies. The slug, the short name your code passes to checkout, cannot change."
                    trigger="Edit"
                    triggerClassName="inline-block py-1.5 cursor-pointer rounded text-xs text-[var(--color-primary)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]"
                  >
                    <PlanBlockers
                      blockers={blockers}
                      applicationId={applicationId}
                      providerLabel={providerLabel}
                      register={(label) => (
                        <ActionForm action={registerPlan.bind(null, applicationId, p.slug)} className="inline">
                          <SubmitButton
                            pendingLabel="Registering…"
                            className="rounded text-xs font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)] disabled:opacity-60"
                          >
                            {label}
                          </SubmitButton>
                        </ActionForm>
                      )}
                    />
                    <PlanEditForm
                      plan={{
                        slug: p.slug,
                        name: p.name,
                        price: defaultPrice ? { amount: defaultPrice.amount, currency: defaultPrice.currency } : null,
                        unpricedCurrency: reportingCurrency,
                        interval: p.interval,
                        priority: p.priority,
                        // A provider price is immutable once minted, so the
                        // price inputs only render while none exists. The API
                        // says so per price; a plan with no price row has no
                        // such answer, and is read from its own registration.
                        priceEditable: defaultPrice?.amountEditable ?? p.registrationStatus !== 'REGISTERED',
                        requiresPlan: p.requiresPlan,
                        ...(p.kind === 'LICENSE' && { licenseTrialDays: p.licenseTrialDays ?? null }),
                      }}
                      otherPlans={rows.filter((r) => r.id !== p.id).map((r) => ({ slug: r.slug, name: r.name }))}
                      action={editPlan.bind(null, applicationId, { slug: p.slug, currency: planCurrency, paid: defaultPrice !== null })}
                      error={editSlug === p.slug ? editError : undefined}
                      priceNote={priceNote}
                    />
                    {defaultPrice !== null && p.kind !== 'USAGE' ? (
                      <PlanPricesSection
                        applicationId={applicationId}
                        plan={{ id: p.id, slug: p.slug, prices: p.prices, localPrices: p.localPrices }}
                        flash={editSlug === p.slug ? priceFlash : {}}
                        unchargeable={unchargeable}
                      />
                    ) : (
                      <p className="border-t border-[var(--color-border)] pt-4 text-xs text-[var(--color-muted-fg)]">
                        {p.kind === 'USAGE'
                          ? 'A usage plan is sold at one price only, so it cannot carry prices in other currencies. Create a separate usage plan for each currency.'
                          : 'A free plan has no price, so there is none to offer in another currency. Give it an amount above to add prices.'}
                      </p>
                    )}
                  </Modal>
                  <Modal
                    modalKey="entSlug"
                    modalValue={p.slug}
                    size="lg"
                    title={`What's included: ${p.name}`}
                    description="What a buyer gets with this plan. Features and usage allowances are read from this list every time, so a change here reaches current subscribers at once. Credits are granted when a subscription starts and again on each renewal, and a licence is issued when it starts."
                    trigger="What's included"
                    triggerClassName="inline-block py-1.5 cursor-pointer rounded text-xs text-[var(--color-primary)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]"
                  >
                    <div className="space-y-4">
                      {ents.length > 0 ? (
                        <ul className="divide-y divide-[var(--color-border)] rounded-md border border-[var(--color-border)]">
                          {ents.map((e) => (
                            <li key={e.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                              <span className="text-[var(--color-fg)]">
                                <Badge tone="neutral" mono className="mr-1.5">{e.kind}</Badge>
                                {entitlementLabel(e)} <FeatureType e={e} />
                              </span>
                              <ActionForm action={removeEntitlement.bind(null, applicationId, p.slug, e.id)}>
                                <ConfirmButton title="Remove from what is included?" confirm={`Remove "${entitlementLabel(e)}" from ${p.name}? ${REMOVAL_EFFECT[e.kind] ?? ''}`}>
                                  Remove
                                </ConfirmButton>
                              </ActionForm>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-sm text-[var(--color-muted-fg)]">
                          Nothing added yet. A plan with nothing here grants what its plan type gives by default.
                        </p>
                      )}
                      <EntitlementForm
                        action={addEntitlement.bind(null, applicationId, p.slug)}
                        {...(entFlash.slug === p.slug && {
                          error: entFlash.error,
                          errorDetail: entFlash.detail,
                          errorFix: entFlash.fix,
                        })}
                      />
                    </div>
                  </Modal>
                  {p.checkout?.ready === false &&
                    // Withheld when registering cannot clear what blocks the
                    // plan (no provider connected, or none that can charge its
                    // currency). Offering it there put a button on a live plan
                    // whose sole outcome was an error, in the very state this
                    // feature was written to explain.
                    registerCanHelp(p.checkout.blockers) &&
                    p.registrationStatus !== 'FAILED' &&
                    p.registrationStatus !== 'PENDING' && (
                      // Offered alongside Archive rather than instead of it:
                      // this plan is live and the operator may reasonably want
                      // either to fix it or to pull it down.
                      <ActionForm action={registerPlan.bind(null, applicationId, p.slug)} className="inline">
                        <SubmitButton
                          pendingLabel="Registering…"
                          className="inline-block py-1.5 rounded text-xs font-medium text-[var(--color-primary)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)] disabled:opacity-60"
                        >
                          Register
                        </SubmitButton>
                      </ActionForm>
                    )}
                  {p.kind === 'LICENSE' && (
                    <ActionForm action={issueMissingLicences.bind(null, applicationId, p.slug)} className="inline">
                      <SubmitButton
                        pendingLabel="Checking…"
                        title="Gives a licence to every current buyer of this plan who does not have one yet."
                        className="inline-block py-1.5 rounded text-xs font-medium text-[var(--color-primary)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)] disabled:opacity-60"
                      >
                        Issue missing licences
                      </SubmitButton>
                    </ActionForm>
                  )}
                  {p.registrationStatus === 'FAILED' || p.registrationStatus === 'PENDING' ? (
                    // Activating an unregistered plan is refused by the API,
                    // nothing can be sold against it until the provider accepts
                    // it. Offering "Reactivate" here would be a button whose
                    // only outcome is an error, so this offers the repair the
                    // API actually wants instead.
                    <ActionForm action={registerPlan.bind(null, applicationId, p.slug)} className="inline">
                      <SubmitButton
                        pendingLabel="Registering…"
                        className="inline-block py-1.5 rounded text-xs font-medium text-[var(--color-primary)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)] disabled:opacity-60"
                      >
                        Retry registration
                      </SubmitButton>
                    </ActionForm>
                  ) : (
                  <ActionForm action={setPlanActive.bind(null, applicationId, p.slug, !p.active)} className="inline">
                    {p.active ? (
                      <ConfirmButton title="Archive plan?" confirm={`Archive plan "${p.name}"? Customers on this plan stay subscribed. Nobody new can buy it.`}>
                        Archive
                      </ConfirmButton>
                    ) : (
                      <SubmitButton
                        pendingLabel="Reactivating…"
                        className="inline-block py-1.5 rounded text-xs font-medium text-[var(--color-fg)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)] disabled:opacity-60"
                      >
                        Reactivate
                      </SubmitButton>
                    )}
                  </ActionForm>
                  )}
                </div>
              </TD>
            </TR>
          );
        })}
      </TBody>
    </Table>
  );
}
