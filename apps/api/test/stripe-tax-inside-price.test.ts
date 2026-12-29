/**
 * Stripe Tax inside the listed price: what Stripe is asked for, that a taxed
 * payment is still taken as the plan's price, and what the seller reads.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import type { EndUser } from '@prisma/client';
import type { CheckoutSessionInput } from '../src/modules/billing/providers/types.js';
import { RealStripeProvider } from '../src/modules/billing/providers/stripe-real.js';
import { changeStripePlan } from '../src/modules/billing/providers/stripe-plan-change.js';
import { pricedPlanFixture, type FixturePlan } from './priced-plan-fixture.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { configureSandboxPaypal, configureSandboxStripe } from './fakes/billing-credentials.js';
import { fakeProviderFor, fakeStripe, type FakeStripeProvider } from './fakes/billing-providers.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { revisePlan, seedPlan } from './seed-plan.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const signer = new Stripe('sk_for_signing_only', { apiVersion: STRIPE_API_VERSION });
const fake = fakeProviderFor('stripe') as unknown as FakeStripeProvider;
const MONTH = 30 * 86_400;

describe('Stripe Tax inside the price', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let appSlug: string;
  let operator: string;
  let liveKey: string;
  let userAccess: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    fakeStripe.lastCheckout = null;
    appSlug = `taxed-${randomUUID().slice(0, 8)}`;
    operator = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${appSlug}@example.com`, password: PASSWORD, workspaceName: `WS ${appSlug}` },
      })
    ).json().data.accessToken;
    applicationId = (await asOperator('POST', '/', { name: appSlug, slug: appSlug, enableBilling: true })).json().data.id;
    liveKey = (await asOperator('POST', `/${applicationId}/api-keys`, { name: 'k', mode: 'live' })).json().data.rawKey;
    userAccess = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email: `eu-${appSlug}@example.com`, password: PASSWORD },
      })
    ).json().data.accessToken;
  });

  const asOperator = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: Record<string, unknown>) =>
    app.inject({
      method,
      url: `/api/v1/tenant/applications${path}`,
      headers: { authorization: `Bearer ${operator}` },
      ...(payload && { payload }),
    });
  async function plan(slug: string, amount: number, extra: Record<string, unknown> = {}) {
    const row = await seedPlan(
      { applicationId, slug, name: slug, kind: 'SUBSCRIPTION', interval: 'MONTH', registrationStatus: 'REGISTERED', ...extra } as never,
      { currency: 'USD', amount },
    );
    await revisePlan({ id: row.id }, { metadata: { stripe: { priceId: `price_${slug}` } } });
  }
  const buy = (path: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/billing${path}`,
      headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
      payload,
    });
  const checkout = (planSlug: string, extra = {}) =>
    buy('/checkout', { planSlug, successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no', ...extra });
  const taxOn = () => asOperator('PATCH', `/${applicationId}/billing-config`, { stripeTax: 'inclusive' });
  const sessionId = async () => (await prisma.checkoutSession.findFirstOrThrow({ where: { applicationId } })).providerSessionId;

  function stripeEvent(type: string, object: Record<string, unknown>) {
    const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: 'event', type, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } });
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/stripe/${appSlug}`,
      headers: { 'content-type': 'application/json', 'stripe-signature': signer.webhooks.generateTestHeaderString({ payload, secret: 'whsec_ci_only' }) },
      payload,
    });
  }

  it('is off until the seller turns it on, and is only asked of Stripe', async () => {
    await configureSandboxStripe(applicationId);
    await configureSandboxPaypal(applicationId);
    await plan('pro', 2000);
    await plan('team', 6000);
    await plan('max', 9000);
    await checkout('pro', { provider: 'stripe' });
    expect(fake.lastCheckout?.tax).toBeUndefined();
    expect((await taxOn()).json().data.billingConfig.stripeTax).toBe('inclusive');
    await checkout('team', { provider: 'stripe' });
    expect(fake.lastCheckout?.tax).toBe('inclusive');
    const paypal = fakeProviderFor('paypal') as unknown as { lastCheckout: CheckoutSessionInput | null };
    Object.assign(paypal, { lastCheckout: null });
    await checkout('max', { provider: 'paypal' });
    expect(paypal.lastCheckout?.tax).toBeUndefined();
  });

  it('refuses a value it does not know', async () => {
    expect((await asOperator('PATCH', `/${applicationId}/billing-config`, { stripeTax: 'exclusive' })).statusCode).toBe(400);
  });

  it('takes a taxed one-time payment as the listed price, and shows the seller the tax in it', async () => {
    await configureSandboxStripe(applicationId);
    await taxOn();
    await plan('pack', 5000, { kind: 'CREDIT', creditsAmount: 10 });
    await checkout('pack');
    await stripeEvent('checkout.session.completed', {
      id: await sessionId(),
      object: 'checkout.session',
      mode: 'payment',
      payment_status: 'paid',
      payment_intent: 'pi_1',
      amount_total: 5000,
      currency: 'usd',
      automatic_tax: { enabled: true, status: 'complete' },
      total_details: { amount_tax: 833, amount_discount: 0, amount_shipping: 0 },
      metadata: { applicationId },
    });
    expect(await prisma.payment.findFirstOrThrow({ where: { applicationId } })).toMatchObject({ verification: 'VERIFIED', amount: 5000, unitAmount: 5000 });
    const [listed] = (await asOperator('GET', `/${applicationId}/payments`)).json().data.items;
    expect(listed).toMatchObject({ amount: 5000, taxAmount: 833 });
    expect((await asOperator('GET', `/${applicationId}/payments/${listed.id}`)).json().data).toMatchObject({ taxAmount: 833 });
    const [header, row] = (await asOperator('GET', `/${applicationId}/payments/export.csv`)).body.trim().split('\r\n');
    expect(header).toMatch(/,taxAmount$/);
    expect(row).toMatch(/,833$/);
  });

  it.each([
    ['the current shape', { automatic_tax: { enabled: true }, total_taxes: [{ amount: 200, tax_behavior: 'inclusive' }, { amount: 133, tax_behavior: 'inclusive' }] }, 333],
    ['the shape of an older endpoint', { automatic_tax: { enabled: true }, tax: 333 }, 333],
    ['no tax due where the buyer is', { automatic_tax: { enabled: true }, total_taxes: [] }, 0],
    ['tax not worked out', { automatic_tax: { enabled: false }, total_taxes: [] }, null],
  ])('takes a taxed renewal as the listed price: %s', async (_name, taxed, taxAmount) => {
    await configureSandboxStripe(applicationId);
    await plan('pro', 2000);
    await checkout('pro');
    const metadata = { applicationId };
    await stripeEvent('checkout.session.completed', { id: await sessionId(), object: 'checkout.session', mode: 'subscription', payment_status: 'paid', subscription: 'sub_1', metadata });
    const invoice = (id: string, reason: string, months: number) =>
      stripeEvent('invoice.paid', {
        id,
        object: 'invoice',
        amount_paid: 2000,
        currency: 'usd',
        billing_reason: reason,
        metadata: {},
        ...taxed,
        lines: { data: [{ amount: 2000, period: { end: Math.floor(Date.now() / 1000) + months * MONTH }, pricing: { price_details: { price: 'price_pro' } } }] },
        parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata } },
      });
    await invoice('in_1', 'subscription_create', 1);
    await invoice('in_2', 'subscription_cycle', 2);
    const items = (await asOperator('GET', `/${applicationId}/payments`)).json().data.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    for (const item of items) expect(item).toMatchObject({ amount: 2000, verification: 'verified', taxAmount });
  });

  describe('what Stripe is asked for', () => {
    const input = (over: Partial<CheckoutSessionInput> = {}): CheckoutSessionInput => ({
      application: { id: 'app_1', slug: 'app' },
      endUser: { id: 'eu_1', email: 'buyer@example.com' } as unknown as EndUser,
      plan: pricedPlanFixture({ id: 'pl_1', applicationId: 'app_1', slug: 'pro', name: 'Pro', amount: 5000, currency: 'USD', interval: 'MONTH', metadata: { stripe: { priceId: 'price_1' } } } as unknown as FixturePlan, null),
      successUrl: 'https://app.example/ok',
      cancelUrl: 'https://app.example/no',
      tax: 'inclusive',
      ...over,
    });
    function stripeWith(taxBehavior: string, refusal?: Error) {
      const create = vi.fn(async (_params: Record<string, unknown>) => {
        if (refusal) throw refusal;
        return { id: 'cs_1', url: 'https://checkout.stripe.com/c/1' };
      });
      const update = vi.fn(async () => ({}));
      const stripe = {
        prices: { retrieve: vi.fn(async () => ({ id: 'price_1', tax_behavior: taxBehavior })), update },
        checkout: { sessions: { create } },
      };
      const provider = new RealStripeProvider({ apiKey: 'sk_test_x', webhookSecret: 'whsec_x' });
      (provider as unknown as { stripe: unknown }).stripe = stripe;
      return { provider, create, update, stripe };
    }

    it('turns tax on for a subscription and settles an undecided price as including it', async () => {
      const { provider, create, update } = stripeWith('unspecified');
      await provider.createCheckoutSession(input());
      expect(update).toHaveBeenCalledWith('price_1', { tax_behavior: 'inclusive' });
      expect(create.mock.calls[0]?.[0]).toMatchObject({ automatic_tax: { enabled: true }, billing_address_collection: 'required' });
    });

    it('leaves a price that already includes tax alone, and touches nothing with tax off', async () => {
      const { provider, update, create, stripe } = stripeWith('inclusive');
      await provider.createCheckoutSession(input());
      expect(update).not.toHaveBeenCalled();
      const { tax: _tax, ...untaxed } = input();
      await provider.createCheckoutSession(untaxed);
      expect(stripe.prices.retrieve).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[1]?.[0]).not.toHaveProperty('automatic_tax');
    });

    it('refuses a price that adds tax on top, before a session exists', async () => {
      const { provider, create } = stripeWith('exclusive');
      await expect(provider.createCheckoutSession(input())).rejects.toMatchObject({ code: 'BILLING_STRIPE_PRICE_TAX_EXCLUSIVE' });
      expect(create).not.toHaveBeenCalled();
    });

    it('says the listed price includes tax on a one-time purchase', async () => {
      const { provider, create } = stripeWith('inclusive');
      await provider.createOneTimeCheckout(input());
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        automatic_tax: { enabled: true },
        line_items: [{ price_data: { unit_amount: 5000, tax_behavior: 'inclusive' } }],
      });
    });

    it("passes on Stripe's reason when tax is what it refused, and no other reason", async () => {
      const refusal = (message: string) => Object.assign(new Error(message), { type: 'StripeInvalidRequestError', statusCode: 400 });
      const noOrigin = refusal('You must have a valid head office address to enable automatic tax calculation.');
      const refused = await stripeWith('inclusive', noOrigin).provider.createOneTimeCheckout(input()).catch((e: unknown) => e);
      expect(refused).toMatchObject({ statusCode: 502, code: 'BILLING_STRIPE_TAX_REFUSED', cause: noOrigin });
      expect((refused as { fix: string }).fix).toContain('valid head office address');
      expect((refused as Error).message).not.toContain('head office');
      const other = refusal('No such customer');
      await expect(stripeWith('inclusive', other).provider.createOneTimeCheckout(input())).rejects.toBe(other);
    });

    it('settles the price of the next plan too when the subscription is taxed', async () => {
      const price = { id: 'price_old', unit_amount: 1000, recurring: { interval: 'month', interval_count: 1 } };
      const held = { status: 'active', cancel_at_period_end: false, cancel_at: null, collection_method: 'charge_automatically', automatic_tax: { enabled: true }, items: { data: [{ id: 'si_1', quantity: 1, price }] } };
      const { stripe, update } = stripeWith('unspecified');
      const subscriptions = { retrieve: async () => held, update: async () => held };
      await changeStripePlan({ ...stripe, subscriptions } as unknown as Stripe, { providerSubId: 'sub_1', target: input().plan, creditUnusedTime: true, idempotencyKey: 'k' });
      expect(update).toHaveBeenCalledWith('price_1', { tax_behavior: 'inclusive' });
    });
  });
});
