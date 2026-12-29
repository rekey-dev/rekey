/**
 * Moving a running Stripe subscription to another registered price. Every
 * amount here is Stripe's own: nothing is prorated locally.
 */

import type Stripe from 'stripe';
import { RekeyError } from '../../../lib/error.js';
import { providerRegistration } from '../priced-plan.js';
import { fromProviderAmount, toProviderAmount } from './stripe-money.js';
import { includeTaxInPrice } from './stripe-tax.js';
import type {
  SubscriptionPlanChangeInput,
  SubscriptionPlanChangePreview,
  SubscriptionPlanSnapshot,
} from './types.js';

/**
 * A change runs inside a database transaction that holds the subscription, so
 * a failed request is not repeated here: the customer's own retry carries the
 * same idempotency key.
 */
const ONCE = { maxNetworkRetries: 0 } as const;

interface Holding {
  subscription: Stripe.Subscription;
  item: Stripe.SubscriptionItem;
}

function dateOf(seconds: unknown): Date | null {
  return typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000) : null;
}

function snapshotOf(item: Stripe.SubscriptionItem): SubscriptionPlanSnapshot {
  return {
    providerPriceId: item.price.id,
    currentPeriodStart: dateOf(item.current_period_start),
    currentPeriodEnd: dateOf(item.current_period_end),
  };
}

function outOfStep(why: string): RekeyError {
  return new RekeyError({
    statusCode: 409,
    code: 'SUBSCRIPTION_CHANGE_OUT_OF_STEP',
    message: `This subscription cannot change plan here, because at Stripe ${why}.`,
    fix: 'Nothing was charged. Wait a minute and try again. If it stays, the seller has to look at this subscription in the Stripe dashboard.',
  });
}

function onlyItem(subscription: Stripe.Subscription): Stripe.SubscriptionItem {
  const items = subscription.items.data;
  const item = items[0];
  if (items.length !== 1 || item === undefined) throw outOfStep('it does not hold exactly one price');
  if (item.quantity !== undefined && item.quantity !== 1) throw outOfStep(`it is for a quantity of ${item.quantity}`);
  return item;
}

async function holding(stripe: Stripe, providerSubId: string): Promise<Holding> {
  const subscription = await stripe.subscriptions.retrieve(providerSubId, {}, ONCE);
  return { subscription, item: onlyItem(subscription) };
}

function assertChangeable(subscription: Stripe.Subscription): void {
  if (subscription.status !== 'active') throw outOfStep(`its status is "${subscription.status}"`);
  if (subscription.cancel_at_period_end || subscription.cancel_at !== null) throw outOfStep('it is set to end');
  if (subscription.collection_method !== 'charge_automatically') throw outOfStep('it is paid by invoice, not by a saved card');
  if (subscription.schedule !== null && subscription.schedule !== undefined) throw outOfStep('a schedule controls it');
  if (subscription.pause_collection !== null && subscription.pause_collection !== undefined) throw outOfStep('its payments are paused');
}

type Billing = 'always_invoice' | 'create_prorations' | 'none';

function sameInterval(price: Stripe.Price, input: SubscriptionPlanChangeInput): boolean {
  return price.recurring?.interval === (input.target.interval === 'YEAR' ? 'year' : 'month') && price.recurring.interval_count === 1;
}

/**
 * Upgrades and interval changes are paid for now. A cheaper plan at the same
 * interval credits the difference to the next invoice. Unused time that is
 * worth nothing back is left out of the bill.
 */
function billingOf(price: Stripe.Price, input: SubscriptionPlanChangeInput): Billing {
  const same = sameInterval(price, input);
  const cheaper = toProviderAmount(input.target.currency, input.target.amount) < (price.unit_amount ?? 0);
  if (same && cheaper) return input.creditUnusedTime ? 'create_prorations' : 'none';
  if (same || input.creditUnusedTime) return 'always_invoice';
  return 'none';
}

function targetPriceId(input: SubscriptionPlanChangeInput): string {
  const { priceId } = providerRegistration(input.target, 'stripe');
  if (priceId === undefined) throw new Error(`Plan ${input.target.slug} has no registered Stripe price.`);
  return priceId;
}

/** Stripe answers a declined or unauthenticated payment with `StripeCardError`, and changes nothing. */
function isRefusedPayment(err: unknown): boolean {
  return (err as { type?: unknown } | null)?.type === 'StripeCardError' || (err as { statusCode?: unknown } | null)?.statusCode === 402;
}

/**
 * @example
 * const now = await changeStripePlan(stripe, { providerSubId: 'sub_1', target, creditUnusedTime: true, idempotencyKey });
 * now.providerPriceId; // the target's price
 */
