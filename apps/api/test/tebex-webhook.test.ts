/**
 * Tebex webhooks through the generic route: the signature over the raw body,
 * the source-address check, the validation handshake, and what a payment is
 * allowed to grant. Payloads start from the examples in Tebex's webhook
 * documentation (test/fixtures/tebex). Nothing here calls Tebex.
 */

import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { refundsService } from '../src/modules/billing/refunds.service.js';
import { plansService } from '../src/modules/plans/plans.service.js';

const ADMIN_KEY = process.env.SUPER_ADMIN_KEY!;
const TEBEX_ADDRESS = '18.209.80.3';
const PRIVATE_KEY = 'tebex_private_ci';
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/tebex/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;

interface TestApp {
  id: string;
  slug: string;
  secret: string;
}

function sign(raw: string, secret: string): string {
  return createHmac('sha256', secret).update(createHash('sha256').update(raw).digest('hex')).digest('hex');
}

describe('Tebex webhooks', () => {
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
  afterEach(() => {
    vi.restoreAllMocks();
  });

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
    const secret = `tebex_whsec_${slug}`;
    await billingCredentialsService.upsertCredentials(
      created.id,
      'tebex',
      { projectId: '1000001', privateKey: PRIVATE_KEY, publicToken: 'abcd-ci', webhookSecret: secret },
      { enabled: true, mode: 'test' },
    );
    const price = { currency: 'GBP', amount: 1100 };
    await plansService.create({ applicationId: created.id, slug: 'pack', name: 'Pack', price, kind: 'CREDIT', creditsAmount: 10 });
    await plansService.create({ applicationId: created.id, slug: 'monthly', name: 'Monthly', price, interval: 'MONTH' });
    return { id: created.id, slug, secret };
  }

  beforeEach(async () => {
    shop = await createApp('tebex-shop');
    other = await createApp('tebex-other');
  });

  function deliver(
    target: TestApp,
    body: unknown,
    opts: { raw?: string; signature?: string | null; remoteAddress?: string; headers?: Record<string, string> } = {},
  ) {
    const raw = opts.raw ?? JSON.stringify(body);
    const signature = opts.signature === undefined ? sign(raw, target.secret) : opts.signature;
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/tebex/${target.slug}`,
      remoteAddress: opts.remoteAddress ?? TEBEX_ADDRESS,
      headers: { 'content-type': 'application/json', ...(signature !== null && { 'x-signature': signature }), ...opts.headers },
      payload: raw,
    });
  }

  function payment(over: { txn: string; amount?: number; custom?: unknown; reference?: string | null; discounted?: boolean }): Record<string, unknown> {
    const base = fixture('payment-subject');
    const product = (base.products as Array<Record<string, unknown>>)[0]!;
    return {
      ...base,
      transaction_id: over.txn,
      status: { id: 1, description: 'Complete' },
      recurring_payment_reference: over.reference ?? null,
      products: [{ ...product, paid_price: { amount: over.amount ?? 11, currency: 'GBP' }, custom: over.custom ?? null }],
      ...(over.discounted !== true && { coupons: [], gift_cards: [] }),
    };
  }

  /** What Rekey puts in a package's custom data: the checkout, and its proof keyed with the store's private key. */
  function stamp(target: TestApp, checkoutId: string, privateKey = PRIVATE_KEY): Record<string, string> {
    const proof = createHmac('sha256', privateKey).update(`rekey-tebex-checkout:${checkoutId}`).digest('hex');
    return { rekey_checkout: checkoutId, rekey_application_id: target.id, rekey_end_user_id: 'x', rekey_plan_id: 'y', rekey_proof: proof };
  }

  async function pendingSub(target: TestApp, planSlug: string, checkoutId: string, email = `${checkoutId}@example.com`) {
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId: target.id, slug: planSlug } } });
    const endUser = await prisma.endUser.create({ data: { applicationId: target.id, email } });
    return prisma.subscription.create({
      data: {
        applicationId: target.id,
        endUserId: endUser.id,
        planId: plan.id,
        provider: 'tebex',
        status: 'PENDING',
        metadata: { checkoutSessionId: checkoutId, ...(planSlug === 'pack' && { oneTime: true }) },
      },
    });
  }

  describe('signature and sender', () => {
    it('refuses a delivery with no X-Signature', async () => {
      const res = await deliver(shop, fixture('validation-webhook'), { signature: null });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_MISSING');
    });

    it('refuses a body changed after signing', async () => {
      const raw = JSON.stringify({ id: 'evt-a', type: 'payment.completed', subject: payment({ txn: 'tbx-a' }) });
      const res = await deliver(shop, null, { raw: raw.replace('tbx-a', 'tbx-b'), signature: sign(raw, shop.secret) });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });

    it('refuses a signature made with another Application\'s secret', async () => {
      const raw = JSON.stringify(fixture('validation-webhook'));
      const res = await deliver(shop, null, { raw, signature: sign(raw, other.secret) });
      expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });

    it('verifies over the raw bytes, not a re-serialised body', async () => {
      const raw = '{ "id" : "2c116b11-1110-91e0-b266-b792c8da5f11",\n  "type": "validation.webhook", "date": "2021-08-24T12:21:47+00:00", "subject": {"note": "café"} }';
      const res = await deliver(shop, null, { raw });
      expect(res.statusCode, res.body).toBe(200);
    });

    it('refuses a correctly signed delivery from an address Tebex does not send from', async () => {
      const res = await deliver(shop, fixture('validation-webhook'), { remoteAddress: '203.0.113.9' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('WEBHOOK_SOURCE_ADDRESS_REFUSED');
    });

    it('accepts both documented addresses', async () => {
      for (const remoteAddress of ['18.209.80.3', '54.87.231.232']) {
        const res = await deliver(shop, { ...fixture('validation-webhook'), id: `v-${remoteAddress}` }, { remoteAddress });
        expect(res.statusCode, res.body).toBe(200);
      }
    });

    it('leaves the address to the signature when a private peer forwards no address, as a proxy without X-Forwarded-For does', async () => {
      const res = await deliver(shop, fixture('validation-webhook'), { remoteAddress: '172.18.0.4' });
      expect(res.statusCode, res.body).toBe(200);
    });

    it('leaves the address to the signature when the sender is behind a proxy Rekey cannot identify', async () => {
      const res = await deliver(shop, fixture('validation-webhook'), {
        remoteAddress: '10.0.0.5',
        headers: { 'x-forwarded-for': '203.0.113.9' },
      });
      expect(res.statusCode, res.body).toBe(200);
    });
  });

  describe('validation handshake', () => {
    it('answers with exactly the event id, on first delivery and on a repeat', async () => {
      const event = fixture('validation-webhook');
      for (let i = 0; i < 2; i += 1) {
        const res = await deliver(shop, event);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ id: '2c116b11-1110-91e0-b266-b792c8da5f11' });
      }
    });

    it('leaves the acknowledgement of other providers unchanged', async () => {
      const secret = 'rzp_whsec_unchanged';
      await billingCredentialsService.upsertCredentials(
        shop.id,
        'razorpay',
        { keyId: 'rzp_test_ci', keySecret: 'secret_ci', webhookSecret: secret },
        { enabled: true, mode: 'test' },
      );
      const raw = JSON.stringify({ event: 'subscription.pending', payload: {} });
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/webhooks/billing/razorpay/${shop.slug}`,
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex'),
          'x-razorpay-event-id': 'evt_rzp_ack',
        },
        payload: raw,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ received: true, processed: true, eventId: expect.any(String) });
      expect(res.json()).not.toHaveProperty('id');
    });
  });

  describe('one-time purchases', () => {
    it('completes the checkout its custom data names, at the documented amount', async () => {
      const sub = await pendingSub(shop, 'pack', 'tbxco_one');
      const res = await deliver(shop, { id: 'evt-one', type: 'payment.completed', subject: payment({ txn: 'tbx-one', custom: stamp(shop, 'tbxco_one') }) });
      expect(res.statusCode, res.body).toBe(200);
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('ACTIVE');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-one' } });
      expect(paid).toMatchObject({ amount: 1100, currency: 'GBP', status: 'SUCCEEDED', subscriptionId: sub.id, provider: 'tebex' });
    });

    it('grants nothing for a payment below the price, and files it as unapplied', async () => {
      const sub = await pendingSub(shop, 'pack', 'tbxco_low');
      await deliver(shop, { id: 'evt-low', type: 'payment.completed', subject: payment({ txn: 'tbx-low', amount: 9.9, custom: stamp(shop, 'tbxco_low') }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-low' }, include: { unapplied: true } });
      expect(paid).toMatchObject({ amount: 990, verification: 'UNVERIFIED', subscriptionId: null });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN' });
    });

    it('refuses a partial refund before calling Tebex', async () => {
      await pendingSub(shop, 'pack', 'tbxco_refund');
      await deliver(shop, { id: 'evt-refund', type: 'payment.completed', subject: payment({ txn: 'tbx-refund', custom: stamp(shop, 'tbxco_refund') }) });
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-refund', verification: 'VERIFIED' } });
      const toTebex = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Tebex must not be called'));
      const application = await prisma.application.findUniqueOrThrow({ where: { id: shop.id } });
      const refused = await refundsService.issue({ application, paymentId: paid.id, amount: 500, actorId: 'op_ci' }).catch((e: unknown) => e);
      expect(refused).toMatchObject({ code: 'BILLING_REFUND_PARTIAL_UNSUPPORTED' });
      expect(toTebex).not.toHaveBeenCalled();
    });

    it('records a replayed event once', async () => {
      await pendingSub(shop, 'pack', 'tbxco_replay');
      const event = { id: 'evt-replay', type: 'payment.completed', subject: payment({ txn: 'tbx-replay', custom: stamp(shop, 'tbxco_replay') }) };
      await deliver(shop, event);
      const again = await deliver(shop, event);
      expect(again.json()).toMatchObject({ received: true, processed: false, reason: 'duplicate' });
      expect(await prisma.payment.count({ where: { providerPaymentId: 'tbx-replay' } })).toBe(1);
    });

    it('files a payment with no Rekey custom data as unapplied, never matching the buyer by email', async () => {
      const sub = await pendingSub(shop, 'pack', 'tbxco_email', 'test@test.com');
      await deliver(shop, { id: 'evt-bare', type: 'payment.completed', subject: payment({ txn: 'tbx-bare' }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-bare' }, include: { unapplied: true } });
      expect(paid).toMatchObject({ amount: 1100, currency: 'GBP', verification: 'UNVERIFIED', subscriptionId: null });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN', endUserId: null });
    });

    it('grants nothing for a payment that used a coupon or gift card, even at the full price', async () => {
      const sub = await pendingSub(shop, 'pack', 'tbxco_coupon');
      await deliver(shop, { id: 'evt-coupon', type: 'payment.completed', subject: payment({ txn: 'tbx-coupon', custom: stamp(shop, 'tbxco_coupon'), discounted: true }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-coupon' }, include: { unapplied: true } });
      expect(paid).toMatchObject({ amount: 1100, verification: 'UNVERIFIED', subscriptionId: null });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN' });
    });

    it('grants nothing when a product carries half a Rekey stamp naming another checkout', async () => {
      const sub = await pendingSub(shop, 'pack', 'tbxco_half');
      const subject = { ...payment({ txn: 'tbx-half', custom: { rekey_checkout: 'tbxco_elsewhere' } }), custom: stamp(shop, 'tbxco_half') };
      await deliver(shop, { id: 'evt-half', type: 'payment.completed', subject });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-half' } })).toMatchObject({ subscriptionId: null });
    });

    async function mapPack(target: TestApp, packageId: number): Promise<void> {
      await prisma.plan.update({
        where: { applicationId_slug: { applicationId: target.id, slug: 'pack' } },
        data: { metadata: { tebex: { packageId } } },
      });
    }

    it('completes the checkout of a plan mapped to a package when the payment is for that package', async () => {
      await mapPack(shop, 4);
      const sub = await pendingSub(shop, 'pack', 'tbxco_mapped');
      await deliver(shop, { id: 'evt-mapped', type: 'payment.completed', subject: payment({ txn: 'tbx-mapped', custom: stamp(shop, 'tbxco_mapped') }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('ACTIVE');
    });

    // The basket of a mapped package is a Headless API basket, which anyone holding its ident can edit.
    it('grants nothing when the basket held another package of the same price instead of the mapped one', async () => {
      await mapPack(shop, 7);
      const sub = await pendingSub(shop, 'pack', 'tbxco_swapped');
      const res = await deliver(shop, { id: 'evt-swapped', type: 'payment.completed', subject: payment({ txn: 'tbx-swapped', custom: stamp(shop, 'tbxco_swapped') }) });
      expect(res.statusCode, res.body).toBe(200);
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-swapped' }, include: { unapplied: true } });
      expect(paid).toMatchObject({ amount: 1100, verification: 'UNVERIFIED' });
      expect(paid.unapplied).toMatchObject({ status: 'OPEN' });
      expect(await prisma.creditBalance.count({ where: { applicationId: shop.id } })).toBe(0);
    });

    it('grants nothing when the basket held the mapped package and a second line priced 0', async () => {
      await mapPack(shop, 4);
      const sub = await pendingSub(shop, 'pack', 'tbxco_extra');
      const subject = payment({ txn: 'tbx-extra', custom: stamp(shop, 'tbxco_extra') });
      const [line] = subject.products as Array<Record<string, unknown>>;
      subject.products = [line, { ...line, id: 9, name: 'Free extra', paid_price: { amount: 0, currency: 'GBP' } }];
      await deliver(shop, { id: 'evt-extra', type: 'payment.completed', subject });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-extra' } })).toMatchObject({ amount: 1100, verification: 'UNVERIFIED' });
    });

    it('grants nothing when the mapped package was swapped for a recurring package of the same price', async () => {
      await mapPack(shop, 7);
      const sub = await pendingSub(shop, 'pack', 'tbxco_recurring_swap');
      const initial = payment({ txn: 'tbx-recurring-swap', reference: 'tbx-r-swap', custom: stamp(shop, 'tbxco_recurring_swap') });
      const subject = {
        ...fixture('recurring-payment-subject'),
        reference: 'tbx-r-swap',
        status: { id: 2, description: 'Active' },
        cancelled_at: null,
        cancel_reason: null,
        initial_payment: initial,
        last_payment: initial,
      };
      const res = await deliver(shop, { id: 'evt-recurring-swap', type: 'recurring-payment.started', subject });
      expect(res.statusCode, res.body).toBe(200);
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-recurring-swap' } })).toMatchObject({ verification: 'UNVERIFIED' });
      expect(await prisma.creditBalance.count({ where: { applicationId: shop.id } })).toBe(0);
    });

    // Anyone can open a Headless basket with the store's public token and write
    // Rekey's checkout id into its custom data; only the proof needs the private key.
    it('grants nothing for a basket that copies the checkout id without its proof', async () => {
      const sub = await pendingSub(shop, 'monthly', 'tbxco_forged');
      const { rekey_proof: _proof, ...copied } = stamp(shop, 'tbxco_forged');
      for (const [n, custom] of [copied, stamp(shop, 'tbxco_forged', 'guessed-key'), { ...copied, rekey_proof: '' }].entries()) {
        const res = await deliver(shop, { id: `evt-forged-${n}`, type: 'payment.completed', subject: { ...payment({ txn: `tbx-forged-${n}`, custom }), custom: copied } });
        expect(res.statusCode, res.body).toBe(200);
        expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: `tbx-forged-${n}` } })).toMatchObject({ verification: 'UNVERIFIED', subscriptionId: null });
      }
      const start = payment({ txn: 'tbx-forged-start', reference: 'tbx-r-forged', custom: copied });
      const subject = { ...fixture('recurring-payment-subject'), reference: 'tbx-r-forged', status: { id: 2 }, initial_payment: start, last_payment: start };
      await deliver(shop, { id: 'evt-forged-start', type: 'recurring-payment.started', subject });
      expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'PENDING', providerSubId: null });
    });

    it('records a lost dispute as a chargeback once, beside a payment.refunded with status Chargeback', async () => {
      await pendingSub(shop, 'pack', 'tbxco_dispute');
      const paid = payment({ txn: 'tbx-dispute', custom: stamp(shop, 'tbxco_dispute') });
      await deliver(shop, { id: 'evt-dispute-paid', type: 'payment.completed', subject: paid });
      await deliver(shop, { id: 'evt-dispute-open', type: 'payment.dispute.opened', subject: paid });
      const row = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-dispute' } });
      expect(row).toMatchObject({ status: 'SUCCEEDED', refundedAmount: 0 });
      const lost = await deliver(shop, { id: 'evt-dispute-lost', type: 'payment.dispute.lost', subject: paid });
      expect(lost.statusCode, lost.body).toBe(200);
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: 'REFUNDED', refundedAmount: 1100 });
      await deliver(shop, { id: 'evt-dispute-refunded', type: 'payment.refunded', subject: { ...paid, status: { id: 3, description: 'Chargeback' } } });
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: 'REFUNDED', refundedAmount: 1100 });
      expect(await prisma.refund.findMany({ where: { paymentId: row.id } })).toEqual([
        expect.objectContaining({ providerRefundId: 'tbx-dispute:refund', amount: 1100, status: 'SUCCEEDED' }),
      ]);
    });

    it('grants nothing to another Application named in the custom data', async () => {
      const victim = await pendingSub(other, 'pack', 'tbxco_victim');
      await deliver(shop, { id: 'evt-cross', type: 'payment.completed', subject: payment({ txn: 'tbx-cross', custom: stamp(other, 'tbxco_victim') }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: victim.id } })).status).toBe('PENDING');
      const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-cross' } });
      expect(paid.applicationId).toBe(shop.id);
      expect(paid.subscriptionId).toBeNull();
    });
  });

  it('grants nothing when the custom data names another Application, even beside a checkout id that exists here', async () => {
    const sub = await pendingSub(shop, 'pack', 'tbxco_mixed');
    const custom = { ...stamp(shop, 'tbxco_mixed'), rekey_application_id: other.id };
    await deliver(shop, { id: 'evt-mixed', type: 'payment.completed', subject: payment({ txn: 'tbx-mixed', custom }) });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
    const paid = await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-mixed' }, include: { unapplied: true } });
    expect(paid.unapplied).toMatchObject({ status: 'OPEN' });
  });

  describe('subscriptions', () => {
    function recurring(over: { initial: Record<string, unknown>; last?: Record<string, unknown>; status?: number }): Record<string, unknown> {
      return {
        ...fixture('recurring-payment-subject'),
        reference: 'tbx-r-shop',
        status: { id: over.status ?? 2, description: 'Active' },
        cancelled_at: null,
        cancel_reason: null,
        initial_payment: over.initial,
        last_payment: over.last ?? over.initial,
      };
    }

    it('activates on recurring-payment.started, renews, schedules and ends', async () => {
      const sub = await pendingSub(shop, 'monthly', 'tbxco_sub');
      const initial = payment({ txn: 'tbx-first', reference: 'tbx-r-shop', custom: stamp(shop, 'tbxco_sub') });

      const completed = await deliver(shop, { id: 'evt-pc', type: 'payment.completed', subject: initial });
      expect(completed.statusCode).toBe(200);
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');

      await deliver(shop, { id: 'evt-start', type: 'recurring-payment.started', subject: recurring({ initial }) });
      const started = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
      expect(started).toMatchObject({ status: 'ACTIVE', providerSubId: 'tbx-r-shop' });
      expect(started.currentPeriodEnd?.toISOString()).toBe('2021-09-23T11:34:13.000Z');

      const renewal = payment({ txn: 'tbx-second', reference: 'tbx-r-shop' });
      await deliver(shop, { id: 'evt-renew', type: 'recurring-payment.renewed', subject: { ...recurring({ initial, last: renewal }), next_payment_at: '2021-10-23T11:34:13.000000Z' } });
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-second' } })).toMatchObject({ subscriptionId: sub.id, amount: 1100 });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).currentPeriodEnd?.toISOString()).toBe('2021-10-23T11:34:13.000Z');

      await deliver(shop, { id: 'evt-req', type: 'recurring-payment.cancellation.requested', subject: { ...recurring({ initial }), next_payment_at: '2099-01-01T00:00:00.000000Z' } });
      const scheduled = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
      expect(scheduled.status).toBe('ACTIVE');
      expect(scheduled.cancelAt?.toISOString()).toBe('2099-01-01T00:00:00.000Z');

      await deliver(shop, { id: 'evt-abort', type: 'recurring-payment.cancellation.aborted', subject: recurring({ initial }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).cancelAt).toBeNull();

      await deliver(shop, { id: 'evt-end', type: 'recurring-payment.ended', subject: recurring({ initial, status: 4 }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('CANCELED');
    });

    it('keeps the paid period of a cancellation Rekey scheduled when Tebex ends the recurring payment at once', async () => {
      const sub = await pendingSub(shop, 'monthly', 'tbxco_keep');
      const initial = payment({ txn: 'tbx-keep', reference: 'tbx-r-shop', custom: stamp(shop, 'tbxco_keep') });
      await deliver(shop, { id: 'evt-keep-start', type: 'recurring-payment.started', subject: recurring({ initial }) });
      const cancelAt = new Date(Date.now() + 20 * 86_400_000);
      await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAt } });
      await deliver(shop, { id: 'evt-keep-end', type: 'recurring-payment.ended', subject: recurring({ initial, status: 4 }) });
      expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'ACTIVE', cancelAt });
    });

    it('activates once when the first payment arrives as payment.completed without a reference, in either order', async () => {
      for (const order of ['completed-first', 'started-first'] as const) {
        const checkoutId = `tbxco_${order}`;
        const sub = await pendingSub(shop, 'monthly', checkoutId);
        const reference = `tbx-r-${order}`;
        const initial = payment({ txn: `tbx-${order}`, reference: null, custom: stamp(shop, checkoutId) });
        const completed = { id: `evt-pc-${order}`, type: 'payment.completed', subject: initial };
        const started = {
          id: `evt-st-${order}`,
          type: 'recurring-payment.started',
          subject: { ...recurring({ initial: { ...initial, recurring_payment_reference: reference } }), reference },
        };
        for (const event of order === 'completed-first' ? [completed, started] : [started, completed]) {
          expect((await deliver(shop, event)).statusCode).toBe(200);
        }
        expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'ACTIVE', providerSubId: reference });
        expect(await prisma.payment.count({ where: { providerPaymentId: `tbx-${order}` } })).toBe(1);
        expect(await prisma.billingEvent.count({ where: { subscriptionId: sub.id, type: 'subscription.activated' } })).toBe(1);
      }
    });

    it('does not activate on a first payment below the price', async () => {
      const sub = await pendingSub(shop, 'monthly', 'tbxco_cheap');
      const initial = payment({ txn: 'tbx-cheap', amount: 5, reference: 'tbx-r-shop', custom: stamp(shop, 'tbxco_cheap') });
      await deliver(shop, { id: 'evt-cheap', type: 'recurring-payment.started', subject: recurring({ initial }) });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PENDING');
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-cheap' } })).toMatchObject({ verification: 'UNVERIFIED', subscriptionId: null });
    });

    it('does not record a renewal below the price against the subscription', async () => {
      const sub = await pendingSub(shop, 'monthly', 'tbxco_renew_low');
      const initial = payment({ txn: 'tbx-rl-1', reference: 'tbx-r-shop', custom: stamp(shop, 'tbxco_renew_low') });
      await deliver(shop, { id: 'evt-rl-start', type: 'recurring-payment.started', subject: recurring({ initial }) });
      const cheap = payment({ txn: 'tbx-rl-2', amount: 1, reference: 'tbx-r-shop' });
      await deliver(shop, { id: 'evt-rl-renew', type: 'recurring-payment.renewed', subject: recurring({ initial, last: cheap }) });
      expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-rl-2' } })).toMatchObject({ verification: 'UNVERIFIED', subscriptionId: null });
      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('ACTIVE');
    });
  });
});
