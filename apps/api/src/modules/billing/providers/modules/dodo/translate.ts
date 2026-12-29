/**
 * Dodo Payments webhook events as Rekey domain events
 * (https://docs.dodopayments.com/developer-resources/webhooks/intents/webhook-events-guide).
 *
 * Money arrives on `payment.*` and `refund.*`, and leaves on a lost or
 * accepted `dispute.*`; the lifecycle on
 * `subscription.*`. A subscription's first payment is what activates it,
 * carrying its charge, so a wrong amount grants nothing. Dodo sends each
 * subscription event with the subscription's state when it was sent, so the
 * status is read from the object, never from the event type. Dodo retries
 * the original body for about 28 hours, so each event carries its send time
 * and one older than the last applied to the subscription changes nothing.
 *
 * A charge reaches the appliers with its amount and currency, and the
 * appliers hold it to the exact price. A payment whose metadata does not carry
 * Rekey's checkout id, or names another Application, is filed as an unapplied
 * payment: it is never matched to an end-user by email.
 */

import type { DomainBillingEvent, LocalSubscriptionStatus, TranslateCtx } from '../../module-types.js';
import { DODO_METADATA_KEYS } from '../../dodo.js';

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function asDate(value: unknown): Date | null {
  const text = asText(value);
  if (text === null) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Subscription statuses Rekey mirrors. `pending` and `failed` are not: both
 * are a checkout that never paid. A pause, which the buyer can make in Dodo's
 * customer portal, ends access at Dodo at once, so it is PENDING here as a
 * paused Stripe subscription is, and the `active` sent on resume restores it.
 */
const SUBSCRIPTION_STATUS: Readonly<Record<string, LocalSubscriptionStatus>> = {
  active: 'ACTIVE',
  paused: 'PENDING',
  on_hold: 'PAST_DUE',
  past_due: 'PAST_DUE',
  cancelled: 'CANCELED',
  expired: 'EXPIRED',
};

type Stamp = { kind: 'none' } | { kind: 'other_application' } | { kind: 'this_application'; checkoutSessionId: string | null };

/** What the object's metadata says about which Rekey checkout and Application it belongs to. */
function stampOf(object: Json, applicationId: string): Stamp {
  const metadata = asObject(object.metadata);
  const checkout = asText(metadata?.[DODO_METADATA_KEYS.checkout]);
  const application = asText(metadata?.[DODO_METADATA_KEYS.application]);
  if (checkout === null && application === null) return { kind: 'none' };
  // Half a stamp is a disagreement, not a match.
  if (application !== applicationId || checkout === null) return { kind: 'other_application' };
  return { kind: 'this_application', checkoutSessionId: checkout };
}

/** The one product a payment is for, when it names exactly one. */
function singleProduct(payment: Json): string | null {
  const cart = Array.isArray(payment.product_cart) ? payment.product_cart : [];
  const line = cart.length === 1 ? asObject(cart[0]) : null;
  if (line === null || (line.quantity !== undefined && line.quantity !== 1)) return null;
  return asText(line.product_id);
}

interface Charge {
  providerPaymentId: string;
  amount: number | null;
  currency: string | null;
  description: string | null;
}

function chargeOf(payment: Json): Charge | null {
  const providerPaymentId = asText(payment.payment_id);
  if (providerPaymentId === null) return null;
  return {
    providerPaymentId,
    amount: typeof payment.total_amount === 'number' ? payment.total_amount : null,
    currency: asText(payment.currency)?.toUpperCase() ?? null,
    description: null,
  };
}

/** A subscription's first payment, as opposed to a renewal or a plan-change proration. */
function isFirstPayment(payment: Json): boolean {
  const chargeType = asText(payment.charge_type);
  return chargeType === null ? asText(payment.checkout_session_id) !== null : chargeType === 'new';
}

type Base = { providerEventId: string; applicationId: string; raw: unknown };

/** How long a subscription event waits for its checkout's first payment before it is dropped. */
const DEFER_UNLINKED_MS = 24 * 60 * 60 * 1000;

function unattributed(charge: Charge, base: Base): DomainBillingEvent {
  return {
    type: 'payment.succeeded',
    ...base,
    providerPaymentId: charge.providerPaymentId,
    providerSubscriptionId: null,
    amount: charge.amount,
    currency: charge.currency,
    description: charge.description,
    firstPeriod: true,
  };
}

function paymentSucceeded(payment: Json, base: Base, ctx: TranslateCtx): DomainBillingEvent[] {
  const charge = chargeOf(payment);
  const status = asText(payment.status);
  if (charge === null || (status !== null && status !== 'succeeded')) {
    ctx.log.warn({ eventId: base.providerEventId, status }, 'dodo payment.succeeded without a payment id or not succeeded, ignored');
    return [];
  }
  const stamp = stampOf(payment, base.applicationId);
  if (stamp.kind === 'other_application') {
    ctx.log.warn({ eventId: base.providerEventId }, 'dodo payment metadata names another Application or half a checkout, filed as unapplied');
    return [unattributed(charge, base)];
  }
  const subscriptionId = asText(payment.subscription_id);
  const checkoutSessionId = stamp.kind === 'this_application' ? stamp.checkoutSessionId : null;

  const productId = singleProduct(payment);
  if (subscriptionId === null || isFirstPayment(payment)) {
    // The product is what ties the charge to the checkout's price: metadata
    // alone can be attached to a payment for some other product.
    if (checkoutSessionId === null || productId === null) return [unattributed(charge, base)];
    return [
      {
        type: 'checkout.completed',
        ...base,
        checkoutSessionId,
        providerSubscriptionId: subscriptionId,
        payment: {
          providerPaymentId: charge.providerPaymentId,
          amount: charge.amount,
          currency: charge.currency,
          description: charge.description,
          providerPriceId: productId,
        },
      },
    ];
  }
  return [
    {
      type: 'payment.succeeded',
      ...base,
      providerPaymentId: charge.providerPaymentId,
      providerSubscriptionId: subscriptionId,
      amount: charge.amount,
      currency: charge.currency,
      description: charge.description,
      firstPeriod: false,
      // Dodo's renewal payment does not say which period it pays for, and the
      // subscription's new billing date may arrive after it.
      periodRef: `payment:${charge.providerPaymentId}`,
      ...(productId !== null && { providerPriceId: productId }),
    },
  ];
}

function paymentFailed(payment: Json, base: Base, observedAt: Date | null): DomainBillingEvent[] | null {
  const charge = chargeOf(payment);
  const subscriptionId = asText(payment.subscription_id);
  // A failed attempt inside an open checkout: the buyer can still pay, so it changes nothing.
  if (charge === null || subscriptionId === null || isFirstPayment(payment)) return null;
  return [
    {
      type: 'payment.failed',
      ...base,
      providerPaymentId: charge.providerPaymentId,
      providerSubscriptionId: subscriptionId,
      requireLocalSubscription: true,
      amount: charge.amount,
      currency: charge.currency,
      description: charge.description,
      ...(observedAt !== null && { providerObservedAt: observedAt }),
    },
  ];
}

function subscriptionChanged(subscription: Json, base: Base, observedAt: Date | null, ctx: TranslateCtx): DomainBillingEvent[] {
  const subscriptionId = asText(subscription.subscription_id);
  const dodoStatus = asText(subscription.status);
  const status = dodoStatus === null ? undefined : SUBSCRIPTION_STATUS[dodoStatus];
  if (subscriptionId === null || status === undefined) {
    ctx.log.info({ eventId: base.providerEventId, status: dodoStatus }, 'dodo subscription event with a status Rekey does not mirror, ignored');
    return [];
  }
  const stamp = stampOf(subscription, base.applicationId);
  if (stamp.kind === 'other_application') {
    ctx.log.warn({ eventId: base.providerEventId }, 'dodo subscription metadata names another Application, ignored');
    return [];
  }
  const live = status === 'ACTIVE' || status === 'PAST_DUE';
  const nextBilling = asDate(subscription.next_billing_date);
  const type =
    status === 'ACTIVE' ? 'subscription.activated' : status === 'PAST_DUE' || status === 'PENDING' ? 'subscription.past_due' : 'subscription.canceled';
  return [
    {
      type,
      ...base,
      providerSubscriptionId: subscriptionId,
      status,
      ...(live && nextBilling !== null && { currentPeriodEnd: nextBilling }),
      ...(live && { cancelAt: subscription.cancel_at_next_billing_date === true ? nextBilling : null }),
      ...(status === 'CANCELED' && { canceledAt: asDate(subscription.cancelled_at) ?? new Date() }),
      ...(observedAt !== null && { providerObservedAt: observedAt }),
      // A Rekey checkout's subscription can be reported before its first
      // payment has linked it; that event waits for the payment. Only while
      // young: a first payment that was refused never links it.
      ...(stamp.kind === 'this_application' &&
        observedAt !== null &&
        Date.now() - observedAt.getTime() < DEFER_UNLINKED_MS && { deferUntilLinked: true }),
    },
  ];
}

function refunded(refund: Json, base: Base, ctx: TranslateCtx): DomainBillingEvent[] {
  const refundId = asText(refund.refund_id);
  const paymentId = asText(refund.payment_id);
  if (refundId === null || paymentId === null) {
    ctx.log.warn({ eventId: base.providerEventId }, 'dodo refund event without a refund id or payment id, ignored');
    return [];
  }
  const status = asText(refund.status);
  return [
    {
      type: 'payment.refunded',
      ...base,
      providerPaymentId: paymentId,
      providerSubscriptionId: null,
      amount: typeof refund.amount === 'number' ? refund.amount : null,
      currency: asText(refund.currency)?.toUpperCase() ?? null,
      description: null,
      providerRefundId: refundId,
      refundStatus: status === 'succeeded' ? 'succeeded' : status === 'failed' ? 'failed' : 'pending',
    },
  ];
}

/** The dispute outcomes in which the money left the merchant: lost, or conceded without a challenge. */
const DISPUTES_THAT_TAKE_MONEY = new Set(['dispute.lost', 'dispute.accepted']);

function disputeTookMoney(dispute: Json, base: Base, ctx: TranslateCtx): DomainBillingEvent[] {
  const disputeId = asText(dispute.dispute_id);
  const paymentId = asText(dispute.payment_id);
  if (disputeId === null || paymentId === null) {
    ctx.log.warn({ eventId: base.providerEventId }, 'dodo dispute event without a dispute id or payment id, ignored');
    return [];
  }
  // Dodo documents the amount as a string; its other amounts are integer minor units.
  const written = typeof dispute.amount === 'number' ? String(dispute.amount) : asText(dispute.amount);
  return [
    {
      type: 'payment.refunded',
      ...base,
      providerPaymentId: paymentId,
      providerSubscriptionId: null,
      amount: written !== null && /^\d+$/.test(written) ? Number(written) : null,
      ...(written !== null && { reportedAmount: written }),
      currency: asText(dispute.currency)?.toUpperCase() ?? null,
      description: null,
      providerRefundId: `dispute:${disputeId}`,
      chargeback: true,
      disputeLost: true,
    },
  ];
}

/**
 * @example
 * translateDodoEvent({ type: 'payment.succeeded', data: { payment_id: 'pay_1', … } }, { ...ctx, providerEventId: 'msg_1' });
 */
export function translateDodoEvent(payload: unknown, ctx: TranslateCtx): DomainBillingEvent[] | null {
  const event = asObject(payload);
  const type = asText(event?.type);
  const data = asObject(event?.data);
  const applicationId = ctx.applicationId;
  if (applicationId === null) {
    ctx.log.error({ eventType: type }, 'dodo translate without a route-resolved application');
    return [];
  }
  if (data === null || type === null) return [];
  const base: Base = { providerEventId: ctx.providerEventId ?? '', applicationId, raw: payload };
  const observedAt = asDate(event?.timestamp);

  if (type === 'payment.succeeded') return paymentSucceeded(data, base, ctx);
  if (type === 'payment.failed') return paymentFailed(data, base, observedAt);
  if (type === 'refund.succeeded' || type === 'refund.failed') return refunded(data, base, ctx);
  if (DISPUTES_THAT_TAKE_MONEY.has(type)) return disputeTookMoney(data, base, ctx);
  if (type.startsWith('dispute.')) return [];
  if (type.startsWith('subscription.')) return subscriptionChanged(data, base, observedAt, ctx);
  return null;
}
