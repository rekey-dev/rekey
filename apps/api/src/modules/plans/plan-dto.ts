/**
 * One serialiser for plan lists, told who is reading.
 *
 * The operator list and the public catalogue both answer "can a buyer check
 * out on this plan", from the same `planCheckoutReadiness` pass, so the two
 * cannot disagree about whether a plan is buyable. What differs is how much of
 * the answer each audience gets:
 *
 *   - `operator`: `checkout: { ready, blockers }`. Each blocker names the
 *     provider that refuses, its error code and the repair, which is what an
 *     operator needs to fix the plan.
 *   - `public`: `checkout: { ready }` and nothing else. A buyer has no repair
 *     to make, and a blocker spells out configuration (which providers are
 *     connected, which of them lack a price for this plan, trial support) that
 *     a publishable key must not read. The boolean is enough for a pricing page
 *     to hide a plan that would fail at checkout.
 *
 * Both audiences get `prices`, every price the plan sells at with the default
 * first, and `price`, the one this caller's buyer would be charged. `price`
 * comes from `resolvePlanPrices`, which decides with the function checkout
 * uses.
 *
 * Each audience's plan is built field by field, never by spreading the row.
 * A column added to `plans` reaches nobody until it is named here, and the
 * public plan names no operator configuration: no provider ids, no
 * registration state, no `metadata`.
 *
 * Batched: one credential read and one price read for the whole page,
 * whatever its size, and for an operator two grouped reads of who is on the
 * prices. The public route is hit on every pricing page load, so
 * this must not grow with the number of plans (pinned by a query-count test).
 */

import type { PlanPrice } from '@prisma/client';
import {
  formatMoney,
  type PlanDto,
  type PlanLadderWarning,
  type PriceFallbackDto,
  type PublicPlanDto,
  type ResolvedPriceDto,
} from '@rekey.dev/shared-types';
import type { CheckoutPrice } from '../billing/checkout-price.js';
import { resolvePlanPrices, type PlanPriceContext } from '../billing/checkout-price-resolution.js';
import { WITH_DEFAULT_PRICE, withDefaultPrices, type PlanWithDefaultPrice } from './default-price.js';
import { planCheckoutReadiness, type PlanReadiness } from './plan-readiness.js';
import { planPricesService, toPlanPriceDto, toPublicPlanPriceDto } from './plan-prices.service.js';
import { NO_PRICE_USAGE, priceUsageFor, type PriceUsage } from './price-usage.js';
import type { Plan } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { entitlementsService, parseFeatureValue } from '../billing/entitlements.service.js';
import { ladderWarnings } from './plan-ladder.js';

export type PlanAudience = 'public' | 'operator';

/** An operator's plan as it leaves the API. Dates are still `Date`s: the reply serialiser writes them. */
export type OperatorPlanBody = Omit<PlanDto, 'createdAt' | 'updatedAt' | 'checkout' | 'metadata'> & {
  createdAt: Date;
  updatedAt: Date;
  metadata: Plan['metadata'];
};
export type PlanWithPrices = OperatorPlanBody;
export type OperatorPlan = OperatorPlanBody & { checkout: PlanReadiness; ladderWarnings: PlanLadderWarning[] };
export type PublicPlan = PublicPlanDto;

const READY: PlanReadiness = { ready: true, blockers: [] };

/**
 * An operator reading their own plans is no buyer: no country, nobody signed
 * in. The price resolved for them is each plan's default.
 */
const NO_BUYER: PlanPriceContext = { buyer: null, callerIsSecretKey: true, localPrices: 'trusted' };

function defaultFirst(plan: PlanWithDefaultPrice, prices: readonly PlanPrice[]): PlanPrice[] {
  return [...prices].sort(
    (a, b) =>
      Number(b.id === plan.defaultPriceId) - Number(a.id === plan.defaultPriceId) || a.currency.localeCompare(b.currency),
  );
}

const NO_USAGE: ReadonlyMap<string, PriceUsage> = new Map();

function priceIdsOf(pricesByPlan: ReadonlyMap<string, PlanPrice[]>): string[] {
  return [...pricesByPlan.values()].flatMap((prices) => prices.map((price) => price.id));
}

function additionalOnly(
  plans: readonly PlanWithDefaultPrice[],
  pricesByPlan: ReadonlyMap<string, PlanPrice[]>,
): Map<string, PlanPrice[]> {
  return new Map(
    plans.map((plan) => [plan.id, (pricesByPlan.get(plan.id) ?? []).filter((price) => price.id !== plan.defaultPriceId)]),
  );
}

