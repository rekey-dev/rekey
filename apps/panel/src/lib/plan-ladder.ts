import type { PlanLadderWarning, PlanSkippableStepWarning } from '@rekey.dev/shared-types';
import { formatMoney } from './format';

/**
 * The plans page's note on a plan a customer can buy without paying for a
 * cheaper step first. Names the closest step; `warnings` is closest first.
 *
 * @example
 * skippedStepText('5 PCs', warnings); // 'A customer can buy 5 PCs (US$4.99) without buying 4 PCs (US$4.99) first, …'
 */
export function skippedStepText(planName: string, all: readonly PlanLadderWarning[]): string | null {
  const warnings = all.filter((w): w is PlanSkippableStepWarning => w.kind === 'SKIPPABLE_STEP');
  const [closest] = warnings;
  if (!closest) return null;
  const others = new Set(warnings.map((w) => w.otherPlan.slug)).size - 1;
  const other = closest.otherPlan.name;
  return (
    `A customer can buy ${planName} (${formatMoney(closest.amount, closest.currency)}) without buying ${other} ` +
    `(${formatMoney(closest.otherAmount, closest.currency)}) first, and still gets ${closest.feature} ${closest.value}. ` +
    `A customer holding both plans gets the higher number, not the sum.` +
    (others > 0 ? ` ${others === 1 ? 'One more cheaper plan is' : `${others} more cheaper plans are`} skipped the same way.` : '') +
    ` To stop it, set "Can only be bought after" to ${other}, or raise the ${closest.currency} price of ${planName}.`
  );
}

/**
 * The plans page's note on a plan whose "Can only be bought after" plan is
 * archived, so only customers who already hold that plan can buy it.
 *
 * @example
 * requiredPlanNotOnSaleText(warnings); // 'Only customers who already hold 1 PC can buy this plan: 1 PC is no longer on sale. …'
 */
export function requiredPlanNotOnSaleText(warnings: readonly PlanLadderWarning[]): string | null {
  const archived = warnings.find((w) => w.kind === 'REQUIRED_PLAN_NOT_ON_SALE');
  if (!archived) return null;
  const name = archived.requiredPlan.name;
  return (
    `Only customers who already hold ${name} can buy this plan: ${name} is no longer on sale. ` +
    `To sell it to new customers, reactivate ${name} or change "Can only be bought after".`
  );
}
