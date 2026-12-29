/**
 * Tebex webhook events as Rekey domain events.
 *
 * Subscriptions are driven by the `recurring-payment.*` events, which carry
 * the recurring payment's reference and the payment that paid for it. A
 * `payment.completed` that belongs to a recurring payment is left to them,
 * because nothing in it says whether it is the first payment or a renewal.
 *
 * Every charge reaches the appliers with its amount and currency, and the
 * appliers hold it to the price the checkout was opened at before anything is
 * granted. A payment without Rekey's checkout id in `custom`, with one
 * naming another Application, without the checkout's proof, or paid partly
 * with a coupon or gift card, is filed as an unapplied payment: it is never matched to an end-user by email
 * or username.
 */

import type { DomainBillingEvent, TranslateCtx } from '../../module-types.js';
import {
  TEBEX_PAYMENT_STATUS,
  asObject,
  carriesCheckoutProof,
  asText,
  paymentStatusId,
  productsAmount,
  readRecurringPayment,
  rekeyCustom,
  tebexRefundId,
  usedDiscount,
  type Json,
} from '../../tebex-payment.js';

interface Charge {
  providerPaymentId: string;
  amount: number;
  currency: string | null;
  description: string | null;
}

function chargeOf(payment: Json): Charge | null {
  const providerPaymentId = asText(payment.transaction_id);
  if (providerPaymentId === null) return null;
  const { amount, currency } = productsAmount(payment);
  const names = (Array.isArray(payment.products) ? payment.products : [])
    .map((p) => asText(asObject(p)?.name))
    .filter((n): n is string => n !== null);
  return { providerPaymentId, amount, currency, description: names.length > 0 ? names.join(', ').slice(0, 200) : null };
}

/** The Tebex package id of each product the payment paid for. A line without one is named by an empty string, which matches no package. */
function productIds(payment: Json): string[] {
  const lines = Array.isArray(payment.products) ? payment.products : [];
  return lines.map((line) => {
    const id = asObject(line)?.id;
    return typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : (asText(id) ?? '');
  });
}

/**
 * Rekey's checkout id on this payment, when it names the Application whose
 * secret verified the event and the payment can be held to the checkout's price.
 */
function checkoutFor(payment: Json, ctx: TranslateCtx, applicationId: string): string | null {
  const custom = rekeyCustom(payment);
  if (custom === null) return null;
  if (usedDiscount(payment)) {
    ctx.log.warn({ checkoutSessionId: custom.checkoutSessionId }, 'tebex payment used a coupon or gift card, filed as unapplied');
    return null;
  }
  if (custom.applicationId !== applicationId) {
    ctx.log.warn(
      { routeApplicationId: applicationId, customApplicationId: custom.applicationId },
      'tebex payment names another Application in its custom data, filed as unapplied',
    );
    return null;
  }
  if (!carriesCheckoutProof(payment, ctx.credentials?.privateKey ?? '', custom.checkoutSessionId)) {
    ctx.log.warn({ checkoutSessionId: custom.checkoutSessionId }, 'tebex payment names a Rekey checkout without its proof, filed as unapplied');
    return null;
  }
  return custom.checkoutSessionId;
}