/**
 * The selected price in its wire shape, or null for a plan with no flat price.
 *
 * @example
 * toResolvedPriceDto(selected); // { id: 'pp_1', currency: 'INR', amount: 149900, formatted: '₹1,499.00', isDefault: false, reason: 'country', requestedCurrency: null }
 */
export function toResolvedPriceDto(selected: CheckoutPrice | null | undefined): ResolvedPriceDto | null {
  if (selected === null || selected === undefined) return null;
  return {
    id: selected.planPriceId,
    currency: selected.currency,
    amount: selected.amount,
    formatted: formatMoney(selected.amount, selected.currency),
    isDefault: selected.isDefault,
    reason: selected.reason,
    requestedCurrency: selected.fallback?.requested.currency.toUpperCase() ?? null,
  };
}

/**
 * What a checkout tells its caller when it charges the default price in place
 * of the one selected, or null when it charges the one selected.
 *
 * @example
 * toPriceFallbackDto(selected)?.requested.formatted; // '₹1,499.00'
 */
export function toPriceFallbackDto(selected: CheckoutPrice | null): PriceFallbackDto | null {
  if (selected === null || selected.fallback === null) return null;
  const side = (price: { planPriceId: string; currency: string; amount: number }) => ({
    id: price.planPriceId,
    currency: price.currency,
    amount: price.amount,
    formatted: formatMoney(price.amount, price.currency),
  });
  return { requested: side(selected.fallback.requested), charged: side(selected), reason: selected.fallback.reason };
}

/**
 * The slug of each plan's required plan. Read from the page in hand, and from
 * the database only for a required plan outside it, so a page with no
 * requirements costs no query.
 */
async function requiredSlugs(plans: readonly Plan[]): Promise<Map<string, string>> {
  const slugs = new Map(plans.map((plan) => [plan.id, plan.slug]));
  const missing = [...new Set(plans.flatMap((plan) => (plan.requiresPlanId !== null && !slugs.has(plan.requiresPlanId) ? [plan.requiresPlanId] : [])))];
  if (missing.length > 0) {
    const rows = await prisma.plan.findMany({ where: { id: { in: missing } }, select: { id: true, slug: true } });
    for (const row of rows) slugs.set(row.id, row.slug);
  }
  return slugs;
}

/** Every plan of the Application checked for steps a buyer can skip and requirements no one can buy. */
async function ladderWarningsFor(applicationId: string): Promise<Map<string, PlanLadderWarning[]>> {
  const plans = await prisma.plan.findMany({ where: { applicationId }, include: WITH_DEFAULT_PRICE });
  const [entitlements, pricesByPlan] = await Promise.all([
    entitlementsService.resolveForPlans(plans),
    planPricesService.listForPlans(plans.map((plan) => plan.id)),
  ]);
  return ladderWarnings(
    plans.map((plan) => {
      const prices = new Map<string, number>();
      for (const row of pricesByPlan.get(plan.id) ?? []) prices.set(row.currency, Math.min(row.amount, prices.get(row.currency) ?? row.amount));
      return {
        id: plan.id,
        slug: plan.slug,
        name: plan.name,
        active: plan.active,
        priority: plan.priority,
        requiresPlanId: plan.requiresPlanId,
        defaultCurrency: plan.defaultPrice?.currency ?? null,
        prices,
        intFeatures: new Map(
          (entitlements.get(plan.id) ?? []).flatMap((e) => {
            const value = e.kind === 'FEATURE' && e.valueType === 'INT' ? parseFeatureValue(e.valueType, e.value) : null;
            return typeof value === 'number' ? [[e.key, value] as const] : [];
          }),
        ),
      };
    }),
  );
}

/** The fields both audiences get. Every one is named: nothing is spread from the row. */
function commonFields(plan: PlanWithDefaultPrice, price: ResolvedPriceDto | null, slugs: ReadonlyMap<string, string>) {
  return {
    id: plan.id,
    slug: plan.slug,
    name: plan.name,
    kind: plan.kind,
    interval: plan.interval,
    isFree: plan.isFree,
    trialDays: plan.trialDays,
    licenseKind: plan.licenseKind,
    licenseSeatsAllowed: plan.licenseSeatsAllowed,
    licenseDurationDays: plan.licenseDurationDays,
    licenseUpdateDays: plan.licenseUpdateDays,
    licenseTrialDays: plan.licenseTrialDays,
    meterSlug: plan.meterSlug,
    creditsAmount: plan.creditsAmount,
    requiresPlan: plan.requiresPlanId === null ? null : (slugs.get(plan.requiresPlanId) ?? null),
    price,
  };
}

