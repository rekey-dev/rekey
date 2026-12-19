/**
 * Dodo Payments as a `BillingProvider`, over plain `fetch` (no Dodo SDK).
 *
 * Dodo is the merchant of record: it computes, collects and remits the tax,
 * so Rekey never adds tax to a price. Every Rekey price is registered once as
 * a Dodo product whose price is tax-inclusive, which makes what the buyer
 * pays exactly the Rekey price, the figure the webhook holds each charge to.
 *
 * The checkout's metadata carries a checkout id Rekey minted and the
 * Application's id. Dodo copies that metadata onto the payment and the
 * subscription, and it is what the signed webhook matches on. Nothing from
 * it is trusted until the webhook signature has verified.
 */

import { randomUUID } from 'node:crypto';
import { RekeyError } from '../../../lib/error.js';
import { isOneTimePlan } from '../plan-kind.js';
import { providerRegistration } from '../priced-plan.js';
import { discountUnsupported } from './discount.js';
import { DodoRefusal, dodoError, dodoRequest } from './dodo-http.js';
import type {
  BillingProvider,
  CancelSubscriptionInput,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PricedPlan,
  ProviderPlanRef,
  RefundPaymentInput,
  RefundPaymentResult,
} from './types.js';

export interface DodoCredentials {
  apiKey: string;
  webhookSecret: string;
  /** The secret Dodo still signs with for 24 hours after a rotation. Optional. */
  previousWebhookSecret?: string;
  /** ISO time the server stamps when `previousWebhookSecret` is saved; never client input. */
  previousWebhookSecretExpiresAt?: string;
}

/** The keys Rekey writes into a checkout's metadata. */
export const DODO_METADATA_KEYS = {
  checkout: 'rekey_checkout',
  application: 'rekey_application_id',
  endUser: 'rekey_end_user_id',
  plan: 'rekey_plan_id',
} as const;

/** Dodo's tax categories (https://docs.dodopayments.com/api-reference/products/create-products). */
const TAX_CATEGORIES = ['digital_products', 'saas', 'e_book', 'edtech', 'live_tutoring'] as const;
type TaxCategory = (typeof TAX_CATEGORIES)[number];

/**
 * Dodo requires a total subscription length. Twenty years is Dodo's maximum:
 * a subscription is open-ended in Rekey and is ended by a cancellation.
 */
const SUBSCRIPTION_YEARS = 20;

/** Dodo subscription states that never bill again. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'expired', 'failed']);

const PROVIDERS_PANEL = 'Panel → your product → Settings → Billing setup → Providers → Dodo Payments';

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * The tax category a plan is registered under: `metadata.dodo.taxCategory`
 * when the operator set one, else `saas` for a subscription and
 * `digital_products` for a one-time purchase.
 */
export function dodoTaxCategory(plan: Pick<PricedPlan, 'metadata' | 'slug' | 'kind' | 'licenseKind'>): TaxCategory {
  const chosen = asObject(asObject(plan.metadata)?.dodo)?.taxCategory;
  if (chosen === undefined) return isOneTimePlan(plan) ? 'digital_products' : 'saas';
  if (typeof chosen === 'string' && (TAX_CATEGORIES as readonly string[]).includes(chosen)) return chosen as TaxCategory;
  throw new RekeyError({
    statusCode: 400,
    code: 'DODO_TAX_CATEGORY_INVALID',
    message: `Plan "${plan.slug}" names Dodo tax category ${JSON.stringify(chosen)}, which Dodo Payments does not have.`,
    fix: `Set \`metadata.dodo.taxCategory\` to one of ${TAX_CATEGORIES.join(', ')}, or remove it.`,
  });
}

export class RealDodoProvider implements BillingProvider {
  readonly name = 'dodo';

  constructor(
    private readonly creds: DodoCredentials,
    private readonly mode: 'test' | 'live',
  ) {}

  private get auth(): { mode: 'test' | 'live'; apiKey: string } {
    return { mode: this.mode, apiKey: this.creds.apiKey };
  }

