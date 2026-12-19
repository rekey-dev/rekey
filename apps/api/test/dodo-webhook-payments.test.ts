/**
 * What a signed Dodo Payments event is allowed to grant: a charge is held to
 * the exact price, currency and Application before anything is activated,
 * subscription events converge whatever order they arrive in, and refunds are
 * recorded against the payment they name. Payloads follow the shapes in
 * Dodo's API reference. Nothing here calls Dodo.
 */

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { standardWebhookSignature } from '../src/modules/billing/providers/standard-webhooks.js';
import { plansService } from '../src/modules/plans/plans.service.js';
import { attributeReferee } from '../src/modules/referrals/attribution.js';

const ADMIN_KEY = process.env.SUPER_ADMIN_KEY!;

interface TestApp {
  id: string;
  slug: string;
  secret: string;
}

type Json = Record<string, unknown>;

describe('Dodo Payments webhook payments and lifecycle', () => {
  let app: FastifyInstance;
  let shop: TestApp;
  let other: TestApp;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  async function registerPrice(applicationId: string, planSlug: string, productId: string): Promise<void> {
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug: planSlug } } });
    await prisma.planPrice.update({ where: { id: plan.defaultPriceId! }, data: { metadata: { dodo: { planId: productId, mode: 'test' } } } });
  }

  async function createApp(slug: string): Promise<TestApp> {
    const tenant = await app
      .inject({
        method: 'POST',
        url: '/api/v1/admin/tenants',
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
        payload: { name: `T ${slug}`, ownerEmail: `${slug}@example.com` },
      })
      .then((r) => r.json().data as { id: string });
    const created = await app
      .inject({
        method: 'POST',
        url: '/api/v1/admin/applications',
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
        payload: { tenantId: tenant.id, name: slug, slug, enableBilling: true },
      })
      .then((r) => r.json().data as { id: string });
    const secret = `whsec_${randomBytes(24).toString('base64')}`;
    await billingCredentialsService.upsertCredentials(created.id, 'dodo', { apiKey: 'dodo_key_ci', webhookSecret: secret }, { enabled: true, mode: 'test' });
    await plansService.create({ applicationId: created.id, slug: 'pack', name: 'Pack', price: { currency: 'USD', amount: 1100 }, kind: 'CREDIT', creditsAmount: 10 });
    await plansService.create({ applicationId: created.id, slug: 'monthly', name: 'Monthly', price: { currency: 'USD', amount: 1900 }, interval: 'MONTH' });
    await registerPrice(created.id, 'pack', `pdt_pack_${slug}`);
    await registerPrice(created.id, 'monthly', `pdt_monthly_${slug}`);
    return { id: created.id, slug, secret };
  }

  beforeEach(async () => {
    shop = await createApp('dodo-pay-shop');
    other = await createApp('dodo-pay-other');
  });

  /** `sentAt` is the event's own time, which a Dodo retry keeps; the delivery is always signed now. */
  function deliver(target: TestApp, type: string, data: Json, id = `msg_${randomBytes(6).toString('hex')}`, sentAt = new Date()) {
    const raw = JSON.stringify({ business_id: 'bus_ci', type, timestamp: sentAt.toISOString(), data });
    const timestamp = Math.floor(Date.now() / 1000);
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/dodo/${target.slug}`,
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': standardWebhookSignature(target.secret, id, timestamp, raw),
      },
      payload: raw,
    });
  }

  function stamp(target: TestApp, checkoutId: string): Json {
    return { rekey_checkout: checkoutId, rekey_application_id: target.id, rekey_end_user_id: 'x', rekey_plan_id: 'y' };
  }

  function payment(over: {
    id: string;
    amount?: number;
    currency?: string;
    metadata?: Json;
    subscriptionId?: string | null;
    chargeType?: 'new' | 'renewal' | 'plan_change';
    productId?: string;
  }): Json {
    return {
      payload_type: 'Payment',
      payment_id: over.id,
      status: 'succeeded',
      total_amount: over.amount ?? 1100,
      currency: over.currency ?? 'USD',
      metadata: over.metadata ?? {},
      subscription_id: over.subscriptionId ?? null,
      ...(over.chargeType !== undefined && { charge_type: over.chargeType }),
      product_cart: [{ product_id: over.productId ?? `pdt_pack_${shop.slug}`, quantity: 1 }],
      customer: { customer_id: 'cus_1', email: 'buyer@example.com', name: 'Buyer' },
      tax: 100,
    };
  }

  function subscription(over: { id: string; status: string; metadata?: Json; nextBilling?: string; cancelAtNext?: boolean }): Json {
    return {
      payload_type: 'Subscription',
      subscription_id: over.id,
      status: over.status,
      product_id: `pdt_monthly_${shop.slug}`,
      quantity: 1,
      currency: 'USD',
      recurring_pre_tax_amount: 1900,
      next_billing_date: over.nextBilling ?? '2099-01-01T00:00:00Z',
      cancel_at_next_billing_date: over.cancelAtNext ?? false,
      cancelled_at: over.status === 'cancelled' ? '2026-12-17T10:00:00Z' : null,
      metadata: over.metadata ?? {},
      customer: { customer_id: 'cus_1', email: 'buyer@example.com', name: 'Buyer' },
    };
  }

  async function pendingSub(target: TestApp, planSlug: string, checkoutId: string) {
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId: target.id, slug: planSlug } } });
    const endUser = await prisma.endUser.create({ data: { applicationId: target.id, email: `${checkoutId}@example.com` } });
    return prisma.subscription.create({
      data: {
        applicationId: target.id,
        endUserId: endUser.id,
        planId: plan.id,
        provider: 'dodo',
        status: 'PENDING',
        metadata: { checkoutSessionId: checkoutId, ...(planSlug === 'pack' && { oneTime: true }) },
      },
    });
  }

  const statusOf = async (id: string) => (await prisma.subscription.findUniqueOrThrow({ where: { id } })).status;

  describe('one-time purchases', () => {
    it('completes the checkout its metadata names, at the exact price', async () => {
      const sub = await pendingSub(shop, 'pack', 'dodoco_one');
      const res = await deliver(shop, 'payment.succeeded', payment({ id: 'pay_one', metadata: stamp(shop, 'dodoco_one') }));
      expect(res.statusCode, res.body).toBe(200);
      expect(await statusOf(sub.id)).toBe('ACTIVE');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_one' } })).toMatchObject({
        amount: 1100,
        currency: 'USD',
        status: 'SUCCEEDED',
        verification: 'VERIFIED',
        subscriptionId: sub.id,
        provider: 'dodo',
      });
    });

    it('grants nothing for a payment below the price, as a Dodo discount code makes, and files it as unapplied', async () => {
      const sub = await pendingSub(shop, 'pack', 'dodoco_low');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_low', amount: 990, metadata: stamp(shop, 'dodoco_low') }));
      expect(await statusOf(sub.id)).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_low' }, include: { unapplied: true } });
      expect(paid).toMatchObject({ amount: 990, verification: 'UNVERIFIED', subscriptionId: null });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN' });
    });

    it('grants nothing for a payment in another currency, as adaptive currency makes', async () => {
      const sub = await pendingSub(shop, 'pack', 'dodoco_eur');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_eur', currency: 'EUR', metadata: stamp(shop, 'dodoco_eur') }));
      expect(await statusOf(sub.id)).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_eur' } })).toMatchObject({ verification: 'UNVERIFIED', subscriptionId: null });
    });

    it('grants nothing to another Application named in the metadata, even with a checkout id that exists there', async () => {
      const victim = await pendingSub(other, 'pack', 'dodoco_victim');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_cross', metadata: stamp(other, 'dodoco_victim') }));
      expect(await statusOf(victim.id)).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_cross' }, include: { unapplied: true } });
      expect(paid).toMatchObject({ applicationId: shop.id, subscriptionId: null });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN' });
    });

    it('grants nothing when the metadata carries a checkout id but no Application', async () => {
      const sub = await pendingSub(shop, 'pack', 'dodoco_noapp');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_noapp', metadata: { rekey_checkout: 'dodoco_noapp' } }));
      expect(await statusOf(sub.id)).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_noapp' } })).toMatchObject({ subscriptionId: null });
    });

    it('grants nothing when the metadata names this Application but carries no checkout id', async () => {
      const sub = await pendingSub(shop, 'pack', 'dodoco_half');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_half', metadata: { rekey_application_id: shop.id } }));
      expect(await statusOf(sub.id)).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_half' } })).toMatchObject({ subscriptionId: null });
    });

    it('files a payment with no Rekey metadata as unapplied, never matching the buyer by email', async () => {
      const sub = await pendingSub(shop, 'pack', 'buyer');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_bare' }));
      expect(await statusOf(sub.id)).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_bare' }, include: { unapplied: true } });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN', endUserId: null });
    });

    it('does not complete a subscription checkout with a one-time product paid under its metadata', async () => {
      const sub = await pendingSub(shop, 'monthly', 'dodoco_swap');
      // Two packs make the monthly price, so only the product tells them apart.
      const swapped = { ...payment({ id: 'pay_swap', amount: 1900, metadata: stamp(shop, 'dodoco_swap') }) };
      await deliver(shop, 'payment.succeeded', swapped);
      expect(await statusOf(sub.id)).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_swap' } })).toMatchObject({ verification: 'UNVERIFIED', subscriptionId: null });
    });

    it('does not complete a checkout with a payment for more than one unit', async () => {
      const sub = await pendingSub(shop, 'pack', 'dodoco_two');
      const two = { ...payment({ id: 'pay_two', amount: 1100, metadata: stamp(shop, 'dodoco_two') }), product_cart: [{ product_id: `pdt_pack_${shop.slug}`, quantity: 2 }] };
      await deliver(shop, 'payment.succeeded', two);
      expect(await statusOf(sub.id)).toBe('PENDING');
    });

    it('records a refund against the payment it names, once', async () => {
      await pendingSub(shop, 'pack', 'dodoco_refund');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_refund', metadata: stamp(shop, 'dodoco_refund') }));
      const refund = { payload_type: 'Refund', refund_id: 'ref_1', payment_id: 'pay_refund', amount: 1100, currency: 'USD', status: 'succeeded', is_partial: false };
      expect((await deliver(shop, 'refund.succeeded', refund)).statusCode).toBe(200);
      expect((await deliver(shop, 'refund.succeeded', refund)).statusCode).toBe(200);
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_refund' } });
      expect(paid).toMatchObject({ refundedAmount: 1100, status: 'REFUNDED' });
      expect(await prisma.refund.findMany({ where: { paymentId: paid.id } })).toEqual([
        expect.objectContaining({ providerRefundId: 'ref_1', amount: 1100, status: 'SUCCEEDED' }),
      ]);
    });
  });

  describe('subscriptions', () => {
    const monthlyProduct = () => `pdt_monthly_${shop.slug}`;

    async function activate(checkoutId: string, subscriptionId: string) {
      const sub = await pendingSub(shop, 'monthly', checkoutId);
      const first = payment({ id: `pay_${checkoutId}`, amount: 1900, subscriptionId, chargeType: 'new', productId: monthlyProduct(), metadata: stamp(shop, checkoutId) });
      const res = await deliver(shop, 'payment.succeeded', first);
      expect(res.statusCode, res.body).toBe(200);
      return sub;
    }

    it('records a lost dispute as a chargeback once, takes the referral commission back and puts the referral in review', async () => {
      const program = await prisma.referralProgram.create({
        data: { applicationId: shop.id, key: 'partners', name: 'Partners', commissionKind: 'PERCENT', basisPoints: 2000, appliesTo: 'RECURRING' },
      });
      const partnerUser = await prisma.endUser.create({ data: { applicationId: shop.id, email: 'partner@example.com' } });
      const partner = await prisma.referralPartner.create({ data: { applicationId: shop.id, programId: program.id, endUserId: partnerUser.id, status: 'APPROVED' } });
      await prisma.referralCode.create({ data: { applicationId: shop.id, partnerId: partner.id, code: 'dodofriend' } });
      const sub = await pendingSub(shop, 'monthly', 'dodoco_dispute');
      await attributeReferee(prisma, { applicationId: shop.id, refereeEndUserId: sub.endUserId, code: 'dodofriend', source: 'API' });
      const first = payment({ id: 'pay_disputed', amount: 1900, subscriptionId: 'sub_dispute', chargeType: 'new', productId: monthlyProduct(), metadata: stamp(shop, 'dodoco_dispute') });
      expect((await deliver(shop, 'payment.succeeded', first)).statusCode).toBe(200);
      const balance = async () => (await prisma.commissionEntry.aggregate({ where: { partnerId: partner.id }, _sum: { amount: true } }))._sum.amount ?? 0;
      expect(await balance()).toBe(380);

      const dispute = { payload_type: 'Dispute', dispute_id: 'dsp_1', payment_id: 'pay_disputed', amount: '1900', currency: 'USD', dispute_status: 'dispute_lost', dispute_stage: 'dispute' };
      expect((await deliver(shop, 'dispute.lost', dispute)).statusCode).toBe(200);
      expect((await deliver(shop, 'dispute.lost', dispute)).statusCode).toBe(200);

      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_disputed' } });
      expect(paid).toMatchObject({ refundedAmount: 1900, status: 'REFUNDED' });
      expect(await prisma.refund.findMany({ where: { paymentId: paid.id } })).toEqual([
        expect.objectContaining({ providerRefundId: 'dispute:dsp_1', amount: 1900, status: 'SUCCEEDED' }),
      ]);
      expect(await balance()).toBe(0);
      expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: sub.endUserId } })).toMatchObject({
        status: 'IN_REVIEW',
        reason: 'chargeback',
      });
    });

    it('records nothing for a dispute the merchant won', async () => {
      await activate('dodoco_won', 'sub_won');
      const dispute = { payload_type: 'Dispute', dispute_id: 'dsp_won', payment_id: 'pay_dodoco_won', amount: '1900', currency: 'USD', dispute_status: 'dispute_won' };
      expect((await deliver(shop, 'dispute.won', dispute)).statusCode).toBe(200);
      expect(await prisma.refund.count()).toBe(0);
    });

    it('activates on the first payment, takes the period from the subscription, renews, schedules, unschedules and cancels', async () => {
      const sub = await activate('dodoco_sub', 'sub_1');
      expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'ACTIVE', providerSubId: 'sub_1' });

      await deliver(shop, 'subscription.active', subscription({ id: 'sub_1', status: 'active', metadata: stamp(shop, 'dodoco_sub'), nextBilling: '2099-01-01T00:00:00Z' }));
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).currentPeriodEnd?.toISOString()).toBe('2099-01-01T00:00:00.000Z');

      const renewal = payment({ id: 'pay_renew', amount: 1900, subscriptionId: 'sub_1', chargeType: 'renewal', productId: monthlyProduct(), metadata: stamp(shop, 'dodoco_sub') });
      await deliver(shop, 'payment.succeeded', renewal);
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_renew' } })).toMatchObject({ verification: 'VERIFIED', subscriptionId: sub.id });

      await deliver(shop, 'subscription.updated', subscription({ id: 'sub_1', status: 'active', nextBilling: '2099-02-01T00:00:00Z', cancelAtNext: true }));
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).cancelAt?.toISOString()).toBe('2099-02-01T00:00:00.000Z');

      await deliver(shop, 'subscription.updated', subscription({ id: 'sub_1', status: 'active', nextBilling: '2099-02-01T00:00:00Z', cancelAtNext: false }));
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).cancelAt).toBeNull();

      await deliver(shop, 'subscription.cancelled', subscription({ id: 'sub_1', status: 'cancelled' }));
      expect(await statusOf(sub.id)).toBe('CANCELED');
    });

    it('keeps the paid period of a cancellation scheduled for the period end', async () => {
      const sub = await activate('dodoco_end', 'sub_end');
      await deliver(shop, 'subscription.updated', subscription({ id: 'sub_end', status: 'active', cancelAtNext: true }));
      await deliver(shop, 'subscription.cancelled', subscription({ id: 'sub_end', status: 'cancelled' }));
      expect(await statusOf(sub.id)).toBe('ACTIVE');
    });

    it('does not activate on a first payment below the price', async () => {
      const sub = await pendingSub(shop, 'monthly', 'dodoco_cheap');
      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_cheap', amount: 1000, subscriptionId: 'sub_cheap', chargeType: 'new', productId: monthlyProduct(), metadata: stamp(shop, 'dodoco_cheap') }));
      expect(await statusOf(sub.id)).toBe('PENDING');
    });

    it('does not activate on subscription.active alone, before any payment', async () => {
      const sub = await pendingSub(shop, 'monthly', 'dodoco_nopay');
      const res = await deliver(shop, 'subscription.active', subscription({ id: 'sub_nopay', status: 'active', metadata: stamp(shop, 'dodoco_nopay') }));
      expect(res.statusCode).toBe(500);
      expect(await statusOf(sub.id)).toBe('PENDING');
    });

    it('holds a cancellation that arrives before the first payment, and applies it on redelivery', async () => {
      const sub = await pendingSub(shop, 'monthly', 'dodoco_early');
      const cancelled = subscription({ id: 'sub_early', status: 'cancelled', metadata: stamp(shop, 'dodoco_early') });
      const early = await deliver(shop, 'subscription.cancelled', cancelled, 'msg_early_cancel');
      expect(early.statusCode).toBe(500);

      await deliver(shop, 'payment.succeeded', payment({ id: 'pay_early', amount: 1900, subscriptionId: 'sub_early', chargeType: 'new', productId: monthlyProduct(), metadata: stamp(shop, 'dodoco_early') }));
      expect(await statusOf(sub.id)).toBe('ACTIVE');

      const redelivered = await deliver(shop, 'subscription.cancelled', cancelled, 'msg_early_cancel');
      expect(redelivered.statusCode, redelivered.body).toBe(200);
      expect(await statusOf(sub.id)).toBe('CANCELED');
    });

    it('does not reopen a cancelled subscription on a late subscription.active', async () => {
      const sub = await activate('dodoco_late', 'sub_late');
      await deliver(shop, 'subscription.cancelled', subscription({ id: 'sub_late', status: 'cancelled' }));
      await deliver(shop, 'subscription.active', subscription({ id: 'sub_late', status: 'active', metadata: stamp(shop, 'dodoco_late') }));
      expect(await statusOf(sub.id)).toBe('CANCELED');
    });

    it('refills once per renewal payment, whether the payment or the new billing date arrives first', async () => {
      const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId: shop.id, slug: 'monthly' } } });
      await prisma.planEntitlement.create({ data: { planId: plan.id, kind: 'CREDIT', key: '', quantity: 100 } });
      const sub = await activate('dodoco_refill', 'sub_refill');
      const balance = async () => (await prisma.creditLedger.aggregate({ where: { endUserId: sub.endUserId }, _sum: { delta: true } }))._sum.delta;
      const renewed = (nextBilling: string) => subscription({ id: 'sub_refill', status: 'active', metadata: stamp(shop, 'dodoco_refill'), nextBilling });
      const renewal = (id: string) => payment({ id, amount: 1900, subscriptionId: 'sub_refill', chargeType: 'renewal', productId: monthlyProduct() });
      await deliver(shop, 'subscription.active', renewed('2099-01-01T00:00:00Z'));
      expect(await balance()).toBe(100);

      await deliver(shop, 'subscription.renewed', renewed('2099-02-01T00:00:00Z'));
      await deliver(shop, 'payment.succeeded', renewal('pay_r1'));
      expect(await balance()).toBe(200);

      await deliver(shop, 'payment.succeeded', renewal('pay_r2'));
      await deliver(shop, 'subscription.renewed', renewed('2099-03-01T00:00:00Z'));
      expect(await balance()).toBe(300);

      await deliver(shop, 'payment.succeeded', renewal('pay_r2'));
      expect(await balance()).toBe(300);
    });

    it('ignores a retried on_hold and payment.failed older than the recovery', async () => {
      const sub = await activate('dodoco_retry', 'sub_retry');
      const failedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const recoveredAt = new Date(Date.now() - 60 * 60 * 1000);
      const onHold = subscription({ id: 'sub_retry', status: 'on_hold' });
      const failed = { ...payment({ id: 'pay_fail_1', amount: 1900, subscriptionId: 'sub_retry', chargeType: 'renewal', productId: monthlyProduct() }), status: 'failed' };
      await deliver(shop, 'subscription.on_hold', onHold, undefined, failedAt);
      await deliver(shop, 'payment.failed', failed, undefined, failedAt);
      expect(await statusOf(sub.id)).toBe('PAST_DUE');
      await deliver(shop, 'subscription.active', subscription({ id: 'sub_retry', status: 'active' }), undefined, recoveredAt);
      expect(await statusOf(sub.id)).toBe('ACTIVE');

      await deliver(shop, 'subscription.on_hold', onHold, undefined, failedAt);
      await deliver(shop, 'payment.failed', { ...failed, payment_id: 'pay_fail_2' }, undefined, failedAt);
      expect(await statusOf(sub.id)).toBe('ACTIVE');
      expect(await prisma.dunningCase.findMany({ where: { subscriptionId: sub.id, status: 'OPEN' } })).toEqual([]);
    });

    it('ends active when older holds and failures race a newer recovery', async () => {
      const sub = await activate('dodoco_race', 'sub_race');
      const minute = 60 * 1000;
      for (let round = 0; round < 3; round += 1) {
        const older = new Date(Date.now() - (60 - round * 10) * minute);
        const newer = new Date(older.getTime() + 5 * minute);
        const failure = (n: number) => ({
          ...payment({ id: `pay_race_${round}_${n}`, amount: 1900, subscriptionId: 'sub_race', chargeType: 'renewal', productId: monthlyProduct() }),
          status: 'failed',
        });
        const results = await Promise.all([
          deliver(shop, 'subscription.active', subscription({ id: 'sub_race', status: 'active' }), undefined, newer),
          ...[0, 1, 2, 3].map(() => deliver(shop, 'subscription.on_hold', subscription({ id: 'sub_race', status: 'on_hold' }), undefined, older)),
          ...[0, 1, 2, 3].map((n) => deliver(shop, 'payment.failed', failure(n), undefined, older)),
        ]);
        for (const res of results) expect(res.statusCode, res.body).toBe(200);
        expect(await statusOf(sub.id)).toBe('ACTIVE');
      }
    });

    it('stops holding a subscription event for a checkout no payment linked once it is a day old', async () => {
      const sub = await pendingSub(shop, 'monthly', 'dodoco_stale');
      const dayOld = new Date(Date.now() - 25 * 60 * 60 * 1000);
      const res = await deliver(shop, 'subscription.active', subscription({ id: 'sub_stale', status: 'active', metadata: stamp(shop, 'dodoco_stale') }), undefined, dayOld);
      expect(res.statusCode, res.body).toBe(200);
      expect(await statusOf(sub.id)).toBe('PENDING');
    });

    it('moves to past due on hold and back to active when it recovers', async () => {
      const sub = await activate('dodoco_hold', 'sub_hold');
      await deliver(shop, 'subscription.on_hold', subscription({ id: 'sub_hold', status: 'on_hold' }));
      expect(await statusOf(sub.id)).toBe('PAST_DUE');
      await deliver(shop, 'subscription.renewed', subscription({ id: 'sub_hold', status: 'active' }));
      expect(await statusOf(sub.id)).toBe('ACTIVE');
    });

    it('does not complete a checkout over a subscription paused between the first read and the locked write', async () => {
      const sub = await pendingSub(shop, 'monthly', 'dodoco_late');
      // The row is paused after the applier's first read, at the moment it
      // opens the transaction, so only the guard on the locked row can see it.
      const original = prisma.$transaction.bind(prisma);
      let paused = false;
      prisma.$transaction = (async (...args: Parameters<typeof prisma.$transaction>) => {
        if (!paused && new Error().stack?.includes('apply-checkout')) {
          paused = true;
          await prisma.subscription.update({ where: { id: sub.id }, data: { providerSubId: 'sub_paused_meanwhile' } });
        }
        return (original as (...a: unknown[]) => unknown)(...args);
      }) as typeof prisma.$transaction;
      try {
        const late = payment({ id: 'pay_late', amount: 1900, subscriptionId: 'sub_late', chargeType: 'new', productId: monthlyProduct(), metadata: stamp(shop, 'dodoco_late') });
        expect((await deliver(shop, 'payment.succeeded', late)).statusCode).toBe(200);
      } finally {
        prisma.$transaction = original as typeof prisma.$transaction;
      }
      expect(paused).toBe(true);
      expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'PENDING', providerSubId: 'sub_paused_meanwhile' });
    });

    it('ends access while the buyer has paused at Dodo, keeps the paused subscription through a second checkout, and restores it on resume', async () => {
      const sub = await activate('dodoco_pause', 'sub_pause');
      await deliver(shop, 'subscription.paused', subscription({ id: 'sub_pause', status: 'paused', metadata: stamp(shop, 'dodoco_pause') }));
      expect(await statusOf(sub.id)).toBe('PENDING');

      // A second checkout on the same row, paid at Dodo as a new subscription.
      await prisma.subscription.update({ where: { id: sub.id }, data: { metadata: { checkoutSessionId: 'dodoco_again' } } });
      const again = payment({ id: 'pay_again', amount: 1900, subscriptionId: 'sub_again', chargeType: 'new', productId: monthlyProduct(), metadata: stamp(shop, 'dodoco_again') });
      expect((await deliver(shop, 'payment.succeeded', again)).statusCode).toBe(200);
      expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'PENDING', providerSubId: 'sub_pause' });

      await deliver(shop, 'subscription.active', subscription({ id: 'sub_pause', status: 'active', metadata: stamp(shop, 'dodoco_pause') }));
      expect(await statusOf(sub.id)).toBe('ACTIVE');
      const renewal = payment({ id: 'pay_pause_renew', amount: 1900, subscriptionId: 'sub_pause', chargeType: 'renewal', productId: monthlyProduct() });
      await deliver(shop, 'payment.succeeded', renewal);
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_pause_renew' } })).toMatchObject({ verification: 'VERIFIED', subscriptionId: sub.id });
    });

    it('grants nothing for a renewal after a plan change made at Dodo, whose product Rekey never registered for this plan', async () => {
      const sub = await activate('dodoco_change', 'sub_change');
      await deliver(shop, 'subscription.plan_changed', subscription({ id: 'sub_change', status: 'active' }));
      expect(await statusOf(sub.id)).toBe('ACTIVE');
      const charge = payment({ id: 'pay_other_product', amount: 1900, subscriptionId: 'sub_change', chargeType: 'renewal', productId: 'pdt_elsewhere' });
      await deliver(shop, 'payment.succeeded', charge);
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'pay_other_product' } })).toMatchObject({ verification: 'UNVERIFIED', subscriptionId: null });
    });

    it('ignores a subscription event whose metadata names another Application', async () => {
      const sub = await activate('dodoco_scope', 'sub_scope');
      await deliver(shop, 'subscription.cancelled', subscription({ id: 'sub_scope', status: 'cancelled', metadata: stamp(other, 'dodoco_scope') }));
      expect(await statusOf(sub.id)).toBe('ACTIVE');
    });
  });
});
