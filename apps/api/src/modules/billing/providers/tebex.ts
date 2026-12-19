/**
 * Tebex as a `BillingProvider`, over plain `fetch` (no Tebex SDK).
 *
 * A plan is sold one of two ways, chosen by the plan's own metadata:
 *
 *   - Mapped package: `metadata.tebex.packageId` names a package that exists
 *     in the Tebex store. Sold through the Headless API, which needs no
 *     approval. Rekey checks the package's price and currency first. One-time
 *     plans only: the Headless API does not report a package's renewal
 *     period, so a subscription could not be checked against the plan.
 *   - Caller-priced package: no mapping. Rekey sends the plan's name, price
 *     and period through the Checkout API, which Tebex enables per store only
 *     after approval by a Tebex account manager.
 *
 * Either way the basket's and the package's `custom` carry a checkout id Rekey
 * minted, which is what the webhook matches on, and the package's carries the
 * proof that Rekey put it there (see `tebexCheckoutProof`). Nothing from
 * `custom` is trusted until the webhook signature has verified.
 */

import { randomUUID } from 'node:crypto';
import { RekeyError } from '../../../lib/error.js';
import { isOneTimePlan } from '../plan-kind.js';
import { discountUnsupported } from './discount.js';
import {
  CHECKOUT_API_BASE,
  HEADLESS_API_BASE,
  TebexRefusal,
  basicAuth,
  tebexError,
  tebexRequest,
} from './tebex-http.js';
import { tebexAmountToMinor, toTebexAmount } from './tebex-money.js';
import {
  CUSTOM_KEYS,
  TEBEX_PAYMENT_STATUS,
  asObject,
  asText,
  paymentStatusId,
  productsAmount,
  tebexCheckoutProof,
  tebexRefundId,
} from './tebex-payment.js';
import type {
  BillingProvider,
  CancelSubscriptionInput,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PricedPlan,
  ProviderPaymentSnapshot,
  ProviderPlanRef,
  ProviderSubscriptionSnapshot,
  RefundPaymentInput,
  RefundPaymentResult,
} from './types.js';

export interface TebexCredentials {
  projectId: string;
  privateKey: string;
  publicToken: string;
  webhookSecret: string;
}

/** The value a caller-priced plan registers as: there is no Tebex object to point at. */
export const CALLER_PRICED_REF = 'checkout-api';

const PROVIDERS_PANEL = 'Panel → your product → Settings → Billing setup → Providers → Tebex';

/** The Tebex package a plan is mapped to, from `metadata.tebex.packageId`, or null. */
export function mappedPackageId(plan: Pick<PricedPlan, 'metadata'>): string | null {
  const id = asObject(asObject(plan.metadata)?.tebex)?.packageId;
  if (typeof id === 'number' && Number.isSafeInteger(id)) return String(id);
  return asText(id);
}

function refusal(statusCode: number, code: string, message: string, fix: string): RekeyError {
  return new RekeyError({ statusCode, code, message, fix });
}

function checkoutUrlOf(basket: unknown): string {
  const data = asObject(basket);
  const links = asObject(asObject(data?.data)?.links ?? data?.links);
  const url = asText(links?.checkout);
  if (url !== null && url.startsWith('https://')) return url;
  throw refusal(
    502,
    'BILLING_PROVIDER_REFUSED',
    'Tebex created the basket but returned no checkout link for it.',
    'Retry the checkout. Nothing was charged.',
  );
}

export class RealTebexProvider implements BillingProvider {
  readonly name = 'tebex';

  constructor(private readonly creds: TebexCredentials) {}

  private get checkoutAuth(): string {
    return basicAuth(this.creds.projectId, this.creds.privateKey);
  }

  private get headlessAuth(): string {
    return basicAuth(this.creds.publicToken, this.creds.privateKey);
  }

  private get headlessStore(): string {
    return `${HEADLESS_API_BASE}/accounts/${encodeURIComponent(this.creds.publicToken)}`;
  }