  /** One Dodo product per Rekey price, at that price, tax-inclusive. */
  async ensurePlanRegistered(plan: PricedPlan): Promise<ProviderPlanRef> {
    const registered = providerRegistration(plan, this.name).planId;
    if (registered !== undefined) return { providerPlanId: registered };
    const currency = plan.currency.toUpperCase();
    const price = isOneTimePlan(plan)
      ? { type: 'one_time_price', currency, price: plan.amount, purchasing_power_parity: false, tax_inclusive: true }
      : {
          type: 'recurring_price',
          currency,
          price: plan.amount,
          purchasing_power_parity: false,
          tax_inclusive: true,
          payment_frequency_count: 1,
          payment_frequency_interval: plan.interval === 'YEAR' ? 'Year' : 'Month',
          subscription_period_count: SUBSCRIPTION_YEARS,
          subscription_period_interval: 'Year',
        };
    let body: unknown;
    try {
      body = await dodoRequest(this.auth, 'POST', '/products', {
        body: {
          name: plan.name,
          price,
          tax_category: dodoTaxCategory(plan),
          metadata: { [DODO_METADATA_KEYS.plan]: plan.id, ...(plan.planPriceId !== null && { rekey_plan_price_id: plan.planPriceId }) },
        },
        ...(plan.planPriceId !== null && { idempotencyKey: `rekey-product-${plan.planPriceId}` }),
      });
    } catch (e) {
      throw dodoError('product registration', e, `Check the API key in ${PROVIDERS_PANEL}, and that it is a ${this.mode}-mode key with write access to products.`);
    }
    const productId = asText(asObject(body)?.product_id);
    if (productId === null) {
      throw new RekeyError({
        statusCode: 502,
        code: 'BILLING_PROVIDER_REFUSED',
        message: 'Dodo Payments created the product but returned no product id for it.',
        fix: 'Retry. If it repeats, check the product list in the Dodo dashboard.',
      });
    }
    return { providerPlanId: productId };
  }

  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    return this.checkout(input, 'recurring');
  }

  createOneTimeCheckout(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    return this.checkout(input, 'one-time');
  }

  private async checkout(input: CheckoutSessionInput, flow: 'recurring' | 'one-time'): Promise<CheckoutSessionResult> {
    if (input.discount) throw discountUnsupported(this.name, flow);
    if (input.trial) {
      throw new RekeyError({
        statusCode: 400,
        code: 'BILLING_TRIAL_UNSUPPORTED',
        message: 'Rekey does not start Dodo Payments subscriptions in a free trial yet.',
        fix: 'Remove the trial from the plan, or sell it through a provider that runs trials.',
      });
    }
    const productId = (await this.ensurePlanRegistered(input.plan)).providerPlanId;
    const sessionId = `dodoco_${randomUUID()}`;
    let body: unknown;
    try {
      body = await dodoRequest(this.auth, 'POST', '/checkouts', {
        body: {
          product_cart: [{ product_id: productId, quantity: 1 }],
          customer: { email: input.endUser.email },
          return_url: input.successUrl,
          cancel_url: input.cancelUrl,
          // Both change what the buyer is charged, and a charge that is not the
          // exact Rekey price grants nothing.
          feature_flags: { allow_discount_code: false, allow_currency_selection: false },
          metadata: {
            [DODO_METADATA_KEYS.checkout]: sessionId,
            [DODO_METADATA_KEYS.application]: input.application.id,
            [DODO_METADATA_KEYS.endUser]: input.endUser.id,
            [DODO_METADATA_KEYS.plan]: input.plan.id,
          },
        },
        idempotencyKey: sessionId,
      });
    } catch (e) {
      throw dodoError('checkout', e, `Check the API key in ${PROVIDERS_PANEL}, then retry. Nothing was charged.`);
    }
    const url = asText(asObject(body)?.checkout_url);
    if (url === null || !url.startsWith('https://')) {
      throw new RekeyError({
        statusCode: 502,
        code: 'BILLING_PROVIDER_REFUSED',
        message: 'Dodo Payments created the checkout session but returned no checkout link for it.',
        fix: 'Retry the checkout. Nothing was charged.',
      });
    }
    return { url, sessionId };
  }

  /** At period end: `cancel_at_next_billing_date`. Now: status `cancelled`. Already ended at Dodo is success. */
  async cancelSubscription(input: CancelSubscriptionInput): Promise<void> {
    const subscriptionId = input.subscription.providerSubId;
    if (!subscriptionId) {
      throw new RekeyError({
        statusCode: 409,
        code: 'DODO_NO_SUBSCRIPTION',
        message: 'This subscription has no Dodo Payments subscription to cancel.',
        fix: 'Nothing is billing at Dodo Payments for it. Cancel it in Rekey only.',
      });
    }
    const body = input.atPeriodEnd === false ? { status: 'cancelled' } : { cancel_at_next_billing_date: true };
    try {
      await dodoRequest(this.auth, 'PATCH', `/subscriptions/${encodeURIComponent(subscriptionId)}`, { body });
    } catch (e) {
      if (e instanceof DodoRefusal && e.status === 404) return;
      // Dodo does not say which states this covers. Done only when Dodo
      // reports it ended: a paused subscription can still resume and bill.
      if (e instanceof DodoRefusal && e.errorCode === 'SUBSCRIPTION_INACTIVE' && (await this.hasEnded(subscriptionId))) return;
      throw dodoError('cancellation', e, `Check the API key in ${PROVIDERS_PANEL}, or cancel subscription ${subscriptionId} in the Dodo dashboard.`);
    }
  }

  private async hasEnded(subscriptionId: string): Promise<boolean> {
    try {
      const status = asText(asObject(await dodoRequest(this.auth, 'GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`))?.status);
      return status !== null && ENDED_STATUSES.has(status);
    } catch {
      return false;
    }
  }

  /**
   * A full refund sends no items. A partial one names the payment's one
   * product with the amount in the currency the buyer paid in: without
   * `currency`, Dodo reads the amount in the settlement currency.
   */
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    const paymentId = input.providerPaymentId;
    let items: Array<{ item_id: string; amount: number }> | undefined;
    if (input.amount !== undefined) {
      const productId = await this.singleProductOf(paymentId);
      items = [{ item_id: productId, amount: input.amount }];
    }
    let body: unknown;
    try {
      body = await dodoRequest(this.auth, 'POST', '/refunds', {
        body: {
          payment_id: paymentId,
          ...(input.reason !== undefined && { reason: input.reason.slice(0, 500) }),
          ...(items !== undefined && { items, currency: input.currency?.toUpperCase() }),
        },
        idempotencyKey: input.idempotencyKey,
      });
    } catch (e) {
      throw dodoError('refund', e, `Check the payment in the Dodo dashboard, and the API key in ${PROVIDERS_PANEL}.`);
    }
    const refund = asObject(body) ?? {};
    const refundId = asText(refund.refund_id);
    const status = asText(refund.status);
    if (refundId === null || status === 'failed') {
      throw new RekeyError({
        statusCode: 502,
        code: 'BILLING_PROVIDER_REFUSED',
        message: `Dodo Payments did not refund payment ${paymentId}${status === 'failed' ? ': the refund failed' : ''}.`,
        fix: 'Check the payment in the Dodo dashboard. Nothing was recorded as refunded.',
      });
    }
    const amount = typeof refund.amount === 'number' ? refund.amount : input.amount ?? 0;
    return {
      refundId,
      amount,
      currency: asText(refund.currency)?.toUpperCase() ?? input.currency?.toUpperCase() ?? '',
      status: status === 'succeeded' ? 'succeeded' : 'pending',
    };
  }

  private async singleProductOf(paymentId: string): Promise<string> {
    let body: unknown;
    try {
      body = await dodoRequest(this.auth, 'GET', `/payments/${encodeURIComponent(paymentId)}`);
    } catch (e) {
      throw dodoError('payment lookup', e, `Check payment ${paymentId} in the Dodo dashboard.`);
    }
    const cart = asObject(body)?.product_cart;
    const productIds = Array.isArray(cart) ? cart.map((line) => asText(asObject(line)?.product_id)) : [];
    const productId = productIds.length === 1 ? productIds[0] : null;
    if (!productId) {
      throw new RekeyError({
        statusCode: 409,
        code: 'DODO_PARTIAL_REFUND_UNSUPPORTED',
        message: `Payment ${paymentId} does not name exactly one product, so Rekey cannot say which item a partial refund is for.`,
        fix: 'Refund the whole payment (leave the amount out), or make the partial refund in the Dodo dashboard.',
      });
    }
    return productId;
  }
}
