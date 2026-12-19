/**
 * Readers for the payment and recurring-payment objects Tebex sends in webhook
 * subjects and returns from the Checkout API. Every field is checked before it
 * is used: these come from outside, and Tebex documents two different shapes
 * for a recurring payment.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { tebexAmountToMinor } from './tebex-money.js';

/** Payment status ids from Tebex's webhook documentation. */
export const TEBEX_PAYMENT_STATUS = { complete: 1, refund: 2, chargeback: 3, declined: 18, refundPending: 21 } as const;

/** The keys Rekey writes into a basket's and a package's `custom`. */
export const CUSTOM_KEYS = {
  checkout: 'rekey_checkout',
  application: 'rekey_application_id',
  endUser: 'rekey_end_user_id',
  plan: 'rekey_plan_id',
  proof: 'rekey_proof',
} as const;

/**
 * The proof a checkout's package carries: an HMAC of the checkout id keyed
 * with the store's private key. A buyer can open a Headless basket of their
 * own and copy Rekey's checkout id into its `custom` without any key, so the
 * id alone proves nothing. The proof is sent only in the package's `custom`
 * of a basket Rekey created. Tebex documents reading a Checkout API basket as
 * needing the private key; that the buyer cannot read it elsewhere, and that
 * the payment webhook echoes it, are checked by the sandbox suite
 * (test-providers/tebex-test-mode.test.ts), not by Tebex's documentation.
 *
 * @example
 * tebexCheckoutProof('private-key', 'tbxco_1'); // 64 hex characters
 */
export function tebexCheckoutProof(privateKey: string, checkoutSessionId: string): string {
  return createHmac('sha256', privateKey).update(`rekey-tebex-checkout:${checkoutSessionId}`).digest('hex');
}

/**
 * Whether the payment carries the proof for `checkoutSessionId`: at least one
 * place in it does, and every place that has one has the right one. Changing
 * the private key while a checkout is open leaves that checkout unprovable,
 * so its payment is filed as unapplied.
 */
export function carriesCheckoutProof(payment: Json, privateKey: string, checkoutSessionId: string): boolean {
  // Anyone can key an HMAC with nothing.
  if (privateKey === '') return false;
  const expected = Buffer.from(tebexCheckoutProof(privateKey, checkoutSessionId), 'utf8');
  const proofs = [payment.custom, ...products(payment).map((p) => p.custom)]
    .map((custom) => asObject(custom)?.[CUSTOM_KEYS.proof])
    .filter((proof) => proof !== undefined);
  return (
    proofs.length > 0 &&
    proofs.every((proof) => {
      const given = Buffer.from(typeof proof === 'string' ? proof : '', 'utf8');
      return given.length === expected.length && timingSafeEqual(given, expected);
    })
  );
}

export type Json = Record<string, unknown>;

export function asObject(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

export function asText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function paymentStatusId(payment: Json): number | null {
  const id = asObject(payment.status)?.id;
  return typeof id === 'number' ? id : null;
}

function products(payment: Json): Json[] {
  return Array.isArray(payment.products) ? payment.products.map(asObject).filter((p): p is Json => p !== null) : [];
}

/**
 * What the payment's products were sold for, in the smallest unit: the sum of
 * each product's `paid_price`. This is the figure that matches the price Rekey
 * sent, because Tebex adds tax on top in `price_paid` (its own example shows
 * an 11.00 product in a 13.20 payment). `amount` is `NaN` when a line is not
 * readable, the currencies disagree, or a line is for more than one unit, so
 * the appliers record nothing rather than a guess.
 *
 * @example
 * productsAmount({ products: [{ quantity: 1, paid_price: { amount: 11, currency: 'GBP' } }] }); // { amount: 1100, currency: 'GBP' }
 */
export function productsAmount(payment: Json): { amount: number; currency: string | null } {
  const lines = products(payment);
  const currencies = new Set<string>();
  let total = lines.length === 0 ? Number.NaN : 0;
  for (const line of lines) {
    const paid = asObject(line.paid_price);
    const currency = asText(paid?.currency)?.toUpperCase() ?? null;
    if (currency !== null) currencies.add(currency);
    const quantity = line.quantity ?? 1;
    total += quantity === 1 ? tebexAmountToMinor(currency, paid?.amount) : Number.NaN;
  }
  const currency = currencies.size === 1 ? [...currencies][0]! : null;
  return { amount: currency === null ? Number.NaN : total, currency };
}

/** Tebex has no refund id. A payment is refunded once and only in full, so the payment's id names its refund. */
export function tebexRefundId(transactionId: string): string {
  return `${transactionId}:refund`;
}

export interface RekeyCustom {
  checkoutSessionId: string;
  applicationId: string;
}

/** Null when `custom` carries neither Rekey key; a pair with either half missing when it carries one. */
function customOf(value: unknown): { checkoutSessionId: string | null; applicationId: string | null } | null {
  const custom = asObject(value);
  const checkoutSessionId = asText(custom?.[CUSTOM_KEYS.checkout]);
  const applicationId = asText(custom?.[CUSTOM_KEYS.application]);
  return checkoutSessionId === null && applicationId === null ? null : { checkoutSessionId, applicationId };
}

/**
 * The checkout Rekey stamped on this payment, read from the payment's own
 * `custom` or from its products' (Tebex returns basket and package custom data
 * in different places). Null when there is none, when one carries half of
 * it, or when two places name different checkouts: a payment Rekey cannot
 * attribute to one checkout is treated as one it did not start.
 *
 * Only meaningful after the webhook signature has verified; before that every
 * byte of it is the sender's.
 */
export function rekeyCustom(payment: Json): RekeyCustom | null {
  const found = [customOf(payment.custom), ...products(payment).map((p) => customOf(p.custom))].filter((c) => c !== null);
  const first = found[0];
  if (first === undefined || first.checkoutSessionId === null || first.applicationId === null) return null;
  const { checkoutSessionId, applicationId } = first;
  const agree = found.every((c) => c.checkoutSessionId === checkoutSessionId && c.applicationId === applicationId);
  return agree ? { checkoutSessionId, applicationId } : null;
}

/**
 * Tebex does not say whether `paid_price` is what was left after a coupon or
 * a gift card. A payment that used either is never granted on.
 */
export function usedDiscount(payment: Json): boolean {
  return [payment.coupons, payment.gift_cards].some((list) => Array.isArray(list) && list.length > 0);
}

export interface RecurringPayment {
  reference: string;
  nextPaymentAt: Date | null;
  initialPayment: Json | null;
  lastPayment: Json | null;
}

/** Tebex writes some dates with no zone ("2022-12-30T16:43:06"); those are read as UTC, never as server-local time. */
function dateOf(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const iso = value.trim().replace(' ', 'T');
  const parsed = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * A recurring payment in either documented shape. The webhook subject has
 * `next_payment_at`, `price` and the two embedded payments; the Checkout
 * API's `RecurringPayment` has `next_payment_date`, `amount` and `interval`
 * instead. Both carry `reference`.
 */
export function readRecurringPayment(value: unknown): RecurringPayment | null {
  const subject = asObject(value);
  const reference = asText(subject?.reference);
  if (subject === null || reference === null) return null;
  return {
    reference,
    nextPaymentAt: dateOf(subject.next_payment_at) ?? dateOf(subject.next_payment_date),
    initialPayment: asObject(subject.initial_payment),
    lastPayment: asObject(subject.last_payment),
  };
}
