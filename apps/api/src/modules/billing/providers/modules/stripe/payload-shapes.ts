/**
 * Readers for the Stripe payload fields whose shape depends on the API
 * version the delivering webhook endpoint is pinned to.
 *
 * Rekey's client speaks `STRIPE_API_VERSION`, but an event is rendered in its
 * ENDPOINT's version. Endpoints an older Rekey registered are pinned to
 * `2024-11-20.acacia` and keep delivering that shape until the operator
 * re-registers them, so every reader here takes the basil-or-later field
 * first and falls back to the acacia one.
 */

import type Stripe from 'stripe';
import type { ProviderRefund } from '../../module-types.js';
import { stripeWebhookAmount } from '../../stripe-money.js';

type Ref = string | { id?: unknown } | null | undefined;

/** Fields `2025-03-31.basil` removed that acacia endpoints still deliver. */
interface AcaciaSubscription {
  current_period_end?: number | null;
}
interface AcaciaInvoice {
  subscription?: Ref;
  subscription_details?: { metadata?: unknown } | null;
}
interface AcaciaCharge {
  invoice?: Ref;
}

/** Fields that are present from basil on, read defensively for acacia bodies. */
interface BasilInvoice {
  parent?: { subscription_details?: { subscription?: Ref; metadata?: unknown } | null } | null;
}

function refId(ref: Ref): string | null {
  if (typeof ref === 'string') return ref.length > 0 ? ref : null;
  const id = ref?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Our `applicationId` from a metadata object, or null. Payload values are
 * runtime-checked: the interface types are casts over JSON, and a non-string
 * from a crafted body must resolve to "no id", never flow onward as an AppRef.
 */
export function applicationIdIn(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const id = (metadata as { applicationId?: unknown }).applicationId;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
}

/**
 * The `applicationId` an event object is scoped to.
 *
 * Checkout Sessions, Subscriptions and one-time Charges carry it on their own
 * `metadata`. A subscription's invoice need not: Stripe snapshots the
 * subscription's metadata onto `parent.subscription_details.metadata` (basil)
 * or `subscription_details.metadata` (acacia), so those are read after the
 * object's own.
 */
export function scopedApplicationId(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as { metadata?: unknown } & AcaciaInvoice & BasilInvoice;
  return (
    applicationIdIn(o.metadata) ??
    applicationIdIn(o.parent?.subscription_details?.metadata) ??
    applicationIdIn(o.subscription_details?.metadata)
  );
}

/**
 * The subscription's current period end. Basil moved `current_period_end`
 * off the subscription onto each item; items share one period on the
 * subscriptions Rekey creates, so the first item's is the subscription's.
 */
export function periodEndOf(sub: Stripe.Subscription): Date | null {
  const onItem: unknown = sub.items?.data?.[0]?.current_period_end;
  const seconds = typeof onItem === 'number' ? onItem : (sub as AcaciaSubscription).current_period_end;
  return typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000) : null;
}

/**
 * The invoice's subscription id: `parent.subscription_details.subscription`
 * from basil on, `invoice.subscription` before it.
 */
export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const basil = invoice as BasilInvoice;
  const acacia = invoice as AcaciaInvoice;
  return refId(basil.parent?.subscription_details?.subscription) ?? refId(acacia.subscription);
}

interface InvoiceLine {
  /** Basil on: the price is a bare id under `pricing.price_details`. */
  pricing?: { price_details?: { price?: Ref } | null } | null;
  /** Acacia: the price object, and the legacy plan object carrying the same id. */
  price?: Ref;
  plan?: Ref;
}

/**
 * The one price an invoice bills, or null when its lines name none or more
 * than one. A proration invoice carries the old and the new price, and a
 * one-off invoice item carries none, so neither identifies a price.
 */
export function invoicePriceId(invoice: Stripe.Invoice): string | null {
  const lines = (invoice.lines as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(lines)) return null;
  const ids = new Set<string>();
  for (const line of lines as InvoiceLine[]) {
    const id = refId(line?.pricing?.price_details?.price) ?? refId(line?.price) ?? refId(line?.plan);
    if (id !== null) ids.add(id);
  }
  return ids.size === 1 ? [...ids][0]! : null;
}

/**
 * The one price a subscription bills, or nothing when it holds several.
 *
 * @example
 * subscriptionPriceId(subscription); // { providerPriceId: 'price_1' }
 */
export function subscriptionPriceId(sub: Stripe.Subscription): { providerPriceId?: string } {
  const items = sub.items?.data;
  if (!Array.isArray(items) || items.length !== 1) return {};
  const id = refId(items[0]?.price as Ref);
  return id === null ? {} : { providerPriceId: id };
}

/**
 * What discounts took off an invoice, and the Rekey coupon behind them when
 * the subscription was bought with one that comes off renewals. Stripe
 * snapshots the subscription's metadata onto each invoice, which names it.
 *
 * @example
 * invoiceDiscount(invoice); // { discountAmount: 500, discountCouponId: 'cpn_1' }
 */
export function invoiceDiscount(invoice: Stripe.Invoice): { discountAmount?: number; discountCouponId?: string } {
  const listed: unknown = invoice.total_discount_amounts;
  if (!Array.isArray(listed)) return {};
  const wire = listed.reduce((sum: number, entry: { amount?: unknown } | null) => sum + (typeof entry?.amount === 'number' ? entry.amount : 0), 0);
  const discountAmount = stripeWebhookAmount(invoice.currency, wire);
  if (!Number.isSafeInteger(discountAmount) || discountAmount <= 0) return {};
  const metadata =
    (invoice as BasilInvoice).parent?.subscription_details?.metadata ?? (invoice as AcaciaInvoice).subscription_details?.metadata;
  const couponId = (metadata as { rekeyCouponId?: unknown } | null | undefined)?.rekeyCouponId;
  return { discountAmount, ...(typeof couponId === 'string' && couponId !== '' && { discountCouponId: couponId }) };
}