/** A charge Rekey cannot attribute: recorded, linked to nothing, and opened as an unapplied payment. */
function unattributed(charge: Charge, base: { providerEventId: string; applicationId: string; raw: unknown }): DomainBillingEvent {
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

/**
 * @example
 * translateTebexEvent({ id: 'e1', type: 'payment.completed', subject: { … } }, ctx);
 */
export function translateTebexEvent(payload: unknown, ctx: TranslateCtx): DomainBillingEvent[] | null {
  const event = asObject(payload);
  const type = asText(event?.type);
  const subject = asObject(event?.subject);
  const applicationId = ctx.applicationId;
  if (applicationId === null) {
    ctx.log.error({ eventType: type }, 'tebex translate without a route-resolved application');
    return [];
  }
  if (event === null || subject === null) return type === 'validation.webhook' ? null : [];
  const base = { providerEventId: ctx.providerEventId ?? asText(event.id) ?? '', applicationId, raw: payload };

  switch (type) {
    case 'payment.completed': {
      if (asText(subject.recurring_payment_reference) !== null) return null;
      const status = paymentStatusId(subject);
      const charge = chargeOf(subject);
      if (charge === null || (status !== null && status !== TEBEX_PAYMENT_STATUS.complete)) {
        ctx.log.warn({ eventId: base.providerEventId, status }, 'tebex payment.completed without a transaction id or not complete, ignored');
        return [];
      }
      const checkoutSessionId = checkoutFor(subject, ctx, applicationId);
      if (checkoutSessionId === null) return [unattributed(charge, base)];
      return [
        {
          type: 'checkout.completed',
          ...base,
          checkoutSessionId,
          providerSubscriptionId: null,
          payment: {
            providerPaymentId: charge.providerPaymentId,
            amount: charge.amount,
            currency: charge.currency,
            description: charge.description,
            providerProductIds: productIds(subject),
          },
        },
      ];
    }
    case 'payment.declined': {
      const reference = asText(subject.recurring_payment_reference);
      const charge = chargeOf(subject);
      if (reference === null || charge === null) return null;
      return [
        {
          type: 'payment.failed',
          ...base,
          providerPaymentId: charge.providerPaymentId,
          providerSubscriptionId: reference,
          requireLocalSubscription: true,
          amount: charge.amount,
          currency: charge.currency,
          description: charge.description,
        },
      ];
    }
    case 'payment.refunded': {
      const charge = chargeOf(subject);
      if (charge === null) return [];
      return [
        {
          type: 'payment.refunded',
          ...base,
          providerPaymentId: charge.providerPaymentId,
          providerSubscriptionId: asText(subject.recurring_payment_reference),
          amount: charge.amount,
          currency: charge.currency,
          description: charge.description,
          providerRefundId: tebexRefundId(charge.providerPaymentId),
          refundStatus: paymentStatusId(subject) === TEBEX_PAYMENT_STATUS.refundPending ? 'pending' : 'succeeded',
          ...(paymentStatusId(subject) === TEBEX_PAYMENT_STATUS.chargeback && { chargeback: true as const }),
        },
      ];
    }
    // Tebex documents the four dispute events by name only. The subject is
    // read as the disputed payment; one Rekey cannot read records nothing.
    // A lost dispute takes the money back, under the same refund id as a
    // `payment.refunded` with status Chargeback, so the two count once.
    case 'payment.dispute.lost': {
      const charge = chargeOf(subject);
      if (charge === null) {
        ctx.log.warn({ eventId: base.providerEventId }, 'tebex payment.dispute.lost without a readable payment, ignored');
        return [];
      }
      return [
        {
          type: 'payment.refunded',
          ...base,
          providerPaymentId: charge.providerPaymentId,
          providerSubscriptionId: asText(subject.recurring_payment_reference),
          amount: charge.amount,
          currency: charge.currency,
          description: charge.description,
          providerRefundId: tebexRefundId(charge.providerPaymentId),
          refundStatus: 'succeeded',
          chargeback: true,
          disputeLost: true,
        },
      ];
    }
    case 'payment.dispute.opened':
    case 'payment.dispute.won':
    case 'payment.dispute.closed':
      return [];
    case 'recurring-payment.started': {
      const recurring = readRecurringPayment(subject);
      const initial = recurring?.initialPayment ?? null;
      const charge = initial === null ? null : chargeOf(initial);
      if (recurring === null || initial === null || charge === null) {
        ctx.log.warn({ eventId: base.providerEventId }, 'tebex recurring-payment.started without a reference or initial payment, ignored');
        return [];
      }
      const checkoutSessionId = checkoutFor(initial, ctx, applicationId);
      if (checkoutSessionId === null) return [unattributed(charge, base)];
      return [
        {
          type: 'checkout.completed',
          ...base,
          checkoutSessionId,
          providerSubscriptionId: recurring.reference,
          ...(recurring.nextPaymentAt !== null && { currentPeriodEnd: recurring.nextPaymentAt }),
          payment: {
            providerPaymentId: charge.providerPaymentId,
            amount: charge.amount,
            currency: charge.currency,
            description: charge.description,
            providerProductIds: productIds(initial),
          },
        },
      ];
    }
    case 'recurring-payment.renewed': {
      const recurring = readRecurringPayment(subject);
      const last = recurring?.lastPayment ?? null;
      const charge = last === null ? null : chargeOf(last);
      if (recurring === null || last === null || charge === null) {
        ctx.log.warn({ eventId: base.providerEventId }, 'tebex recurring-payment.renewed without a reference or last payment, ignored');
        return [];
      }
      if (usedDiscount(last)) {
        ctx.log.warn({ eventId: base.providerEventId }, 'tebex renewal used a coupon or gift card, filed as unapplied');
        return [unattributed(charge, base)];
      }
      const initialId = recurring.initialPayment === null ? null : asText(recurring.initialPayment.transaction_id);
      return [
        {
          type: 'payment.succeeded',
          ...base,
          providerPaymentId: charge.providerPaymentId,
          providerSubscriptionId: recurring.reference,
          amount: charge.amount,
          currency: charge.currency,
          description: charge.description,
          firstPeriod: initialId === charge.providerPaymentId,
          ...(recurring.nextPaymentAt !== null && { currentPeriodEnd: recurring.nextPaymentAt }),
        },
      ];
    }
    // CANCELED whatever Tebex's status says: Tebex does not document whether
    // its cancel ends a recurring payment at once, and only a CANCELED event
    // leaves a period-end cancellation Rekey scheduled running until its date.
    case 'recurring-payment.ended': {
      const recurring = readRecurringPayment(subject);
      if (recurring === null) return [];
      return [
        {
          type: 'subscription.canceled',
          ...base,
          providerSubscriptionId: recurring.reference,
          status: 'CANCELED',
          canceledAt: new Date(),
        },
      ];
    }
    // The cancellation takes effect at the end of the period, so only the
    // date is mirrored; the status stays what it is until `ended` arrives.
    case 'recurring-payment.cancellation.requested': {
      const recurring = readRecurringPayment(subject);
      if (recurring === null || recurring.nextPaymentAt === null) return [];
      return [
        {
          type: 'subscription.canceled',
          ...base,
          providerSubscriptionId: recurring.reference,
          cancelAt: recurring.nextPaymentAt,
        },
      ];
    }
    case 'recurring-payment.cancellation.aborted': {
      const recurring = readRecurringPayment(subject);
      if (recurring === null) return [];
      return [
        {
          type: 'subscription.activated',
          ...base,
          providerSubscriptionId: recurring.reference,
          cancelAt: null,
        },
      ];
    }
    default:
      return null;
  }
}
