/** Moving a subscriber to another plan, as the portal offers and explains it. */

import type { PlanChangePreviewDto } from '@rekey.dev/shared-types';
import { formatDate, formatMoney, type PortalLocale } from './format';

interface HeldSubscription {
  id: string;
  planId: string;
  status: string;
  provider: string | null;
  providerSubId: string | null;
  cancelAt: string | Date | null;
}

/**
 * The subscription a "Switch to this plan" button would move, or null when
 * there is none, or more than one and the buyer would have to say which.
 *
 * @example
 * switchableSubscription(subscriptions, plans)?.id; // 'sub_1'
 */
export function switchableSubscription<S extends HeldSubscription>(
  subscriptions: readonly S[],
  plans: ReadonlyArray<{ id: string; kind: string; isFree: boolean }>,
): S | null {
  const recurring = subscriptions.filter((sub) => {
    const plan = plans.find((p) => p.id === sub.planId);
    // A plan that has left the catalogue still counts: its subscriber can move off it.
    return sub.providerSubId !== null && (plan === undefined || (plan.kind === 'SUBSCRIPTION' && !plan.isFree));
  });
  const [only, ...others] = recurring;
  if (only === undefined || others.length > 0) return null;
  return only.provider === 'stripe' && only.status !== 'PENDING' ? only : null;
}

/** @example planSwitchPath('acme', 'team', 'sub_1'); // '/acme/plans/team/switch?sub=sub_1' */
export function planSwitchPath(slug: string, planSlug: string, subscriptionId: string): string {
  return `/${slug}/plans/${encodeURIComponent(planSlug)}/switch?sub=${encodeURIComponent(subscriptionId)}`;
}

/**
 * What the customer is about to pay, one sentence each.
 *
 * @example
 * switchTerms(preview, 'en-US', 'UTC');
 * // ['You pay $10.00 today.', 'Then $30.00 every month from Jan 31, 2027.']
 */
export function switchTerms(preview: PlanChangePreviewDto, locale: PortalLocale, timeZone: string): string[] {
  const money = (amount: number): string => formatMoney(amount, preview.currency, locale);
  const every = preview.newPlan.interval === 'YEAR' ? 'every year' : 'every month';
  const from = preview.renewsAt === null ? '' : ` from ${formatDate(preview.renewsAt, locale, timeZone)}`;
  return [
    preview.amountDueNow > 0 ? `You pay ${money(preview.amountDueNow)} today.` : 'You pay nothing today.',
    `Then ${money(preview.renewalAmount)} ${every}${from}.`,
    ...(preview.credit > 0 ? [`${money(preview.credit)} for the time you have already paid for is taken off your next payments.`] : []),
    ...(preview.unusedTimeCredited
      ? []
      : ['The time left on your current plan is not refunded, because you already have its credits.']),
  ];
}

const REFUSED: Record<string, string> = {
  SUBSCRIPTION_CHANGE_PAYMENT_FAILED:
    'Your card was not charged and your plan has not changed. Update your payment method on your account page, then try again.',
  SUBSCRIPTION_CHANGE_NOT_AVAILABLE:
    'Your payment provider can’t move a subscription to another plan. Cancel your current plan, and start the new one when it ends.',
  SUBSCRIPTION_CHANGE_CANCELLING: 'Your plan is set to end. Choose “Keep my plan” on your account page first, then switch.',
  SUBSCRIPTION_CHANGE_CREDITS_GRANTED:
    'You already have this year’s credits, so your plan can’t be changed to a monthly one until it ends.',
  SUBSCRIPTION_CHANGE_CURRENCY_UNAVAILABLE: 'This plan has no price in the currency you pay in, so you can’t switch to it.',
  SUBSCRIPTION_CHANGE_CUSTOM_TERMS: 'Your plan was arranged for you, so it can’t be changed here.',
  SUBSCRIPTION_CHANGE_TARGET_HELD: 'You already have this plan.',
  SUBSCRIPTION_CHANGE_SAME_PLAN: 'You already have this plan.',
  SUBSCRIPTION_CHANGE_CONFLICT: 'Your subscription has just changed. Go back to your account to see it.',
  BILLING_REQUIRED_PLAN_NOT_HELD: 'This plan is an add-on to one you would be leaving, so you can’t switch to it.',
  PLAN_INACTIVE: 'That plan isn’t available any more.',
  PLAN_NOT_FOUND: 'That plan isn’t available any more.',
  SUBSCRIPTION_NOT_FOUND: 'We couldn’t find that subscription. It may already be cancelled.',
};

/** @example switchRefusal('SUBSCRIPTION_CHANGE_NOT_ACTIVE', 'TRIALING'); */
export function switchRefusal(code: string, status?: string): string {
  if (code === 'SUBSCRIPTION_CHANGE_NOT_ACTIVE') {
    return status === 'TRIALING'
      ? 'You can switch once your free trial has ended.'
      : 'Your last payment did not go through. Update your payment method on your account page, then switch.';
  }
  return REFUSED[code] ?? 'Your plan can’t be changed right now. Nothing was charged.';
}