interface TaxedInvoice {
  automatic_tax?: { enabled?: unknown } | null;
  total_taxes?: Array<{ amount?: unknown } | null> | null;
  /** Acacia. */
  tax?: unknown;
}

function taxPart(currency: string | null, wire: unknown, workedOut: boolean): { taxAmount?: number } {
  const taxAmount = stripeWebhookAmount(currency, typeof wire === 'number' ? wire : 0);
  if (!Number.isSafeInteger(taxAmount) || taxAmount < 0 || (taxAmount === 0 && !workedOut)) return {};
  return { taxAmount };
}

/**
 * The tax inside an invoice, zero included when Stripe Tax worked it out.
 *
 * @example
 * invoiceTax(invoice); // { taxAmount: 317 }
 */
export function invoiceTax(invoice: Stripe.Invoice): { taxAmount?: number } {
  const { automatic_tax: automatic, total_taxes: taxes, tax } = invoice as unknown as TaxedInvoice;
  const wire = Array.isArray(taxes) ? taxes.reduce((sum, entry) => sum + (typeof entry?.amount === 'number' ? entry.amount : 0), 0) : tax;
  return taxPart(invoice.currency, wire, automatic?.enabled === true);
}

/**
 * The tax inside a one-time checkout.
 *
 * @example
 * sessionTax(session); // { taxAmount: 317 }
 */
export function sessionTax(session: Stripe.Checkout.Session): { taxAmount?: number } {
  const { automatic_tax: automatic } = session as { automatic_tax?: { enabled?: unknown } | null };
  return taxPart(session.currency, session.total_details?.amount_tax, automatic?.enabled === true);
}

interface ProrationLine {
  parent?: {
    subscription_item_details?: { proration?: unknown } | null;
    invoice_item_details?: { proration?: unknown } | null;
  } | null;
  /** Acacia. */
  proration?: unknown;
}

/** Whether every line of an invoice is a proration. False for an invoice that lists no lines. */
export function billsOnlyProrations(invoice: Stripe.Invoice): boolean {
  const lines = (invoice.lines as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(lines) || lines.length === 0) return false;
  return (lines as ProrationLine[]).every(
    (line) =>
      line?.parent?.subscription_item_details?.proration === true ||
      line?.parent?.invoice_item_details?.proration === true ||
      line?.proration === true,
  );
}

/**
 * The latest period end an invoice's lines bill for, or null when they name
 * none. Taken as the max because a one-off item can sit on a renewal invoice
 * with a period of its own that ends earlier. A line that gives money back is
 * for time the subscription no longer has: a move from yearly to monthly
 * credits the rest of the year, which must not become the paid-up date.
 */
export function invoicePeriodEnd(invoice: Stripe.Invoice): Date | null {
  const lines = (invoice.lines as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(lines)) return null;
  const all = lines as Array<{ amount?: unknown; period?: { end?: unknown } | null } | null>;
  const charged = all.filter((line) => !(typeof line?.amount === 'number' && line.amount < 0));
  const ends = (charged.length > 0 ? charged : all)
    .map((line) => line?.period?.end)
    .filter((end): end is number => typeof end === 'number');
  return ends.length > 0 ? new Date(Math.max(...ends) * 1000) : null;
}

/**
 * Which id a refunded charge's Payment row was recorded under, as far as the
 * charge alone can say.
 *
 * - acacia: the charge names its `invoice` (null for a one-time payment), so
 *   the answer is the invoice, else the payment intent, else the charge.
 * - basil on: the `invoice` field is gone. A charge with a payment intent may
 *   belong to an invoice only Stripe's Invoice Payments can name, so it is
 *   returned for lookup; without one there is nothing to look up by.
 */
export function chargePaymentRef(charge: Stripe.Charge): { recorded: string } | { lookupByIntent: string } {
  const intent = refId(charge.payment_intent);
  if ('invoice' in charge) {
    const invoice = refId((charge as AcaciaCharge).invoice);
    return { recorded: invoice ?? intent ?? charge.id };
  }
  if (intent) return { lookupByIntent: intent };
  return { recorded: charge.id };
}

const STRIPE_REFUND_STATUS: Record<string, ProviderRefund['status']> = {
  succeeded: 'succeeded',
  pending: 'pending',
  requires_action: 'pending',
  failed: 'failed',
  canceled: 'failed',
};

/**
 * The refunds a `charge.refunded` payload lists, each under its own id. One
 * event can carry several. A charge from an API version that no longer
 * includes the list yields nothing here, and the applier records what the
 * charge's running total grew by instead.
 *
 * @example
 * listedRefunds(charge); // { refunds: [{ providerRefundId: 're_1', amount: 400, status: 'succeeded' }] }
 */
export function listedRefunds(charge: Stripe.Charge): { refunds?: ProviderRefund[] } {
  const listed = charge.refunds?.data;
  if (!Array.isArray(listed) || listed.length === 0) return {};
  return {
    refunds: listed
      .filter((refund) => typeof refund.id === 'string' && refund.id !== '')
      .map((refund) => {
        const status = STRIPE_REFUND_STATUS[refund.status ?? 'succeeded'];
        return {
          providerRefundId: refund.id,
          amount: stripeWebhookAmount(refund.currency ?? charge.currency, refund.amount),
          ...(status !== undefined && { status }),
        };
      }),
  };
}
