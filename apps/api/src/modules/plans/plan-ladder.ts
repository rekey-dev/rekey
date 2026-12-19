import type { PlanLadderWarning, PlanSkippableStepWarning } from '@rekey.dev/shared-types';

/** One plan of the Application, as far as the ladder check needs it. */
export interface LadderPlan {
  id: string;
  slug: string;
  name: string;
  active: boolean;
  priority: number | null;
  requiresPlanId: string | null;
  /** The plan's default currency, or null for a plan with no flat price. */
  defaultCurrency: string | null;
  /** The lowest live price in each currency the plan is sold in. */
  prices: ReadonlyMap<string, number>;
  /** The plan's INT feature values, by key. */
  intFeatures: ReadonlyMap<string, number>;
}

function requires(plan: LadderPlan, targetId: string, byId: ReadonlyMap<string, LadderPlan>): boolean {
  const seen = new Set<string>();
  let next = plan.requiresPlanId;
  while (next !== null && !seen.has(next)) {
    if (next === targetId) return true;
    seen.add(next);
    next = byId.get(next)?.requiresPlanId ?? null;
  }
  return false;
}

/** A shared currency where `plan` costs no more than `other`, the plan's default currency first. */
function skippableIn(plan: LadderPlan, other: LadderPlan): { currency: string; amount: number; otherAmount: number } | null {
  const currencies = [...plan.prices.keys()].sort((a, b) => Number(b === plan.defaultCurrency) - Number(a === plan.defaultCurrency));
  for (const currency of currencies) {
    const amount = plan.prices.get(currency)!;
    const otherAmount = other.prices.get(currency);
    if (otherAmount !== undefined && amount <= otherAmount) return { currency, amount, otherAmount };
  }
  return null;
}

function skippedSteps(plan: LadderPlan, steps: readonly LadderPlan[], byId: ReadonlyMap<string, LadderPlan>): PlanSkippableStepWarning[] {
  const warnings: PlanSkippableStepWarning[] = [];
  for (const other of steps) {
    if (other.id === plan.id || requires(plan, other.id, byId)) continue;
    const price = skippableIn(plan, other);
    if (price === null) continue;
    for (const [feature, value] of plan.intFeatures) {
      const otherValue = other.intFeatures.get(feature);
      if (otherValue === undefined || otherValue >= value) continue;
      warnings.push({ kind: 'SKIPPABLE_STEP', feature, value, otherPlan: { slug: other.slug, name: other.name }, otherValue, ...price });
    }
  }
  return warnings.sort((a, b) => b.otherValue - a.otherValue);
}

/**
 * What an owner should know about each active plan's place in a ladder.
 *
 * `SKIPPABLE_STEP`: a cheaper-or-equal step of a number feature a buyer can
 * skip by buying this plan. Numbers merge by the highest value held, so
 * skipping a step costs the buyer nothing. Ranked plans are left out: only the
 * top one a subject holds counts, so they are tiers, not steps.
 *
 * `REQUIRED_PLAN_NOT_ON_SALE`: the required plan is archived, so only buyers
 * who already hold it can buy this one.
 *
 * @example
 * ladderWarnings(plans).get(fivePcPlan.id); // [{ kind: 'SKIPPABLE_STEP', feature: 'max_devices', value: 5, otherPlan: { slug: 'pc_4', name: '4 PCs' }, otherValue: 4, currency: 'USD', amount: 499, otherAmount: 499 }, ...]
 */
export function ladderWarnings(plans: readonly LadderPlan[]): Map<string, PlanLadderWarning[]> {
  const byId = new Map(plans.map((plan) => [plan.id, plan]));
  const steps = plans.filter((plan) => plan.active && plan.priority === null && plan.prices.size > 0);
  const out = new Map<string, PlanLadderWarning[]>();
  for (const plan of plans.filter((p) => p.active)) {
    const required = plan.requiresPlanId === null ? undefined : byId.get(plan.requiresPlanId);
    const warnings: PlanLadderWarning[] = [
      ...(required !== undefined && !required.active
        ? [{ kind: 'REQUIRED_PLAN_NOT_ON_SALE' as const, requiredPlan: { slug: required.slug, name: required.name } }]
        : []),
      ...(steps.includes(plan) ? skippedSteps(plan, steps, byId) : []),
    ];
    if (warnings.length > 0) out.set(plan.id, warnings);
  }
  return out;
}
