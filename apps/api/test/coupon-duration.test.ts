/**
 * A coupon that comes off more than the first payment: what may be created,
 * what the provider is asked for, and what each renewal records.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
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

describe('a coupon for more than one payment', () => {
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
    appSlug = `lasting-${randomUUID().slice(0, 8)}`;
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
  const coupons = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: Record<string, unknown>) =>
    asOperator(method, `/${applicationId}/coupons${path}`, payload);
  const half = { code: 'HALF', discountType: 'PERCENT', basisPoints: 5000 };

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
  const checkout = (planSlug: string, couponCode = 'HALF', extra = {}) =>
    buy('/checkout', { planSlug, couponCode, successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no', ...extra });

  function stripeEvent(type: string, object: Record<string, unknown>) {
    const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: 'event', type, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } });
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/stripe/${appSlug}`,
      headers: { 'content-type': 'application/json', 'stripe-signature': signer.webhooks.generateTestHeaderString({ payload, secret: 'whsec_ci_only' }) },
      payload,
    });
  }

  describe('what may be created', () => {
    it.each([
      ['repeating with no months', { duration: 'repeating' }],
      ['more than 36 months', { duration: 'repeating', durationMonths: 37 }],
      ['months on a coupon for ever', { duration: 'forever', durationMonths: 3 }],
      ['a fixed amount', { discountType: 'AMOUNT', basisPoints: undefined, amounts: [{ currency: 'USD', amountOff: 500 }], duration: 'forever' }],
    ])('refuses %s', async (_name, terms) => {
      const res = await coupons('POST', '', { ...half, ...terms });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('COUPON_DURATION_INVALID');
    });

    it('reads once by default, and keeps its own bookkeeping out of the operator metadata', async () => {
      expect((await coupons('POST', '', { ...half, metadata: { campaign: 'x' } })).json().data).toMatchObject({ duration: 'once', durationMonths: null });
      const changed = (await coupons('PATCH', '/half', { duration: 'repeating', durationMonths: 6 })).json().data;
      expect(changed).toMatchObject({ duration: 'repeating', durationMonths: 6, metadata: { campaign: 'x' } });
      expect((await coupons('PATCH', '/half', { durationMonths: 3 })).json().data.durationMonths).toBe(3);
      expect((await coupons('PATCH', '/half', { duration: 'once' })).json().data).toMatchObject({ duration: 'once', durationMonths: null, metadata: { campaign: 'x' } });
      const logged = await prisma.billingEvent.findMany({ where: { applicationId, type: 'coupon.changed' }, orderBy: { seq: 'asc' } });
      expect(logged.map((e) => (e.data as { after: { durationMonths?: number } }).after.durationMonths)).toEqual([6, 3, undefined]);
    });

    it('is refused where no provider that is switched on can honour it, and allowed once one can', async () => {
      await configureSandboxPaypal(applicationId);
      const refused = await coupons('POST', '', { ...half, duration: 'forever' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('COUPON_DURATION_UNSUPPORTED');
      await configureSandboxStripe(applicationId);
      expect((await coupons('POST', '', { ...half, duration: 'forever' })).statusCode).toBe(201);
    });
  });

  it('reaches the provider as a percentage on a subscription, and as one amount on a one-time purchase', async () => {
    await configureSandboxStripe(applicationId);
    await plan('pro', 2000);
    await plan('pack', 5000, { kind: 'CREDIT', creditsAmount: 10 });
    await coupons('POST', '', { ...half, duration: 'repeating', durationMonths: 6 });
    const quote = await buy('/coupons/validate', { code: 'HALF', planSlug: 'pro' });
    expect(quote.json().data.coupon).toMatchObject({ duration: 'repeating', durationMonths: 6 });
    expect((await checkout('pro')).statusCode).toBe(200);
    expect(fake.lastCheckout?.discount).toMatchObject({ amount: 1000, renewals: { basisPoints: 5000, months: 6 } });
    await coupons('POST', '', { ...half, code: 'PACK', duration: 'forever' });
    expect((await checkout('pack', 'PACK')).statusCode).toBe(200);
    expect(fake.lastCheckout?.discount?.renewals).toBeUndefined();
  });

  it('refuses the checkout on a provider that takes no coupon off a subscription', async () => {
    await configureSandboxStripe(applicationId);
    await configureSandboxPaypal(applicationId);
    await plan('pro', 2000);
    await coupons('POST', '', { ...half, duration: 'forever' });
    expect((await checkout('pro', 'HALF', { provider: 'paypal' })).json().error.code).toBe('BILLING_DISCOUNT_UNSUPPORTED');
    expect(await prisma.couponRedemption.count({ where: { applicationId } })).toBe(0);
  });

  it('refuses it in a currency Stripe only charges in whole units, where the code is entered too', async () => {
    await configureSandboxStripe(applicationId);
    const row = await seedPlan(
      { applicationId, slug: 'huf', name: 'huf', kind: 'SUBSCRIPTION', interval: 'MONTH', registrationStatus: 'REGISTERED' } as never,
      { currency: 'HUF', amount: 500_000 },
    );
    await revisePlan({ id: row.id }, { metadata: { stripe: { priceId: 'price_huf' } } });
    await coupons('POST', '', { ...half, duration: 'forever' });
    for (const res of [await buy('/coupons/validate', { code: 'HALF', planSlug: 'huf' }), await checkout('huf')]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('COUPON_DURATION_UNSUPPORTED');
    }
    expect(await prisma.couponRedemption.count({ where: { applicationId } })).toBe(0);
  });

  describe('on renewals', () => {
    async function subscribed(duration: Record<string, unknown> = { duration: 'forever' }) {
      await configureSandboxStripe(applicationId);
      await plan('pro', 2000);
      await plan('team', 6000);
      const coupon = (await coupons('POST', '', { ...half, ...duration })).json().data as { id: string };
      await checkout('pro');
      const { providerSessionId: sessionId } = await prisma.checkoutSession.findFirstOrThrow({ where: { applicationId } });
      const metadata = { applicationId, rekeyCouponId: coupon.id };
      const completed = await stripeEvent('checkout.session.completed', {
        id: sessionId,
        object: 'checkout.session',
        mode: 'subscription',
        payment_status: 'paid',
        subscription: 'sub_1',
        metadata,
      });
      expect(completed.statusCode).toBe(200);
      return metadata;
    }
    const invoice = (id: string, reason: string, metadata: object, paid: number, off: number, months: number) =>
      stripeEvent('invoice.paid', {
        id,
        object: 'invoice',
        amount_paid: paid,
        currency: 'usd',
        billing_reason: reason,
        metadata: {},
        total_discount_amounts: off === 0 ? [] : [{ amount: off, discount: 'di_1' }],
        lines: { data: [{ amount: 2000, period: { end: Math.floor(Date.now() / 1000) + months * MONTH }, pricing: { price_details: { price: 'price_pro' } } }] },
        parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata } },
      });
    const listed = async () => (await coupons('GET', '')).json().data.items[0];

    it('verifies a discounted renewal, records what came off it, and adds it to what the coupon has given', async () => {
      const metadata = await subscribed();
      await invoice('in_1', 'subscription_create', metadata, 1000, 1000, 1);
      expect(await listed()).toMatchObject({ redemptionCount: 1, discountIssuedByCurrency: [{ currency: 'USD', amount: 1000, redemptions: 1 }] });

      await invoice('in_2', 'subscription_cycle', metadata, 1000, 1000, 2);
      await invoice('in_2', 'subscription_cycle', metadata, 1000, 1000, 2);
      await invoice('in_3', 'subscription_cycle', metadata, 1000, 1000, 3);
      const payments = await prisma.payment.findMany({ where: { applicationId }, orderBy: { providerPaymentId: 'asc' } });
      expect(payments.map((p) => [p.providerPaymentId, p.verification, p.amount, p.unitAmount, p.discountAmount])).toEqual([
        ['in_1', 'VERIFIED', 1000, 2000, 1000],
        ['in_2', 'VERIFIED', 1000, 2000, 1000],
        ['in_3', 'VERIFIED', 1000, 2000, 1000],
      ]);
      expect(await listed()).toMatchObject({ redemptionCount: 1, discountIssuedByCurrency: [{ currency: 'USD', amount: 3000, redemptions: 1 }] });
    });

    it('adds nothing once the months are over', async () => {
      const metadata = await subscribed({ duration: 'repeating', durationMonths: 1 });
      await invoice('in_1', 'subscription_create', metadata, 1000, 1000, 1);
      await invoice('in_2', 'subscription_cycle', metadata, 2000, 0, 2);
      expect((await listed()).discountIssuedByCurrency).toEqual([{ currency: 'USD', amount: 1000, redemptions: 1 }]);
    });

    it('takes a renewal the coupon pays in full', async () => {
      const metadata = await subscribed();
      await invoice('in_1', 'subscription_create', metadata, 1000, 1000, 1);
      expect((await invoice('in_2', 'subscription_cycle', metadata, 0, 2000, 2)).statusCode).toBe(200);
      const free = await prisma.payment.findFirstOrThrow({ where: { applicationId, providerPaymentId: 'in_2' } });
      expect(free).toMatchObject({ verification: 'VERIFIED', amount: 0, discountAmount: 2000 });
    });

    it.each([
      ['stays behind when it was for the old plan only', 'forever', ['pro'], true],
      ['goes along when it is for any plan', 'forever', [], false],
      ['ends nothing when it was for the first payment', 'once', ['pro'], false],
    ])('%s after a plan change', async (_name, duration, planSlugs, ends) => {
      await subscribed({ duration, planSlugs });
      fake.planChanges.length = 0;
      fake.subscriptionPlans.set('sub_1', { providerPriceId: 'price_pro', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + MONTH * 1000) });
      const res = await buy('/subscription/change', { planSlug: 'team' });
      expect(res.statusCode).toBe(200);
      expect(fake.planChanges[0]?.endDiscount).toBe(ends);
    });
  });
});
