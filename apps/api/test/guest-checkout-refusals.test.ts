/** What a guest checkout refuses, and that nobody is identified before the money arrives. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { expireGuestCheckouts } from '../src/modules/billing/checkout/guest-checkout-expiry.js';
import { configureSandboxPaypal } from './fakes/billing-credentials.js';
import { fakeStripe } from './fakes/billing-providers.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { guestShop, PRICE, RETURN_URLS, type GuestShop } from './guest-checkout-world.js';

operatorsConfirmTheirEmail();

describe('opening a checkout without an account', () => {
  let app: FastifyInstance;
  let shop: GuestShop;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    fakeStripe.lastGuest = null;
    fakeStripe.guestError = null;
    shop = await guestShop(app);
    await shop.plan();
  });

  const coupon = async (payload: Record<string, unknown>) => {
    const res = await shop.operator('POST', `/${shop.applicationId}/coupons`, { discountType: 'PERCENT', basisPoints: 1000, ...payload });
    expect(res.statusCode, res.body).toBe(201);
  };

  async function refused(payload: Record<string, unknown>, status: number, code: string) {
    const res = await shop.buy(payload);
    expect(res.json()).toMatchObject({ success: false, error: { code } });
    expect(res.statusCode).toBe(status);
    expect(await prisma.guestCheckout.count()).toBe(0);
  }

  it('answers with where to pay and nothing about any account, whoever already has one', async () => {
    const known = await shop.signUp('known@example.com');
    const banned = await shop.signUp('banned@example.com');
    await prisma.endUser.update({ where: { id: banned.id }, data: { bannedAt: new Date() } });
    const before = await prisma.endUser.findMany({ orderBy: { id: 'asc' } });

    const bodies = [];
    for (const extra of [{}, { email: 'known@example.com' }, { email: 'banned@example.com' }, { email: 'nobody@example.com' }]) {
      const res = await shop.buy(extra);
      expect(res.statusCode, res.body).toBe(200);
      const { url, expiresAt, ...rest } = res.json().data as Record<string, unknown>;
      expect(url).toMatch(/^https:\/\/checkout\.stripe\.example\/guest\/cs_guest_/);
      expect(Date.parse(expiresAt as string)).toBeGreaterThan(Date.now());
      bodies.push(rest);
    }
    expect(Object.keys(bodies[0]!).sort()).toEqual(['currency', 'discountAmount', 'price', 'priceFallback', 'provider', 'unitAmount', 'warnings']);
    for (const body of bodies) expect(body).toEqual(bodies[0]);
    expect(fakeStripe.lastGuest).not.toHaveProperty('endUser');

    expect(await prisma.endUser.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(known.id).not.toBe(banned.id);
    expect(await prisma.subscription.count()).toBe(0);
    expect(await prisma.payment.count()).toBe(0);
    expect(await prisma.checkoutSession.count()).toBe(0);
    const rows = await prisma.guestCheckout.findMany();
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toMatchObject({ status: 'PENDING', endUserId: null, chargeAmount: PRICE, currency: 'USD', paymentMode: 'TEST' });
  });

  it('is off until the operator turns it on', async () => {
    await shop.setGuestCheckout(false);
    await refused({}, 403, 'BILLING_GUEST_CHECKOUT_DISABLED');
    await refused({ planSlug: 'no-such-plan' }, 403, 'BILLING_GUEST_CHECKOUT_DISABLED');
    const fresh = await guestShop(app, { guestCheckout: false });
    expect((await fresh.buy()).json().error.code).toBe('BILLING_GUEST_CHECKOUT_DISABLED');
  });

  it.each([
    ['a subscription', { kind: 'SUBSCRIPTION', licenseKind: undefined }],
    ['a credit pack', { kind: 'CREDIT', licenseKind: undefined, creditsAmount: 100 }],
    ['a licence that renews', { licenseKind: 'TIMED', licenseDurationDays: 30 }],
    ['a free licence', { price: undefined }],
  ])('refuses %s', async (_name, payload) => {
    await shop.plan({ slug: 'other', ...payload });
    await refused({ planSlug: 'other' }, 400, 'BILLING_GUEST_CHECKOUT_PLAN_UNSUPPORTED');
  });

  it('refuses a plan that needs another plan first', async () => {
    await shop.plan({ slug: 'addon', requiresPlan: 'pro' });
    await refused({ planSlug: 'addon' }, 400, 'BILLING_GUEST_CHECKOUT_PLAN_UNSUPPORTED');
  });

  it('refuses a provider that does not report who paid, and routes past it when Stripe is there too', async () => {
    const paypalOnly = await guestShop(app, { stripe: false });
    await configureSandboxPaypal(paypalOnly.applicationId);
    await paypalOnly.plan();
    const res = await paypalOnly.buy();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BILLING_GUEST_CHECKOUT_UNSUPPORTED');

    await configureSandboxPaypal(shop.applicationId);
    await prisma.billingCredentials.updateMany({ where: { applicationId: shop.applicationId, provider: 'paypal' }, data: { priority: 1 } });
    await refused({ provider: 'paypal' }, 400, 'BILLING_GUEST_CHECKOUT_UNSUPPORTED');
    expect((await shop.buy()).json().data.provider).toBe('stripe');
  });

  it('refuses a return URL that is not a web address, and a currency from a browser', async () => {
    await refused({ successUrl: 'javascript:alert(1)' }, 400, 'CHECKOUT_RETURN_URL_INVALID');
    await refused({ currency: 'USD' }, 400, 'BILLING_CURRENCY_NOT_ALLOWED');
  });

  it('warns about an unregistered return URL as the signed-in checkout does', async () => {
    const warnings = (await shop.buy()).json().data.warnings as Array<{ code: string; field: string }>;
    expect(warnings.map((w) => [w.code, w.field])).toEqual([
      ['CHECKOUT_RETURN_URL_UNREGISTERED', 'successUrl'],
      ['CHECKOUT_RETURN_URL_UNREGISTERED', 'cancelUrl'],
    ]);
  });

  it('leaves nothing behind when the provider refuses', async () => {
    fakeStripe.guestError = new Error('stripe is down');
    const res = await shop.buy();
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(await prisma.guestCheckout.count()).toBe(0);
  });

  describe('coupons', () => {
    it('refuses one that counts uses per buyer', async () => {
      await coupon({ code: 'ONCE', maxRedemptionsPerUser: 1 });
      await refused({ couponCode: 'ONCE' }, 400, 'COUPON_NOT_FOR_GUESTS');
    });

    it('refuses one that covers the whole price', async () => {
      await coupon({ code: 'ALL', basisPoints: 10000 });
      await refused({ couponCode: 'ALL' }, 400, 'COUPON_FULL_DISCOUNT_UNSUPPORTED');
    });

    it('never opens more discounted checkouts than a limited coupon has left, and frees them within the hour', async () => {
      await coupon({ code: 'TWO', maxRedemptions: 2 });
      const answers = await Promise.all(Array.from({ length: 5 }, () => shop.buy({ couponCode: 'TWO' })));
      expect(answers.filter((r) => r.statusCode === 200)).toHaveLength(2);
      for (const r of answers.filter((a) => a.statusCode !== 200)) expect(r.json().error.code).toBe('COUPON_REDEMPTION_LIMIT_REACHED');
      expect(fakeStripe.lastGuest).toMatchObject({ discount: { amount: 500, currency: 'USD' } });
      expect(fakeStripe.lastGuest!.expiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);

      const buyer = await shop.signUp('member@example.com');
      const signedIn = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/billing/checkout',
          headers: { authorization: `Bearer ${shop.secretKey}`, 'x-rekey-user-token': buyer.accessToken },
          payload: { planSlug: 'pro', couponCode: 'TWO', ...RETURN_URLS },
        });
      expect((await signedIn()).json().error.code).toBe('COUPON_REDEMPTION_LIMIT_REACHED');
      await prisma.guestCheckout.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await signedIn()).statusCode).toBe(200);
    });
  });

  it('closes checkouts nobody paid and later deletes them', async () => {
    await shop.open();
    expect(await expireGuestCheckouts()).toBe(0);
    await expireGuestCheckouts(new Date(Date.now() + 25 * 60 * 60 * 1000));
    expect((await prisma.guestCheckout.findFirstOrThrow()).status).toBe('EXPIRED');
    await expireGuestCheckouts(new Date(Date.now() + 40 * 24 * 60 * 60 * 1000));
    expect(await prisma.guestCheckout.count()).toBe(0);
  });

  describe('how many can be opened', () => {
    const limits = env as { CHECKOUT_LIMIT_PER_IP_HOUR: number; CHECKOUT_LIMIT_PER_APP_HOUR: number };
    const saved = { ip: limits.CHECKOUT_LIMIT_PER_IP_HOUR, app: limits.CHECKOUT_LIMIT_PER_APP_HOUR };
    beforeEach(() => {
      process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = '1';
    });
    afterEach(() => {
      delete process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
      limits.CHECKOUT_LIMIT_PER_IP_HOUR = saved.ip;
      limits.CHECKOUT_LIMIT_PER_APP_HOUR = saved.app;
    });

    it('stops one address at its hourly ceiling', async () => {
      limits.CHECKOUT_LIMIT_PER_IP_HOUR = 2;
      for (let i = 0; i < 2; i++) expect((await shop.buy({}, '203.0.113.9')).statusCode).toBe(200);
      const res = await shop.buy({}, '203.0.113.9');
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe('CHECKOUT_RATE_LIMITED');
      expect((await shop.buy({}, '203.0.113.10')).statusCode).toBe(200);
    });

    it('counts a guessed coupon code against the address', async () => {
      limits.CHECKOUT_LIMIT_PER_IP_HOUR = 2;
      for (let i = 0; i < 2; i++) expect((await shop.buy({ couponCode: `GUESS${i}` }, '203.0.113.9')).statusCode).toBe(404);
      expect((await shop.buy({ couponCode: 'GUESS9' }, '203.0.113.9')).statusCode).toBe(429);
    });

    it('stops a product at its ceiling without using up the one signed-in buyers have', async () => {
      limits.CHECKOUT_LIMIT_PER_APP_HOUR = 2;
      const buyer = await shop.signUp('member@example.com');
      for (let i = 0; i < 2; i++) expect((await shop.buy({}, `203.0.113.${20 + i}`)).statusCode).toBe(200);
      expect((await shop.buy({}, '203.0.113.30')).statusCode).toBe(429);
      const signedIn = await app.inject({
        method: 'POST',
        url: '/api/v1/billing/checkout',
        remoteAddress: '203.0.113.31',
        headers: { authorization: `Bearer ${shop.secretKey}`, 'x-rekey-user-token': buyer.accessToken },
        payload: { planSlug: 'pro', ...RETURN_URLS },
      });
      expect(signedIn.statusCode).toBe(200);
    });
  });
});
