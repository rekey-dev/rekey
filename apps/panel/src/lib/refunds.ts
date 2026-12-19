/**
 * Refunding a recorded payment: what is left to refund, what a typed amount
 * is sent as, and why the page refuses a refund before the operator tries.
 */

import { refundBlockedMessage } from '@rekey.dev/shared-types';
import type { FullRefundEnds, PaymentRow } from './api';
import { formatMoney } from './format';
import { readTypedPrice } from './money-input';

/** What of a payment has not been refunded, in its smallest unit. Never negative. */
export function refundable(payment: { amount: number; refundedAmount: number }): number {
  return Math.max(0, payment.amount - payment.refundedAmount);
}

/**
 * Why a payment cannot be refunded from here, known before the operator
 * tries, or null when it can. The API judges the payment; this puts its
 * reason in words.
 *
 * @example
 * refundRefusal({ status: 'FAILED', refundBlockedReason: 'payment_not_succeeded', amount: 1900, refundedAmount: 0, currency: 'USD', provider: 'stripe' }, true);
 * // 'This payment failed, so no money was taken and there is nothing to refund.'
 */
export function refundRefusal(
  payment: Pick<PaymentRow, 'status' | 'refundBlockedReason' | 'amount' | 'refundedAmount' | 'currency' | 'provider'>,
  canWrite: boolean,
): string | null {
  const reason = payment.refundBlockedReason;
  // The external provider only reports what the owner's own billing system did:
  // there is no provider dashboard, and the refund arrives as `payment.refunded`.
  if (reason === 'provider_cannot_refund' && payment.provider === 'external') {
    return 'This payment was taken by your own billing system, so Rekey cannot refund it. Refund it there: Rekey records the refund when your system reports it.';
  }
  if (reason === 'payment_not_succeeded' && payment.status === 'FAILED') {
    return 'This payment failed, so no money was taken and there is nothing to refund.';
  }
  if (reason === 'payment_not_succeeded' && payment.status === 'PENDING') {
    return 'This payment has not settled yet. It can be refunded once the provider confirms it.';
  }
  if (reason === 'already_refunded' && payment.refundedAmount >= payment.amount) {
    return `This payment has been refunded in full: ${formatMoney(payment.refundedAmount, payment.currency)} of ${formatMoney(payment.amount, payment.currency)}. Nothing remains.`;
  }
  if (reason !== null) return refundBlockedMessage(reason);
  if (!canWrite) return 'Your access to this product does not include billing changes, so you can read refunds and not issue one.';
  return null;
}

export type RefundAmountRead =
  /** `amount` undefined means "everything that remains": the API works out the remainder itself. */
  | { ok: true; amount: number | undefined }
  | { ok: false; code: 'refundAmount' | 'refundExceeds'; message: string };

/**
 * A typed refund amount, in the payment's currency, as the smallest unit the
 * API takes. An empty field refunds everything that remains. More than what
 * remains is refused here, with the figure, before the provider is asked.
 *
 * @example
 * readRefundAmount('5', 'USD', 1900);    // { ok: true, amount: 500 }
 * readRefundAmount('', 'USD', 1900);     // { ok: true, amount: undefined }
 * readRefundAmount('500', 'JPY', 300);   // { ok: false, code: 'refundExceeds', ... }
 * readRefundAmount('5.5', 'JPY', 1500);  // { ok: false, code: 'refundAmount', ... }
 */
export function readRefundAmount(raw: string, currency: string, remaining: number): RefundAmountRead {
  if (raw.trim() === '') return { ok: true, amount: undefined };
  const typed = readTypedPrice(raw, currency);
  if (!typed.ok) return { ok: false, code: 'refundAmount', message: typed.message };
  if (typed.minor > remaining) {
    return {
      ok: false,
      code: 'refundExceeds',
      message: `That is more than the ${formatMoney(remaining, currency)} that has not been refunded.`,
    };
  }
  return { ok: true, amount: typed.minor };
}

export const VERIFICATION_COPY: Record<PaymentRow['verification'], { label: string; tone: 'success' | 'warning'; meaning: string }> = {
  verified: {
    label: 'verified',
    tone: 'success',
    meaning: 'This charge matched what was being sold, so it counts as revenue.',
  },
  unverified: {
    label: 'unverified',
    tone: 'warning',
    meaning:
      'The provider took this charge and Rekey could not match it to what a subscription pays, so nothing was granted for it and it is not counted as revenue. Apply it to a subscription from Unapplied payments to verify it, or refund it.',
  },
};

/** Said beside every account of what a refund ends. */
export const PARTIAL_REFUND_ENDS_NOTHING =
  'A partial refund ends nothing on its own; refunds that add up to the whole payment count as a full refund.';

/** Razorpay answers a refund `pending` and settles it by webhook, which the operator subscribes to by hand. */
const RAZORPAY_REFUND_SETTLES =
  'Razorpay settles a refund later, on its refund.processed webhook: if your Razorpay webhook is not subscribed to refund.processed and refund.failed, the refund stays pending here and ends nothing.';

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function listed(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * What a full refund of this payment ends, in the owner's words, from the
 * API's own answer. The API works it out with the code that ends it, so the
 * sentence holds for every provider, a product's own billing system included.
 *
 * @example
 * fullRefundSentence({ ends: true, reason: 'full_refund', planName: 'Pro pack', subscriptionEnds: true, licences: 1, credits: 500 }, 'ada@example.com');
 * // 'A full refund ends what this payment bought, once the refund settles: ada@example.com loses Pro pack, 1 licence is revoked and 500 credits are taken back, even if spent, so the balance can go below zero.'
 */
export function fullRefundSentence(ends: FullRefundEnds, customer: string | null, provider: string | null = null): string {
  const who = customer ?? 'The customer';
  const plan = ends.planName ?? 'the plan';
  if (ends.ends) {
    const parts = [
      ...(ends.subscriptionEnds ? [`${who} loses ${plan}`] : []),
      ...(ends.licences > 0 ? [`${plural(ends.licences, 'licence is', 'licences are')} revoked`] : []),
      ...(ends.credits > 0 ? [`${plural(ends.credits, 'credit is', 'credits are')} taken back, even if spent, so the balance can go below zero`] : []),
    ];
    const sentence = `A full refund ends what this payment bought, once the refund settles: ${listed(parts)}.`;
    return provider === 'razorpay' ? `${sentence} ${RAZORPAY_REFUND_SETTLES}` : sentence;
  }
  switch (ends.reason) {
    case 'recurring_plan':
      return `A full refund ends nothing: ${plan} renews, and it keeps running. Cancel it from the customer's page if it should end too.`;
    case 'other_payment':
      return `A full refund ends nothing: another payment or a grant still pays for ${plan}.`;
    case 'already_ended':
      return 'A full refund ends nothing: this payment has been refunded in full already, or what it bought has ended.';
    case 'no_subscription':
      return "A full refund ends nothing: this payment is not linked to anything the customer holds, so Rekey cannot tell what it bought. Take anything back by hand from the customer's page.";
    case 'plan_changed':
      return `A full refund ends nothing: the customer has moved to ${plan} since this payment, so Rekey cannot tell what it bought. Cancel the plan, revoke a licence or adjust credits by hand if they should go.`;
    case 'credits_not_traced':
      return `A full refund ends nothing: Rekey cannot tell which credits this payment granted. Cancel ${plan} and adjust the credits by hand if they should go.`;
    default:
      return 'A full refund ends nothing.';
  }
}