function operatorPlan(
  plan: PlanWithDefaultPrice,
  prices: readonly PlanPrice[],
  price: ResolvedPriceDto | null,
  usage: ReadonlyMap<string, PriceUsage>,
  slugs: ReadonlyMap<string, string>,
): OperatorPlanBody {
  return {
    ...commonFields(plan, price, slugs),
    applicationId: plan.applicationId,
    prices: prices.map((row) => toPlanPriceDto(row, plan, usage.get(row.id) ?? NO_PRICE_USAGE)),
    defaultPriceId: plan.defaultPriceId,
    localPrices: plan.localPrices,
    priority: plan.priority,
    active: plan.active,
    registrationStatus: plan.registrationStatus,
    registrationError: plan.registrationError,
    metadata: plan.metadata,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function publicPlan(
  plan: PlanWithDefaultPrice,
  prices: readonly PlanPrice[],
  price: ResolvedPriceDto | null,
  ready: boolean,
  slugs: ReadonlyMap<string, string>,
): PublicPlan {
  return {
    ...commonFields(plan, price, slugs),
    prices: prices.map((row) => toPublicPlanPriceDto(row, plan)),
    checkout: { ready },
  };
}

/**
 * One plan with its prices, for an operator route that returns a single plan.
 *
 * @example
 * return { success: true, data: await withPrices(plan) };
 */
export async function withPrices(plan: Plan): Promise<PlanWithPrices> {
  const [priced] = await withPricesForAll([plan]);
  return priced!;
}

/**
 * A page of plans with their prices, for an operator route. One price query.
 *
 * @example
 * return { success: true, data: paged(await withPricesForAll(items), total, take, skip) };
 */
export async function withPricesForAll(rows: Plan[]): Promise<PlanWithPrices[]> {
  const plans = await withDefaultPrices(rows);
  const pricesByPlan = await planPricesService.listForPlans(plans.map((plan) => plan.id));
  const applicationId = plans[0]?.applicationId ?? '';
  const [selected, usage, slugs] = await Promise.all([
    resolvePlanPrices(applicationId, plans, NO_BUYER, additionalOnly(plans, pricesByPlan)),
    priceUsageFor(priceIdsOf(pricesByPlan)),
    requiredSlugs(plans),
  ]);
  return plans.map((plan) =>
    operatorPlan(plan, defaultFirst(plan, pricesByPlan.get(plan.id) ?? []), toResolvedPriceDto(selected.get(plan.id)?.price), usage, slugs),
  );
}

export async function serializePlans(applicationId: string, plans: Plan[], audience: 'operator'): Promise<OperatorPlan[]>;
export async function serializePlans(
  applicationId: string,
  plans: Plan[],
  audience: 'public',
  context: PlanPriceContext,
): Promise<PublicPlan[]>;
export async function serializePlans(
  applicationId: string,
  rows: Plan[],
  audience: PlanAudience,
  context: PlanPriceContext = NO_BUYER,
): Promise<Array<OperatorPlan | PublicPlan>> {
  const plans = await withDefaultPrices(rows);
  const pricesByPlan = await planPricesService.listForPlans(plans.map((plan) => plan.id));
  const additional = additionalOnly(plans, pricesByPlan);
  // Who is on each price is the operator's to know, and is not read for a pricing page.
  const [readiness, selected, usage, slugs, warnings] = await Promise.all([
    planCheckoutReadiness(applicationId, plans, additional),
    resolvePlanPrices(applicationId, plans, context, additional),
    audience === 'operator' ? priceUsageFor(priceIdsOf(pricesByPlan)) : NO_USAGE,
    requiredSlugs(plans),
    audience === 'operator' && plans.length > 0 ? ladderWarningsFor(applicationId) : new Map<string, PlanLadderWarning[]>(),
  ]);
  return plans.map((plan) => {
    const checkout = readiness.get(plan.id) ?? READY;
    const prices = defaultFirst(plan, pricesByPlan.get(plan.id) ?? []);
    const selection = selected.get(plan.id);
    const price = toResolvedPriceDto(selection?.price);
    return audience === 'operator'
      ? { ...operatorPlan(plan, prices, price, usage, slugs), checkout, ladderWarnings: warnings.get(plan.id) ?? [] }
      : publicPlan(plan, prices, price, checkout.ready && selection?.buyerCanCheckOut !== false, slugs);
  });
}
