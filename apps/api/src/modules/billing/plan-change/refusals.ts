import type { Plan, Subscription } from '@prisma/client';
import { RekeyError } from '../../../lib/error.js';

type Named = Pick<Plan, 'slug'>;

function refusal(code: string, message: string, fix: string, details?: Record<string, string>): RekeyError {
  return new RekeyError({ statusCode: 409, code, message, fix, ...(details !== undefined && { details }) });
}

const CANCEL_AND_BUY =
  'Cancel the subscription with POST /api/v1/billing/subscription/cancel, and buy the other plan with POST /api/v1/billing/checkout when it ends.';

/**
 * Why a plan change is refused. Each has its own code, because each has a
 * different next step for the customer.
 *
 * @example
 * throw planChangeRefused.samePlan(target);
 */
export const planChangeRefused = {
  provider: (provider: string | null) =>
    refusal(
      'SUBSCRIPTION_CHANGE_NOT_AVAILABLE',
      provider === null
        ? 'This subscription is not paid through a payment provider, so its plan cannot be changed here.'
        : `A subscription paid through ${provider} cannot change plan.`,
      CANCEL_AND_BUY,
    ),
  trialing: () =>
    refusal(
      'SUBSCRIPTION_CHANGE_NOT_ACTIVE',
      'This subscription is in its free trial, and the plan can be changed once the trial has ended and been paid for.',
      'Try again after the trial, or cancel it and buy the other plan.',
      { status: 'TRIALING' },
    ),
  pastDue: () =>
    refusal(
      'SUBSCRIPTION_CHANGE_NOT_ACTIVE',
      'The last payment for this subscription failed, so its plan cannot be changed yet.',
      'Update the card with POST /api/v1/billing/subscription/payment-update-link. Once the open payment has gone through, change the plan.',
      { status: 'PAST_DUE' },
    ),
  cancelling: (cancelAt: Date) =>
    refusal(
      'SUBSCRIPTION_CHANGE_CANCELLING',
      `This subscription is cancelled and ends on ${cancelAt.toISOString().slice(0, 10)}.`,
      'Withdraw the cancellation first with POST /api/v1/billing/subscription/resume, then change the plan.',
      { cancelAt: cancelAt.toISOString() },
    ),
  notRecurring: (plan: Named) =>
    refusal(
      'SUBSCRIPTION_CHANGE_PLAN_NOT_RECURRING',
      `Plan "${plan.slug}" is not a subscription at a flat price, so a subscription cannot be moved to or from it.`,
      'Buy that plan with POST /api/v1/billing/checkout.',
    ),
  customTerms: () =>
    refusal(
      'SUBSCRIPTION_CHANGE_CUSTOM_TERMS',
      'This subscription has terms agreed with the seller, which a plan change would carry over to a plan they were not agreed for.',
      'Ask the seller to change the plan.',
    ),
  creditsUsed: (plan: Named) =>
    refusal(
      'SUBSCRIPTION_CHANGE_CREDITS_GRANTED',
      `Plan "${plan.slug}" handed out its credits for the whole year, so the rest of the year cannot be refunded.`,
      'Cancel at the end of the period, and buy the monthly plan then.',
    ),
  samePlan: (plan: Named) =>
    refusal(
      'SUBSCRIPTION_CHANGE_SAME_PLAN',
      `This subscription is already on plan "${plan.slug}".`,
      'Nothing to change. Pick another plan from GET /api/v1/billing/plans.',
    ),
  targetHeld: (plan: Named) =>
    refusal(
      'SUBSCRIPTION_CHANGE_TARGET_HELD',
      `There is already another subscription to plan "${plan.slug}" here.`,
      'Cancel the subscription you no longer need instead of changing it. GET /api/v1/billing/subscriptions lists them.',
    ),
  currency: (plan: Named, currency: string) =>
    refusal(
      'SUBSCRIPTION_CHANGE_CURRENCY_UNAVAILABLE',
      `Plan "${plan.slug}" has no price in ${currency}, the currency this subscription is paid in.`,
      `A subscription keeps its currency. The seller can add a ${currency} price to the plan; otherwise cancel and buy the plan in a currency it has.`,
      { currency },
    ),
  notReady: (plan: Named) =>
    refusal(
      'SUBSCRIPTION_CHANGE_PLAN_NOT_READY',
      `The price of plan "${plan.slug}" is not registered with the payment provider in its current mode.`,
      'Nothing was charged. The seller has to register the plan: Panel → your product → Products and pricing → Plans → Register.',
    ),
  changedMeanwhile: (subscription: Pick<Subscription, 'id'>) =>
    refusal(
      'SUBSCRIPTION_CHANGE_CONFLICT',
      `Subscription "${subscription.id}" changed while this request was being handled.`,
      'Nothing was charged by this request. Read the subscription again with GET /api/v1/billing/subscription, and retry if the plan is not the one you want.',
    ),
};
