/** A guest checkout is attached to its payer when the provider says it was paid, once. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { emailService } from '../src/modules/email/email.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { fakeStripe } from './fakes/billing-providers.js';
import { guestShop, PRICE, RETURN_URLS, type GuestShop } from './guest-checkout-world.js';

operatorsConfirmTheirEmail();

describe('paying a checkout opened without an account', () => {
  let app: FastifyInstance;
  let shop: GuestShop;
  let dispatch: ReturnType<typeof spyOnMail>;

  const spyOnMail = () => vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'sent' } as never);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    fakeStripe.guestError = null;
    shop = await guestShop(app);
    await shop.plan();
    await prisma.webhookEndpoint.create({
      data: { applicationId: shop.applicationId, url: 'https://127.0.0.1:1/never', secret: 'whsec_g', events: ['*'], enabled: true },
    });
    dispatch = spyOnMail();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const keyMails = () =>
    dispatch.mock.calls
      .map((c) => c[0] as unknown as { eventKey: string; to: string; variables: Record<string, string> })
      .filter((m) => m.eventKey === 'license_ready');
  const announced = async () =>
    (await prisma.webhookDelivery.findMany({ where: { applicationId: shop.applicationId }, select: { eventType: true } })).map((d) => d.eventType).sort();
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const ok = async (sent: Promise<{ statusCode: number; body: string }>) => {
    const res = await sent;
    expect(res.statusCode, res.body).toBe(200);
  };

  async function expectUnapplied(sessionId: string, reason: string, endUserId: string | null) {
    const payment = await prisma.payment.findFirstOrThrow({ where: { applicationId: shop.applicationId } });
    expect(payment).toMatchObject({ verification: 'UNVERIFIED', status: 'SUCCEEDED', subscriptionId: null, amount: PRICE, endUserId });
    const cases = await prisma.unappliedPayment.findMany({ where: { applicationId: shop.applicationId } });
    expect(cases).toMatchObject([{ status: 'OPEN', paymentId: payment.id, endUserId, metadata: { reasonCode: reason } }]);
    expect(await prisma.guestCheckout.findFirstOrThrow({ where: { providerSessionId: sessionId } })).toMatchObject({
      status: 'UNAPPLIED',
      unappliedReason: reason,
      endUserId,
    });
    expect(await prisma.license.count()).toBe(0);
    expect(await prisma.subscription.count()).toBe(0);
    await settle();
    expect(keyMails()).toHaveLength(0);
  }

  it('creates the account, issues one licence, emails the key and announces both', async () => {
    const sessionId = await shop.open();
    expect(await prisma.endUser.count()).toBe(0);
    await ok(shop.pay(sessionId, 'Buyer@Example.com'));

    const buyer = await prisma.endUser.findFirstOrThrow({ where: { applicationId: shop.applicationId } });
    expect(buyer).toMatchObject({ email: 'buyer@example.com', passwordHash: null, emailVerified: false });
    const licence = await prisma.license.findFirstOrThrow();
    expect(licence).toMatchObject({ endUserId: buyer.id, status: 'ACTIVE', kind: 'PERPETUAL' });
    expect(await prisma.payment.findMany()).toMatchObject([
      { endUserId: buyer.id, amount: PRICE, currency: 'USD', status: 'SUCCEEDED', verification: 'VERIFIED', providerPaymentId: `pi_${sessionId}` },
    ]);
    expect(await prisma.subscription.findMany()).toMatchObject([{ endUserId: buyer.id, status: 'ACTIVE', provider: 'stripe' }]);
    expect(await prisma.guestCheckout.findMany()).toMatchObject([{ status: 'COMPLETED', endUserId: buyer.id }]);
    expect(await prisma.checkoutSession.findMany()).toMatchObject([{ status: 'COMPLETE', chargeAmount: PRICE, providerSessionId: sessionId }]);

    await vi.waitFor(() => expect(keyMails()).toHaveLength(1));
    expect(keyMails()[0]!.to).toBe('buyer@example.com');
    expect(keyMails()[0]!.variables.licenseKey!.startsWith(licence.keyPrefix)).toBe(true);
    const events = await announced();
    for (const type of ['license.issued', 'payment.succeeded', 'user.created']) expect(events.filter((e) => e === type)).toHaveLength(1);
  });

  it('issues nothing more when the event is delivered again, or twice at once', async () => {
    const sessionId = await shop.open();
    const sent = await Promise.all([shop.pay(sessionId, 'buyer@example.com'), shop.pay(sessionId, 'buyer@example.com')]);
    // A delivery that lost a race may ask the provider to send it again; the next one settles it.
    expect(sent.some((r) => r.statusCode === 200)).toBe(true);
    await ok(shop.pay(sessionId, 'buyer@example.com'));
    await ok(shop.pay(sessionId, 'someone-else@example.com'));

    expect(await prisma.endUser.count()).toBe(1);
    expect(await prisma.license.count()).toBe(1);
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.checkoutSession.count()).toBe(1);
    await settle();
    expect(keyMails()).toHaveLength(1);
    expect((await announced()).filter((e) => e === 'license.issued')).toHaveLength(1);
  });

  it('finishes a purchase whose first delivery stopped after the attach', async () => {
    const sessionId = await shop.open();
    const { entitlementsService } = await import('../src/modules/billing/entitlements.service.js');
    const provision = vi.spyOn(entitlementsService, 'provision').mockRejectedValueOnce(new Error('database went away'));
    const eventId = 'evt_guest_retry';
    expect((await shop.pay(sessionId, 'buyer@example.com', {}, eventId)).statusCode).toBe(500);
    expect(await prisma.license.count()).toBe(0);
    provision.mockRestore();
    await ok(shop.pay(sessionId, 'buyer@example.com', {}, eventId));
    expect(await prisma.license.count()).toBe(1);
    expect(await prisma.payment.count()).toBe(1);
    await vi.waitFor(() => expect(keyMails()).toHaveLength(1));
  });

  it('gives the licence to the account that has the address, and leaves its other checkouts alone', async () => {
    await shop.plan({ slug: 'team', name: 'Team', licenseKind: 'PERPETUAL' });
    const member = await shop.signUp('member@example.com');
    await prisma.endUser.update({ where: { id: member.id }, data: { emailVerified: true } });
    const opened = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { authorization: `Bearer ${shop.secretKey}`, 'x-rekey-user-token': member.accessToken },
      payload: { planSlug: 'team', ...RETURN_URLS },
    });
    expect(opened.statusCode, opened.body).toBe(200);
    const other = await prisma.subscription.findFirstOrThrow();
    const otherSession = await prisma.checkoutSession.findFirstOrThrow();
    const account = await prisma.endUser.findUniqueOrThrow({ where: { id: member.id } });

    const sessionId = await shop.open();
    expect(await prisma.subscription.findFirstOrThrow()).toEqual(other);
    await ok(shop.pay(sessionId, 'MEMBER@example.com'));

    expect(await prisma.license.findMany()).toMatchObject([{ endUserId: member.id }]);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
    expect(await prisma.checkoutSession.findUniqueOrThrow({ where: { id: otherSession.id } })).toEqual(otherSession);
    const after = await prisma.endUser.findUniqueOrThrow({ where: { id: member.id } });
    expect([after.passwordHash, after.emailVerified]).toEqual([account.passwordHash, account.emailVerified]);
    expect(await prisma.endUser.count()).toBe(1);
  });

  it('ends the sign-ins of an unconfirmed account that never paid, so whoever registered the address first cannot read the key', async () => {
    const squatter = await shop.signUp('buyer@example.com');
    const before = await prisma.endUser.findUniqueOrThrow({ where: { id: squatter.id } });
    expect([before.emailVerified, before.passwordHash === null]).toEqual([false, false]);

    await ok(shop.pay(await shop.open(), 'buyer@example.com'));

    expect(await prisma.license.findMany()).toMatchObject([{ endUserId: squatter.id }]);
    const after = await prisma.endUser.findUniqueOrThrow({ where: { id: squatter.id } });
    expect([after.emailVerified, after.passwordHash]).toEqual([false, null]);
    expect(await prisma.refreshToken.count({ where: { endUserId: squatter.id, revokedAt: null } })).toBe(0);
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${shop.secretKey}`, 'x-rekey-user-token': squatter.accessToken },
    });
    expect(me.statusCode).toBe(401);

    await ok(shop.pay(await shop.open(), 'buyer@example.com'));
    expect(await prisma.endUser.count()).toBe(1);
  });

  it('keeps an open checkout for the same plan payable', async () => {
    const member = await shop.signUp('member@example.com');
    const opened = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { authorization: `Bearer ${shop.secretKey}`, 'x-rekey-user-token': member.accessToken },
      payload: { planSlug: 'pro', ...RETURN_URLS },
    });
    const own = (opened.json().data.subscription.metadata as { checkoutSessionId: string }).checkoutSessionId;
    await ok(shop.pay(await shop.open(), 'member@example.com'));
    await ok(shop.pay(own, 'member@example.com'));
    expect(await prisma.payment.findMany()).toMatchObject([
      { verification: 'VERIFIED', endUserId: member.id },
      { verification: 'VERIFIED', endUserId: member.id },
    ]);
    expect(await prisma.license.count()).toBe(1);
  });

  it('emails a returning guest the key they already hold', async () => {
    await ok(shop.pay(await shop.open(), 'buyer@example.com'));
    await vi.waitFor(() => expect(keyMails()).toHaveLength(1));
    await ok(shop.pay(await shop.open(), 'buyer@example.com'));
    await vi.waitFor(() => expect(keyMails()).toHaveLength(2));
    expect(keyMails()[1]!.variables.licenseKey).toBe(keyMails()[0]!.variables.licenseKey);
    expect(await prisma.license.count()).toBe(1);
    expect(await prisma.payment.count()).toBe(2);
  });

  it('still emails a returning guest their key when the first delivery failed after the purchase was attached', async () => {
    await ok(shop.pay(await shop.open(), 'buyer@example.com'));
    await vi.waitFor(() => expect(keyMails()).toHaveLength(1));
    const { entitlementsService } = await import('../src/modules/billing/entitlements.service.js');
    const provision = vi.spyOn(entitlementsService, 'provision').mockRejectedValueOnce(new Error('database blip'));
    const sessionId = await shop.open();
    try {
      expect((await shop.pay(sessionId, 'buyer@example.com', {}, 'evt_guest_retry')).statusCode).toBe(500);
      expect(keyMails()).toHaveLength(1);
      await ok(shop.pay(sessionId, 'buyer@example.com', {}, 'evt_guest_retry'));
    } finally {
      provision.mockRestore();
    }
    await vi.waitFor(() => expect(keyMails()).toHaveLength(2));
    expect(await prisma.license.count()).toBe(1);
  });

  it('issues nothing to a banned customer and puts the payment in front of the seller', async () => {
    const member = await shop.signUp('member@example.com');
    await prisma.endUser.update({ where: { id: member.id }, data: { bannedAt: new Date() } });
    const sessionId = await shop.open();
    await ok(shop.pay(sessionId, 'member@example.com'));
    await ok(shop.pay(sessionId, 'member@example.com'));
    await expectUnapplied(sessionId, 'guest_customer_banned', member.id);
  });

  it.each([[null], ['not an address']])('issues nothing when the provider reports %s for an address', async (email) => {
    const sessionId = await shop.open();
    await ok(shop.pay(sessionId, email));
    await expectUnapplied(sessionId, 'guest_email_missing', null);
    expect(await prisma.endUser.count()).toBe(0);
  });

  it('records the payment when the workspace has no room for another account', async () => {
    await prisma.tenant.update({ where: { id: shop.tenantId }, data: { limits: { maxActiveEndUsers: 0 } } });
    const sessionId = await shop.open();
    await ok(shop.pay(sessionId, 'buyer@example.com'));
    await expectUnapplied(sessionId, 'guest_account_refused', null);
  });

  it('creates the account of a paying guest although sign-up is closed and limited to other domains', async () => {
    const application = await prisma.application.findUniqueOrThrow({ where: { id: shop.applicationId } });
    await prisma.application.update({
      where: { id: shop.applicationId },
      data: { authConfig: { ...(application.authConfig as object), signupMode: 'invite_only', signupRestrictions: { allowedDomains: ['company.example'] } } },
    });
    await ok(shop.pay(await shop.open(), 'buyer@example.com'));
    expect(await prisma.license.count()).toBe(1);
  });

  it.each([
    ['amount_out_of_band', { amount_total: PRICE - 1 }],
    ['currency_mismatch', { currency: 'eur' }],
  ])('holds the charge to the checkout: %s', async (reason, overrides) => {
    await ok(shop.pay(await shop.open(), 'buyer@example.com', overrides));
    expect(await prisma.payment.findMany()).toMatchObject([{ verification: 'UNVERIFIED', subscriptionId: null }]);
    expect(await prisma.unappliedPayment.findMany()).toMatchObject([{ status: 'OPEN', metadata: { reasonCode: reason } }]);
    expect(await prisma.license.count()).toBe(0);
    await settle();
    expect(keyMails()).toHaveLength(0);
  });

  it('records the coupon redemption when it is paid, and not before', async () => {
    const res = await shop.operator('POST', `/${shop.applicationId}/coupons`, { code: 'LAUNCH', discountType: 'PERCENT', basisPoints: 1000, maxRedemptions: 1 });
    expect(res.statusCode, res.body).toBe(201);
    const sessionId = await shop.open({ couponCode: 'LAUNCH' });
    expect(await prisma.couponRedemption.count()).toBe(0);
    await ok(shop.pay(sessionId, 'buyer@example.com', { amount_total: PRICE - 500 }));
    await ok(shop.pay(sessionId, 'buyer@example.com', { amount_total: PRICE - 500 }));
    const buyer = await prisma.endUser.findFirstOrThrow();
    const payment = await prisma.payment.findFirstOrThrow();
    expect(payment).toMatchObject({ verification: 'VERIFIED', amount: PRICE - 500, discountAmount: 500 });
    expect(await prisma.couponRedemption.findMany()).toMatchObject([
      { status: 'CONFIRMED', endUserId: buyer.id, checkoutSessionId: sessionId, discountAmount: 500, paymentId: payment.id },
    ]);
    expect((await shop.buy({ couponCode: 'LAUNCH' })).json().error.code).toBe('COUPON_REDEMPTION_LIMIT_REACHED');
  });

  it('honours a delayed payment that settles after the checkout was closed, and closes one that fails', async () => {
    const late = await shop.open();
    await ok(shop.pay(late, 'late@example.com', { payment_status: 'unpaid' }));
    expect(await prisma.endUser.count()).toBe(0);
    await prisma.guestCheckout.updateMany({ data: { status: 'EXPIRED' } });
    await ok(shop.deliver('checkout.session.async_payment_succeeded', shop.paidSession(late, 'late@example.com')));
    expect(await prisma.license.count()).toBe(1);

    const failed = await shop.open();
    await ok(shop.deliver('checkout.session.async_payment_failed', shop.paidSession(failed, 'x@example.com', { payment_status: 'unpaid' })));
    expect(await prisma.guestCheckout.findFirstOrThrow({ where: { providerSessionId: failed } })).toMatchObject({ status: 'EXPIRED', endUserId: null });
    expect(await prisma.endUser.count()).toBe(1);
  });

  it('applies nothing when the provider was moved from test to live while the page was open', async () => {
    const sessionId = await shop.open();
    await prisma.guestCheckout.updateMany({ data: { paymentMode: 'LIVE' } });
    await ok(shop.pay(sessionId, 'buyer@example.com'));
    expect(await prisma.endUser.count()).toBe(0);
    expect(await prisma.payment.count()).toBe(0);
    expect((await prisma.guestCheckout.findFirstOrThrow()).status).toBe('PENDING');
  });

  it('ends the licence when the payment is refunded in full, through the ordinary path', async () => {
    const sessionId = await shop.open();
    await ok(shop.pay(sessionId, 'buyer@example.com'));
    const intent = `pi_${sessionId}`;
    await ok(
      shop.deliver('charge.refunded', {
        id: `ch_${sessionId}`,
        object: 'charge',
        amount: PRICE,
        amount_refunded: PRICE,
        currency: 'usd',
        payment_intent: intent,
        metadata: { applicationId: shop.applicationId },
      }),
    );
    expect(await prisma.payment.findFirstOrThrow()).toMatchObject({ status: 'REFUNDED', refundedAmount: PRICE });
    expect((await prisma.license.findFirstOrThrow()).status).toBe('REVOKED');
  });

  it('does not complete another product’s checkout', async () => {
    const other = await guestShop(app);
    await other.plan();
    const sessionId = await other.open();
    await shop.pay(sessionId, 'buyer@example.com');
    expect(await prisma.license.count()).toBe(0);
    expect((await prisma.guestCheckout.findFirstOrThrow({ where: { applicationId: other.applicationId } })).status).toBe('PENDING');
  });
});