export async function changeStripePlan(
  stripe: Stripe,
  input: SubscriptionPlanChangeInput & { idempotencyKey: string },
): Promise<SubscriptionPlanSnapshot> {
  const price = targetPriceId(input);
  const { subscription, item } = await holding(stripe, input.providerSubId);
  if (item.price.id === price) return snapshotOf(item);
  assertChangeable(subscription);
  if (subscription.automatic_tax?.enabled === true) await includeTaxInPrice(stripe, price);
  try {
    const updated = await stripe.subscriptions.update(
      input.providerSubId,
      {
        items: [{ id: item.id, price, quantity: 1 }],
        proration_behavior: billingOf(item.price, input),
        payment_behavior: 'error_if_incomplete',
        ...(input.endDiscount && { discounts: '' as const }),
      },
      { ...ONCE, idempotencyKey: input.idempotencyKey },
    );
    return snapshotOf(onlyItem(updated));
  } catch (err) {
    if (!isRefusedPayment(err)) throw err;
    throw new RekeyError({
      statusCode: 402,
      code: 'SUBSCRIPTION_CHANGE_PAYMENT_FAILED',
      message: 'The payment for the new plan did not go through, so the plan was not changed.',
      fix: 'Update the card with POST /api/v1/billing/subscription/payment-update-link, or ask the bank to approve the payment, then try again. The subscription is as it was.',
      cause: err,
    });
  }
}

function isProration(line: Stripe.InvoiceLineItem): boolean {
  return (
    line.parent?.subscription_item_details?.proration === true || line.parent?.invoice_item_details?.proration === true
  );
}

function netOf(line: Stripe.InvoiceLineItem): number {
  const discounts = line.discount_amounts ?? [];
  return line.amount - discounts.reduce((sum, discount) => sum + discount.amount, 0);
}

/**
 * @example
 * const preview = await previewStripePlanChange(stripe, { providerSubId: 'sub_1', target, creditUnusedTime: true });
 * preview.amountDueNow; // 1000
 */
export async function previewStripePlanChange(
  stripe: Stripe,
  input: SubscriptionPlanChangeInput,
): Promise<SubscriptionPlanChangePreview> {
  const price = targetPriceId(input);
  const { subscription, item } = await holding(stripe, input.providerSubId);
  assertChangeable(subscription);
  // Stripe refuses to preview a taxed subscription on a price with no tax
  // behaviour. This is the same one-way setting a checkout of the plan makes.
  if (subscription.automatic_tax?.enabled === true) await includeTaxInPrice(stripe, price);
  const behaviour = billingOf(item.price, input);
  const newInterval = !sameInterval(item.price, input);
  const proposed = {
    subscription: input.providerSubId,
    ...(input.endDiscount && { discounts: '' as const }),
    subscription_details: {
      items: [{ id: item.id, price, quantity: 1 }],
      proration_behavior: behaviour,
    },
  };
  const [next, recurring] = await Promise.all([
    stripe.invoices.createPreview(proposed),
    stripe.invoices.createPreview({ ...proposed, preview_mode: 'recurring' }),
  ]);

  const startsNow = (line: Stripe.InvoiceLineItem): boolean =>
    isProration(line) || (newInterval && line.period.start * 1000 <= Date.now() + 60_000);
  const nowLines = next.lines.data.filter(startsNow);
  const chargesNow = newInterval || behaviour === 'always_invoice';
  const wholeInvoiceIsNow = chargesNow && nowLines.length === next.lines.data.length && !next.lines.has_more;
  const net = nowLines.reduce((sum, line) => sum + netOf(line), 0);
  const due = !chargesNow ? 0 : wholeInvoiceIsNow ? next.amount_due : Math.max(0, net);

  const newPeriodEnd = Math.max(0, ...nowLines.filter((line) => line.amount >= 0).map((line) => line.period.end));
  const minor = (wire: number): number => fromProviderAmount(next.currency, wire);
  return {
    currency: next.currency.toUpperCase(),
    amountDueNow: minor(due),
    credit: minor(Math.max(0, -net)),
    renewalAmount: minor(recurring.total),
    renewsAt: dateOf(newInterval ? newPeriodEnd : item.current_period_end),
  };
}

/**
 * @example
 * const now = await readStripePlan(stripe, 'sub_1'); // null when it holds several prices
 */
export async function readStripePlan(stripe: Stripe, providerSubId: string): Promise<SubscriptionPlanSnapshot | null> {
  const subscription = await stripe.subscriptions.retrieve(providerSubId);
  const items = subscription.items.data;
  return items.length === 1 && items[0] !== undefined ? snapshotOf(items[0]) : null;
}