  /**
   * Nothing is created at Tebex. A caller-priced plan is described in full on
   * every checkout, and a mapped subscription is refused.
   */
  async ensurePlanRegistered(plan: PricedPlan): Promise<ProviderPlanRef> {
    if (mappedPackageId(plan) !== null && !isOneTimePlan(plan)) throw mappedSubscriptionRefused(plan);
    return { providerPlanId: CALLER_PRICED_REF };
  }

  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    return this.checkout(input, 'subscription');
  }

  createOneTimeCheckout(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    return this.checkout(input, 'single');
  }

  private async checkout(input: CheckoutSessionInput, type: 'single' | 'subscription'): Promise<CheckoutSessionResult> {
    if (input.discount) throw discountUnsupported(this.name, type === 'single' ? 'one-time' : 'recurring');
    if (input.trial) {
      throw refusal(
        400,
        'BILLING_TRIAL_UNSUPPORTED',
        'Tebex cannot start a subscription in a free trial.',
        'Remove the trial from the plan, or sell it through a provider that runs trials.',
      );
    }
    if (!input.buyerIp) {
      throw refusal(
        400,
        'TEBEX_BUYER_ADDRESS_REQUIRED',
        "Tebex needs the buyer's IP address for a basket created by a server, and Rekey has no address it can vouch for as the buyer's.",
        'Nothing was charged. A checkout started with a secret key must declare the buyer\'s address: `rekey.with({ clientIp }).billing.createCheckout(...)` in @rekey.dev/node, or the X-Rekey-Client-Ip header. ' +
          'From a browser, the operator of this deployment sets API_PROXY_SECRET and API_PROXY_HOPS when the API runs behind a proxy, so it can read the buyer\'s address (see docs/rate-limits.md).',
      );
    }
    const store = await this.storeCurrency();
    if (store.currency !== input.plan.currency.toUpperCase()) {
      throw refusal(
        400,
        'TEBEX_CURRENCY_NOT_STORE_CURRENCY',
        `This checkout is priced in ${input.plan.currency.toUpperCase()}, and the Tebex store charges in ${store.currency}. A Tebex store has one currency.`,
        `Give plan "${input.plan.slug}" a ${store.currency} price, or limit Tebex to ${store.currency} in ${PROVIDERS_PANEL} so other currencies route elsewhere.`,
      );
    }
    const sessionId = `tbxco_${randomUUID()}`;
    const custom = {
      [CUSTOM_KEYS.checkout]: sessionId,
      [CUSTOM_KEYS.application]: input.application.id,
      [CUSTOM_KEYS.endUser]: input.endUser.id,
      [CUSTOM_KEYS.plan]: input.plan.id,
    };
    const packageCustom = { ...custom, [CUSTOM_KEYS.proof]: tebexCheckoutProof(this.creds.privateKey, sessionId) };
    const packageId = mappedPackageId(input.plan);
    const url =
      packageId === null
        ? await this.callerPricedBasket(input, type, custom, packageCustom, input.buyerIp)
        : await this.mappedPackageBasket(input, type, packageId, store.requiresUsername, custom, packageCustom, input.buyerIp);
    return { url, sessionId };
  }

  private async storeCurrency(): Promise<{ currency: string; requiresUsername: boolean }> {
    let body: unknown;
    try {
      body = await tebexRequest('GET', this.headlessStore);
    } catch (e) {
      throw tebexError('store lookup', e, `Check the public token in ${PROVIDERS_PANEL}.`);
    }
    const store = asObject(asObject(body)?.data);
    const currency = asText(store?.currency)?.toUpperCase();
    if (!currency) {
      throw refusal(502, 'BILLING_PROVIDER_REFUSED', 'Tebex did not say which currency the store charges in.', 'Retry the checkout. Nothing was charged.');
    }
    return { currency, requiresUsername: store?.supports_usernames === true };
  }

  private async callerPricedBasket(
    input: CheckoutSessionInput,
    type: 'single' | 'subscription',
    custom: Record<string, string>,
    packageCustom: Record<string, string>,
    buyerIp: string,
  ): Promise<string> {
    const pkg = {
      name: input.plan.name,
      price: toTebexAmount(input.plan.currency, input.plan.amount),
      type,
      ...(type === 'subscription' && { expiry_period: input.plan.interval === 'YEAR' ? 'year' : 'month', expiry_length: 1 }),
      custom: packageCustom,
    };
    try {
      return checkoutUrlOf(
        await tebexRequest('POST', `${CHECKOUT_API_BASE}/checkout`, {
          authorization: this.checkoutAuth,
          body: {
            basket: { ip: buyerIp, return_url: input.cancelUrl, complete_url: input.successUrl, custom },
            items: [{ package: pkg, qty: 1 }],
          },
        }),
      );
    } catch (e) {
      if (e instanceof TebexRefusal && (e.status === 401 || e.status === 403)) {
        throw refusal(
          502,
          'TEBEX_CHECKOUT_API_REFUSED',
          `Tebex refused to create a caller-priced basket (HTTP ${e.status}).`,
          'Caller-priced packages use the Tebex Checkout API, which Tebex enables for a store only after approval from a Tebex account manager. ' +
            `If the store is approved, check the project id and private key in ${PROVIDERS_PANEL}. ` +
            'For a one-time plan you can instead map it to an existing Tebex package with `metadata.tebex.packageId`.',
        );
      }
      throw tebexError('checkout', e, `Check the Tebex credentials in ${PROVIDERS_PANEL}, then retry.`);
    }
  }

  private async mappedPackageBasket(
    input: CheckoutSessionInput,
    type: 'single' | 'subscription',
    packageId: string,
    requiresUsername: boolean,
    custom: Record<string, string>,
    packageCustom: Record<string, string>,
    buyerIp: string,
  ): Promise<string> {
    if (type === 'subscription') throw mappedSubscriptionRefused(input.plan);
    if (requiresUsername) {
      throw refusal(
        400,
        'TEBEX_STORE_REQUIRES_USERNAME',
        "This Tebex store identifies buyers by a game or Overwolf username, which Tebex's Headless API needs to open a basket for a mapped package and which Rekey does not hold.",
        `Remove \`metadata.tebex.packageId\` from plan "${input.plan.slug}" so Rekey sells it through the Tebex Checkout API, which takes no username (this needs approval from a Tebex account manager), or sell through a Tebex store that does not identify buyers by username.`,
      );
    }
    await this.assertPackageMatches(input.plan, packageId);
    try {
      const basket = asObject(
        asObject(
          await tebexRequest('POST', `${this.headlessStore}/baskets`, {
            authorization: this.headlessAuth,
            body: {
              complete_url: input.successUrl,
              cancel_url: input.cancelUrl,
              complete_auto_redirect: true,
              custom,
              ip_address: buyerIp,
            },
          }),
        )?.data,
      );
      const ident = asText(basket?.ident);
      if (ident === null) throw new TebexRefusal(502, 'basket has no ident', null);
      return checkoutUrlOf(
        await tebexRequest('POST', `${HEADLESS_API_BASE}/baskets/${encodeURIComponent(ident)}/packages`, {
          body: { package_id: packageId, quantity: 1, custom: packageCustom },
        }),
      );
    } catch (e) {
      throw tebexError('checkout', e, `Check the public token and private key in ${PROVIDERS_PANEL}, then retry.`);
    }
  }

  private async assertPackageMatches(plan: PricedPlan, packageId: string): Promise<void> {
    let body: unknown;
    try {
      body = await tebexRequest('GET', `${this.headlessStore}/packages/${encodeURIComponent(packageId)}`);
    } catch (e) {
      throw tebexError('package lookup', e, `Check that package "${packageId}" exists in the Tebex store and that \`metadata.tebex.packageId\` on plan "${plan.slug}" names it.`);
    }
    const pkg = asObject(asObject(body)?.data);
    const currency = asText(pkg?.currency)?.toUpperCase() ?? null;
    const price = tebexAmountToMinor(currency, pkg?.base_price);
    const type = asText(pkg?.type);
    const planCurrency = plan.currency.toUpperCase();
    if (currency !== planCurrency || price !== plan.amount || (type !== null && type !== 'single')) {
      throw refusal(
        409,
        'TEBEX_PACKAGE_MISMATCH',
        `Tebex package "${packageId}" is ${type ?? 'an unknown type'} at ${String(pkg?.base_price)} ${currency ?? '(no currency)'}, and plan "${plan.slug}" is a one-time ${plan.amount} ${planCurrency} (smallest unit).`,
        `Make the package a single purchase at the plan's price in the Tebex panel, or change the plan's price to match it. Nothing was charged.`,
      );
    }
  }

  /**
   * Tebex documents one cancel, `DELETE /recurring-payments/{reference}`, and
   * not whether it stops at once or at the period end. It is called for both;
   * a period-end cancellation keeps its end date locally, as it does for
   * PayPal, whose cancel is immediate.
   */
  async cancelSubscription(input: CancelSubscriptionInput): Promise<void> {
    const reference = input.subscription.providerSubId;
    if (!reference) {
      throw refusal(
        409,
        'TEBEX_NO_RECURRING_PAYMENT',
        'This subscription has no Tebex recurring payment to cancel.',
        'Nothing is billing at Tebex for it. Cancel it in Rekey only.',
      );
    }
    try {
      await tebexRequest('DELETE', `${CHECKOUT_API_BASE}/recurring-payments/${encodeURIComponent(reference)}`, {
        authorization: this.checkoutAuth,
      });
    } catch (e) {
      if (e instanceof TebexRefusal && e.status === 404) return;
      throw tebexError('cancellation', e, `Check the project id and private key in ${PROVIDERS_PANEL}, or cancel recurring payment ${reference} in the Tebex panel.`);
    }
  }

  async getSubscription(reference: string): Promise<ProviderSubscriptionSnapshot | null> {
    const body = await this.read(`${CHECKOUT_API_BASE}/recurring-payments/${encodeURIComponent(reference)}`);
    if (body === null) return null;
    return {
      id: asText(body.reference) ?? reference,
      status: asText(asObject(body.status)?.description) ?? '',
      planId: null,
      customId: null,
    };
  }

  async getPayment(transactionId: string): Promise<ProviderPaymentSnapshot | null> {
    const body = await this.read(`${CHECKOUT_API_BASE}/payments/${encodeURIComponent(transactionId)}?type=txn_id`);
    if (body === null) return null;
    const { amount, currency } = productsAmount(body);
    if (currency === null || Number.isNaN(amount)) {
      throw refusal(502, 'BILLING_PROVIDER_REFUSED', `Tebex payment ${transactionId} has no amount Rekey can read.`, 'Check the payment in the Tebex panel.');
    }
    return {
      id: asText(body.transaction_id) ?? transactionId,
      status: asText(asObject(body.status)?.description) ?? '',
      orderId: null,
      amount,
      currency,
    };
  }

  private async read(url: string): Promise<Record<string, unknown> | null> {
    try {
      return asObject(await tebexRequest('GET', url, { authorization: this.checkoutAuth }));
    } catch (e) {
      if (e instanceof TebexRefusal && e.status === 404) return null;
      throw tebexError('lookup', e, `Check the project id and private key in ${PROVIDERS_PANEL}.`);
    }
  }

  /**
   * Full refunds only: Tebex's refund call takes no amount. An amount is
   * accepted only when it is the whole payment, read back from Tebex first.
   * Tebex takes no idempotency key either; a second refund of the same
   * payment is refused by Tebex itself (422, only a Complete payment can be
   * refunded), so a repeated click cannot pay twice.
   */
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    const transactionId = input.providerPaymentId;
    if (input.amount !== undefined) {
      const payment = await this.getPayment(transactionId);
      if (payment === null || payment.amount !== input.amount) {
        throw refusal(
          400,
          'TEBEX_PARTIAL_REFUND_UNSUPPORTED',
          payment === null
            ? `Tebex does not know payment ${transactionId}, so Rekey cannot confirm that ${input.amount} is the whole of it.`
            : `Tebex refunds a whole payment, and ${input.amount} is not the ${payment.amount} ${payment.currency} (smallest unit) this payment was for.`,
          'Refund the whole payment: leave the amount out. If Tebex does not know the payment, check it in the Tebex panel.',
        );
      }
    }
    let body: unknown;
    try {
      body = await tebexRequest('POST', `${CHECKOUT_API_BASE}/payments/${encodeURIComponent(transactionId)}/refund?type=txn_id`, {
        authorization: this.checkoutAuth,
      });
    } catch (e) {
      if (e instanceof TebexRefusal && e.status === 422) {
        throw refusal(409, 'TEBEX_PAYMENT_NOT_REFUNDABLE', `Tebex will not refund payment ${transactionId}: only a payment whose status is Complete can be refunded.`, 'Check the payment in the Tebex panel. It may already be refunded or disputed.');
      }
      throw tebexError('refund', e, `Check the project id and private key in ${PROVIDERS_PANEL}.`);
    }
    const payment = asObject(body) ?? {};
    const { amount, currency } = productsAmount(payment);
    return {
      refundId: tebexRefundId(transactionId),
      amount: Number.isNaN(amount) ? 0 : amount,
      currency: currency ?? input.currency ?? '',
      status: paymentStatusId(payment) === TEBEX_PAYMENT_STATUS.refund ? 'succeeded' : 'pending',
    };
  }
}

function mappedSubscriptionRefused(plan: Pick<PricedPlan, 'slug'>): RekeyError {
  return refusal(
    400,
    'TEBEX_MAPPED_SUBSCRIPTION_UNSUPPORTED',
    `Plan "${plan.slug}" is mapped to a Tebex package, and Tebex's Headless API does not report a package's renewal period, so Rekey cannot check that it matches the plan.`,
    'Remove `metadata.tebex.packageId` from the plan so Rekey sends its price and period through the Tebex Checkout API (this needs approval from a Tebex account manager), or sell the plan through another provider.',
  );
}
