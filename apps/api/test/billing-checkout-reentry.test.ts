/**
 * What happens when the same buyer opens checkout for the same plan twice.
 *
 * The local `Subscription` is upserted by (application, end-user, plan), so the
 * second checkout lands on the row the first one wrote. Two things went wrong
 * there, and both cost the customer something real:
 *
 *   - **The first session stopped being findable.** `metadata.checkoutSessionId`
 *     was overwritten, but a Stripe Checkout Session stays completable for
 *     about 24 hours and so does the ad-hoc coupon minted with it. A buyer who
 *     opened a second tab and then went back and paid on the first one matched
 *     no local row: the webhook answered 200, the subscription stayed PENDING,
 *     no `Payment` was written and no coupon was redeemed. They had paid.
 *   - **An ACTIVE subscriber was downgraded to PENDING** just for looking. The
 *     upsert set `status: 'PENDING'` unconditionally, and PENDING is not an
 *     entitling status, so pressing Upgrade, or typing a coupon into the form
 *     the account page shows existing subscribers, revoked entitlement on the
 *     spot without a single provider event having happened.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { configureSandboxStripe } from './fakes/billing-credentials.js';
import { creditsService } from '../src/modules/credits/credits.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const ADMIN_KEY = process.env.SUPER_ADMIN_KEY!;
const PASSWORD = 'pw-one-two-three';
const WEBHOOK_SECRET = 'whsec_ci_only';
const PACK_AMOUNT = 5000;

const stripe = new Stripe('sk_for_signing_only', {
  apiVersion: STRIPE_API_VERSION,
});

describe('re-opening checkout for a plan the buyer already has open', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let appSlug: string;
  let liveKey: string;
  let userAccess: string;
  let endUserId: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    appSlug = `reentry-${Math.random().toString(36).slice(2, 8)}`;
    const operatorAccess = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${appSlug}@example.com`, password: PASSWORD, workspaceName: `WS ${appSlug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    applicationId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${operatorAccess}` },
        payload: { name: `App ${appSlug}`, slug: appSlug, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    liveKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/api-keys`,
        headers: { authorization: `Bearer ${operatorAccess}` },
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    await configureSandboxStripe(applicationId);

    for (const plan of [
      { slug: 'pro', name: 'Pro', price: { currency: 'USD', amount: 1000 } },
      { slug: 'pack', name: 'Credit pack', price: { currency: 'USD', amount: PACK_AMOUNT }, kind: 'CREDIT', creditsAmount: 100 },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/plans`,
        headers: { authorization: `Bearer ${operatorAccess}` },
        payload: plan,
      });
      expect(res.statusCode).toBe(201);
    }

    const signUp = await app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email: `eu-${appSlug}@example.com`, password: PASSWORD },
      })
      .then((r) => r.json().data as { accessToken: string; endUser: { id: string } });
    userAccess = signUp.accessToken;
    endUserId = signUp.endUser.id;
  });

  async function createCoupon(payload: Record<string, unknown>): Promise<void> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/applications/${applicationId}/coupons`,
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload,
    });
    expect(res.statusCode).toBe(201);
  }

  async function checkout(payload: Record<string, unknown>): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
      payload: {
        successUrl: 'https://app.example/ok',
        cancelUrl: 'https://app.example/cancel',
        provider: 'stripe',
        ...payload,
      },
    });
    expect(res.statusCode).toBe(200);
    return (res.json().data as { subscription: { metadata: { checkoutSessionId: string } } })
      .subscription.metadata.checkoutSessionId;
  }

  function fireStripe(type: string, object: Record<string, unknown>) {
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`,
      object: 'event',
      type,
      data: { object: { metadata: { applicationId }, ...object } },
    });
    return app.inject({
      method: 'POST',
      url: `/api/v1/billing/webhook/stripe/${appSlug}`,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }),
      },
      payload,
    });
  }

  describe('an older session is still completable', () => {
    it('activates, pays and provisions when the FIRST of two sessions completes', async () => {
      const first = await checkout({ planSlug: 'pack' });
      const second = await checkout({ planSlug: 'pack' });
      expect(second).not.toBe(first);

      const res = await fireStripe('checkout.session.completed', {
        id: first,
        mode: 'payment',
        payment_status: 'paid',
        payment_intent: 'pi_old_session',
        amount_total: PACK_AMOUNT,
        currency: 'usd',
      });

      expect(res.statusCode).toBe(200);
      const sub = await prisma.subscription.findFirstOrThrow({ where: { applicationId } });
      expect(sub.status).toBe('ACTIVE');
      expect(await creditsService.getBalance(applicationId, { endUserId })).toBe(100);
      expect(
        (await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pi_old_session' } })).amount,
      ).toBe(PACK_AMOUNT);
    });

    it("redeems the coupon that OLD session carried, not the newest one's", async () => {
      // Each session is minted with its own provider coupon, so completing an
      // old session spends the code that session was priced with. Reading the
      // row-level `couponId` would have redeemed whichever code was typed
      // most recently, or, worse, a code the completed checkout never used.
      await createCoupon({ code: 'oldcode', discountType: 'AMOUNT', amounts: [{ currency: 'USD', amountOff: 1000 }] });
      await createCoupon({ code: 'newcode', discountType: 'AMOUNT', amounts: [{ currency: 'USD', amountOff: 2000 }] });
      const oldCoupon = await prisma.coupon.findFirstOrThrow({ where: { applicationId, code: 'oldcode' } });

      const first = await checkout({ planSlug: 'pack', couponCode: 'oldcode' });
      await checkout({ planSlug: 'pack', couponCode: 'newcode' });

      await fireStripe('checkout.session.completed', {
        id: first,
        mode: 'payment',
        payment_status: 'paid',
        payment_intent: 'pi_old_coupon',
        amount_total: PACK_AMOUNT - 1000,
        currency: 'usd',
      });

      // CONFIRMED only. Checkout now also writes RESERVED rows to hold the
      // slot, so an unfiltered count no longer means "how many redemptions
      // happened", which is what this assertion is about.
      const rows = await prisma.couponRedemption.findMany({
        where: { applicationId, status: 'CONFIRMED' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        couponId: oldCoupon.id,
        checkoutSessionId: first,
        discountAmount: 1000,
      });
    });

    it('drops a coupon from the row when the next checkout carries none', async () => {
      // The row-level mirror used to be sticky: a coupon-less second checkout
      // left the previous code's id on the subscription, so completing it
      // redeemed a code that purchase never used.
      await createCoupon({ code: 'sticky', discountType: 'AMOUNT', amounts: [{ currency: 'USD', amountOff: 1000 }] });
      await checkout({ planSlug: 'pack', couponCode: 'sticky' });
      const plain = await checkout({ planSlug: 'pack' });

      await fireStripe('checkout.session.completed', {
        id: plain,
        mode: 'payment',
        payment_status: 'paid',
        payment_intent: 'pi_plain',
        amount_total: PACK_AMOUNT,
        currency: 'usd',
      });

      expect(
        await prisma.couponRedemption.count({
          where: { applicationId, status: 'CONFIRMED' },
        }),
      ).toBe(0);
    });

    it('completing both sessions pays twice and grants twice — one pack per charge', async () => {
      // Not a hypothetical: the buyer can genuinely pay on both tabs.
      //
      // This asserted ONE grant for two charges until #490. The justification
      // in this comment was that "the credits are anchored per period so the
      // second completion re-provisions idempotently", but a one-off plan has
      // no period, so that anchor was the same constant for every purchase this
      // buyer ever made, and it was the defect rather than the design. The
      // effect was that the operator kept the second payment and the buyer got
      // nothing for it, with nothing anywhere surfacing the duplicate: the
      // payment is attributed to a subscription, so it never reaches the
      // unapplied-payment queue either.
      //
      // Two charges are two purchases. A buyer who did not mean to pay twice is
      // made whole by refunding one, which the operator can see and do; a buyer
      // silently short one pack has no such recourse.
      const first = await checkout({ planSlug: 'pack' });
      const second = await checkout({ planSlug: 'pack' });

      for (const [session, intent] of [
        [first, 'pi_both_1'],
        [second, 'pi_both_2'],
      ] as const) {
        await fireStripe('checkout.session.completed', {
          id: session,
          mode: 'payment',
          payment_status: 'paid',
          payment_intent: intent,
          amount_total: PACK_AMOUNT,
          currency: 'usd',
        });
      }

      expect(await prisma.payment.count({ where: { applicationId } })).toBe(2);
      // Was 100. Each session is its own purchase and each is anchored on its
      // own session id, so both grant.
      expect(await creditsService.getBalance(applicationId, { endUserId })).toBe(200);
    });
  });

  describe('an already-paying subscription is not disturbed', () => {
    async function activate(): Promise<string> {
      const session = await checkout({ planSlug: 'pro' });
      await fireStripe('checkout.session.completed', {
        id: session,
        mode: 'subscription',
        subscription: 'sub_active_1',
      });
      const sub = await prisma.subscription.findFirstOrThrow({ where: { applicationId } });
      expect(sub.status).toBe('ACTIVE');
      return sub.id;
    }

    const reopen = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/billing/checkout',
        headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
        payload: { successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/cancel', provider: 'stripe', planSlug: 'pro' },
      });

    it('refuses a second checkout and leaves the subscription as it was', async () => {
      const subId = await activate();

      const res = await reopen();

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: 'BILLING_ALREADY_SUBSCRIBED', details: { subscriptionId: subId, cancelAt: null } });
      const after = await prisma.subscription.findUniqueOrThrow({ where: { id: subId } });
      expect(after.status).toBe('ACTIVE');
      expect(after.providerSubId).toBe('sub_active_1');
    });

    it('points a buyer who cancelled at resuming, and resuming clears the cancellation', async () => {
      const subId = await activate();
      const cancelAt = new Date(Date.now() + 10 * 86_400_000);
      await prisma.subscription.update({ where: { id: subId }, data: { cancelAt, currentPeriodEnd: cancelAt, cancelReason: 'too_expensive' } });

      const refused = await reopen();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.fix).toContain('/billing/subscription/resume');

      const resumed = await app.inject({
        method: 'POST',
        url: '/api/v1/billing/subscription/resume',
        headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
        payload: {},
      });
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(resumed.json().data.cancelAt).toBeNull();
      const after = await prisma.subscription.findUniqueOrThrow({ where: { id: subId } });
      expect(after).toMatchObject({ status: 'ACTIVE', cancelAt: null, cancelReason: null, providerSubId: 'sub_active_1' });
      expect(await prisma.billingEvent.count({ where: { subscriptionId: subId, type: 'subscription.resumed' } })).toBe(1);

      const again = await app.inject({
        method: 'POST',
        url: '/api/v1/billing/subscription/resume',
        headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
        payload: {},
      });
      expect(again.statusCode).toBe(200);
      expect(await prisma.billingEvent.count({ where: { subscriptionId: subId, type: 'subscription.resumed' } })).toBe(1);
    });

    it('says so when the provider ended the agreement at cancellation', async () => {
      const subId = await activate();
      const cancelAt = new Date(Date.now() + 10 * 86_400_000);
      await prisma.subscription.update({ where: { id: subId }, data: { cancelAt, provider: 'paypal' } });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/billing/subscription/resume',
        headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
        payload: {},
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('SUBSCRIPTION_RESUME_NOT_AVAILABLE');
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: subId } })).cancelAt).not.toBeNull();
    });

    it('a lapsed subscriber DOES go back to PENDING — that is a real new checkout', async () => {
      // The fix must not over-apply: a CANCELED row starting a fresh checkout
      // is exactly the case PENDING exists for.
      const subId = await activate();
      await prisma.subscription.update({ where: { id: subId }, data: { status: 'CANCELED' } });

      await checkout({ planSlug: 'pro' });

      expect(
        (await prisma.subscription.findUniqueOrThrow({ where: { id: subId } })).status,
      ).toBe('PENDING');
    });
  });
});
