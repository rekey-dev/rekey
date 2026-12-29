/**
 * A settled full refund of a one-time purchase ends what that payment bought:
 * the plan stops entitling, the licences it issued are revoked, and the
 * credits it granted are taken back, below zero if spent. It happens once,
 * whichever path records the refund, and only for that payment. A partial
 * refund, a chargeback and a refund of a recurring subscription's payment end
 * nothing.
 */

import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import Stripe from 'stripe';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashLicenseKey } from '../src/lib/license-keys.js';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import type { RefundPaymentInput, RefundPaymentResult } from '../src/modules/billing/providers/types.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { applyBillingEvent } from '../src/modules/billing/webhooks/apply.js';
import { webhookService } from '../src/modules/webhooks/webhook.service.js';
import { configureSandboxStripe } from './fakes/billing-credentials.js';
import { fakeStripe } from './fakes/billing-providers.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const WEBHOOK_SECRET = 'whsec_ci_only';
const EXTERNAL_SECRET = 'external-billing-signing-secret-for-tests-0123456789';
const PRICE = 4999;
const MONTHLY = 2000;

const stripe = new Stripe('sk_for_signing_only', { apiVersion: STRIPE_API_VERSION });
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

type RefundStub = (input: RefundPaymentInput) => Promise<RefundPaymentResult>;

interface Outcome {
  outcome: string;
  reason: string;
  subscriptionEnded: boolean;
  licencesRevoked: number;
  creditsTakenBack: number;
}

describe('a full refund ends the one-time purchase it paid for', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let appSlug: string;
  let operator: string;
  let liveKey: string;
  let userAccess: string;
  let endUserId: string;

  const auth = () => ({ authorization: `Bearer ${operator}` });
  const asUser = () => ({ authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess });

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    delete (fakeStripe as { refundPayment?: RefundStub }).refundPayment;
  });

  async function plan(payload: Record<string, unknown>, ...entitlements: Array<Record<string, unknown>>): Promise<void> {
    const created = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${applicationId}/plans`, headers: auth(), payload });
    expect(created.statusCode, created.body).toBe(201);
    for (const entitlement of entitlements) {
      const put = await app.inject({
        method: 'PUT',
        url: `/api/v1/tenant/applications/${applicationId}/plans/${payload.slug as string}/entitlements`,
        headers: auth(),
        payload: entitlement,
      });
      expect(put.statusCode, put.body).toBe(200);
    }
  }

  beforeEach(async () => {
    appSlug = `refund-${Math.random().toString(36).slice(2, 8)}`;
    operator = await app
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
        headers: auth(),
        payload: { name: `App ${appSlug}`, slug: appSlug, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    liveKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/api-keys`,
        headers: auth(),
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    await configureSandboxStripe(applicationId);

    await plan(
      { slug: 'pack', name: 'Credit pack', price: { currency: 'USD', amount: PRICE }, kind: 'CREDIT', creditsAmount: 100 },
      { kind: 'CREDIT', quantity: 100 },
      { kind: 'FEATURE', key: 'priority_support', valueType: 'BOOL', value: 'true' },
    );
    await plan(
      { slug: 'perp', name: 'Desktop licence', price: { currency: 'USD', amount: PRICE }, kind: 'LICENSE', licenseKind: 'PERPETUAL' },
      { kind: 'LICENSE', licenseKind: 'PERPETUAL' },
      { kind: 'FEATURE', key: 'max_devices', valueType: 'INT', value: '3' },
    );
    await plan(
      { slug: 'pro', name: 'Pro', price: { currency: 'USD', amount: MONTHLY }, kind: 'SUBSCRIPTION', interval: 'MONTH' },
      { kind: 'FEATURE', key: 'pro_reports', valueType: 'BOOL', value: 'true' },
    );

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

  function fireStripe(type: string, object: Record<string, unknown>, id = `evt_${randomUUID()}`) {
    const payload = JSON.stringify({
      id,
      object: 'event',
      type,
      created: Math.floor(Date.now() / 1000),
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

  async function openCheckout(planSlug: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: asUser(),
      payload: { planSlug, provider: 'stripe', successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/cancel' },
    });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { subscription: { metadata: { checkoutSessionId: string } } }).subscription.metadata.checkoutSessionId;
  }

  /** Buy a one-time plan through Stripe; the payment is recorded under the payment intent. */
  async function buy(planSlug: string, intent: string): Promise<void> {
    const sessionId = await openCheckout(planSlug);
    const paid = await fireStripe('checkout.session.completed', {
      id: sessionId,
      mode: 'payment',
      payment_status: 'paid',
      payment_intent: intent,
      amount_total: PRICE,
      currency: 'usd',
    });
    expect(paid.statusCode, paid.body).toBe(200);
  }

  const chargeRefunded = (intent: string, refunded: number, extra: Record<string, unknown> = {}, eventId?: string) =>
    fireStripe(
      'charge.refunded',
      { id: `ch_${intent}`, object: 'charge', amount: PRICE, amount_refunded: refunded, currency: 'usd', payment_intent: intent, ...extra },
      eventId,
    );

  async function paymentId(providerPaymentId: string): Promise<string> {
    const row = await prisma.payment.findUniqueOrThrow({
      where: { applicationId_providerPaymentId: { applicationId, providerPaymentId } },
      select: { id: true },
    });
    return row.id;
  }

  async function balance(): Promise<number> {
    const res = await app.inject({ method: 'GET', url: `/api/v1/credits/balance?endUserId=${endUserId}`, headers: { authorization: `Bearer ${liveKey}` } });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { balance: number }).balance;
  }

  const consume = (amount: number) =>
    app.inject({ method: 'POST', url: '/api/v1/credits/consume', headers: { authorization: `Bearer ${liveKey}` }, payload: { endUserId, amount } });

  async function features(): Promise<Record<string, unknown>> {
    const res = await app.inject({ method: 'GET', url: '/api/v1/billing/entitlements', headers: asUser() });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { features: Record<string, unknown> }).features;
  }

  async function licenceStatuses(): Promise<string[]> {
    const res = await app.inject({ method: 'GET', url: `/api/v1/tenant/applications/${applicationId}/licenses?endUserId=${endUserId}`, headers: auth() });
    expect(res.statusCode, res.body).toBe(200);
    const data = res.json().data as { items: Array<{ status: string }> } | Array<{ status: string }>;
    return (Array.isArray(data) ? data : data.items).map((licence) => licence.status).sort();
  }

  /** The auto-issued licence keeps only a hash; give it a key the test knows. */
  async function knownLicenceKey(): Promise<string> {
    const key = `TEST-${randomUUID()}`;
    const licence = await prisma.license.findFirstOrThrow({ where: { applicationId, endUserId, revokedAt: null } });
    await prisma.license.update({ where: { id: licence.id }, data: { keyHash: hashLicenseKey(key) } });
    return key;
  }

  const licenceCall = (route: 'verify' | 'refresh', key: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/licenses/${route}`,
      headers: { authorization: `Bearer ${liveKey}` },
      payload: { key, machineFingerprint: 'machine-1' },
    });

  async function paymentRead(id: string) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/tenant/applications/${applicationId}/payments/${id}`, headers: auth() });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as { status: string; fullRefundEnds: Record<string, unknown> };
  }

  async function outcomes(id: string): Promise<Outcome[]> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${applicationId}/billing/payments/${id}/events`,
      headers: auth(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const data = res.json().data as { items?: Array<{ type: string; data: Outcome }>; entries?: Array<{ type: string; data: Outcome }> };
    return (data.items ?? data.entries ?? []).filter((entry) => entry.type === 'payment.refund_outcome').map((entry) => entry.data);
  }

  async function refundLedgerEntries(): Promise<number> {
    const res = await app.inject({ method: 'GET', url: `/api/v1/credits/ledger?endUserId=${endUserId}`, headers: { authorization: `Bearer ${liveKey}` } });
    expect(res.statusCode, res.body).toBe(200);
    const data = res.json().data as { items?: Array<{ reason: string }>; entries?: Array<{ reason: string }> } | Array<{ reason: string }>;
    const rows = Array.isArray(data) ? data : (data.items ?? data.entries ?? []);
    return rows.filter((row) => row.reason === 'REFUND').length;
  }

  it('a Stripe refund in full takes the credits back below zero, refuses spending, and ends the plan', async () => {
    await buy('pack', 'pi_pack');
    expect(await balance()).toBe(100);
    expect((await consume(30)).statusCode).toBe(200);
    expect((await features()).priority_support).toBe(true);
    const id = await paymentId('pi_pack');
    expect((await paymentRead(id)).fullRefundEnds).toEqual({
      ends: true,
      reason: 'full_refund',
      planName: 'Credit pack',
      subscriptionEnds: true,
      licences: 0,
      credits: 100,
    });

    expect((await chargeRefunded('pi_pack', PRICE)).statusCode).toBe(200);

    expect(await balance()).toBe(-30);
    const refused = await consume(1);
    expect(refused.statusCode).toBe(402);
    expect((refused.json() as { error: { code: string } }).error.code).toBe('CREDITS_INSUFFICIENT');
    expect((await features()).priority_support).toBeUndefined();
    expect(await outcomes(id)).toEqual([
      { outcome: 'ended', reason: 'full_refund', planSlug: 'pack', subscriptionEnded: true, licencesRevoked: 0, creditsTakenBack: 100 },
    ]);
    expect((await paymentRead(id)).fullRefundEnds).toMatchObject({ ends: false, reason: 'already_ended' });
  });

  it('a refund issued from Rekey revokes the licence: verify and refresh answer revoked, and the device limit drops', async () => {
    await buy('perp', 'pi_perp');
    const key = await knownLicenceKey();
    const before = await licenceCall('verify', key);
    expect((before.json().data as { ok: boolean }).ok).toBe(true);
    expect((await features()).max_devices).toBe(3);
    const id = await paymentId('pi_perp');
    expect((await paymentRead(id)).fullRefundEnds).toMatchObject({ ends: true, subscriptionEnds: true, licences: 1, credits: 0 });

    (fakeStripe as { refundPayment?: RefundStub }).refundPayment = async (input) => ({
      refundId: 're_from_rekey',
      amount: input.amount ?? PRICE,
      currency: 'USD',
      status: 'succeeded',
    });
    const refund = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${applicationId}/payments/${id}/refunds`, headers: auth(), payload: {} });
    expect(refund.statusCode, refund.body).toBe(200);

    expect((await licenceCall('verify', key)).json().data).toMatchObject({ ok: false, reason: 'revoked' });
    expect((await licenceCall('refresh', key)).json().data).toMatchObject({ ok: false, reason: 'revoked' });
    expect(await licenceStatuses()).toEqual(['REVOKED']);
    expect((await features()).max_devices).toBeUndefined();
  });

  it('a refund that settles later ends the purchase only when it settles', async () => {
    await buy('pack', 'pi_pending');
    const id = await paymentId('pi_pending');
    (fakeStripe as { refundPayment?: RefundStub }).refundPayment = async () => ({
      refundId: 're_slow',
      amount: PRICE,
      currency: 'USD',
      status: 'pending',
    });
    const refund = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${applicationId}/payments/${id}/refunds`, headers: auth(), payload: {} });
    expect(refund.statusCode, refund.body).toBe(200);
    expect(await balance()).toBe(100);
    expect(await outcomes(id)).toEqual([]);

    const settled = await chargeRefunded('pi_pending', PRICE, {
      refunds: { data: [{ id: 're_slow', amount: PRICE, currency: 'usd', status: 'succeeded' }] },
    });
    expect(settled.statusCode).toBe(200);
    expect(await balance()).toBe(0);
    expect(await outcomes(id)).toMatchObject([{ outcome: 'ended', creditsTakenBack: 100 }]);
  });

  it('a partial refund ends nothing and says so', async () => {
    await buy('pack', 'pi_part');
    expect((await chargeRefunded('pi_part', 1000)).statusCode).toBe(200);

    expect(await balance()).toBe(100);
    expect((await features()).priority_support).toBe(true);
    expect(await outcomes(await paymentId('pi_part'))).toEqual([
      { outcome: 'kept', reason: 'partial_refund', planSlug: null, subscriptionEnded: false, licencesRevoked: 0, creditsTakenBack: 0 },
    ]);
  });

  it('a refund Rekey cannot trace to the credits it bought ends nothing and says so', async () => {
    await buy('pack', 'pi_untraced');
    const id = await paymentId('pi_untraced');
    // A grant written before payments were stamped on the ledger names no payment.
    await prisma.creditLedger.updateMany({ where: { applicationId, paymentId: id }, data: { paymentId: null } });
    expect((await paymentRead(id)).fullRefundEnds).toMatchObject({ ends: false, reason: 'credits_not_traced' });

    expect((await chargeRefunded('pi_untraced', PRICE)).statusCode).toBe(200);

    expect(await balance()).toBe(100);
    expect((await features()).priority_support).toBe(true);
    expect(await outcomes(id)).toMatchObject([{ outcome: 'kept', reason: 'credits_not_traced' }]);
  });

  it('a chargeback ends nothing and says so', async () => {
    await buy('pack', 'pi_disputed');
    await applyBillingEvent(
      {
        type: 'payment.refunded',
        providerEventId: `evt_${randomUUID()}`,
        applicationId,
        providerPaymentId: 'pi_disputed',
        providerSubscriptionId: null,
        amount: PRICE,
        currency: 'USD',
        description: null,
        chargeback: true,
        raw: {},
      },
      { log: quiet, provider: 'stripe', mode: 'test' },
    );

    expect(await balance()).toBe(100);
    expect((await features()).priority_support).toBe(true);
    expect(await outcomes(await paymentId('pi_disputed'))).toMatchObject([{ outcome: 'kept', reason: 'dispute' }]);
  });

  it('a dispute lost in full ends what the payment bought, once, and a partial one ends nothing', async () => {
    await buy('pack', 'pi_lost');
    const lost = (amount: number, id: string) =>
      applyBillingEvent(
        {
          type: 'payment.refunded',
          providerEventId: `evt_${randomUUID()}`,
          applicationId,
          providerPaymentId: 'pi_lost',
          providerSubscriptionId: null,
          amount,
          currency: 'USD',
          description: null,
          providerRefundId: `dispute:${id}`,
          chargeback: true,
          disputeLost: true,
          raw: {},
        },
        { log: quiet, provider: 'stripe', mode: 'test' },
      );
    await lost(PRICE, 'dp_1');
    await lost(PRICE, 'dp_1');

    expect(await balance()).toBe(0);
    expect((await features()).priority_support).toBeUndefined();
    expect(await outcomes(await paymentId('pi_lost'))).toMatchObject([{ outcome: 'ended' }]);

    await buy('pack', 'pi_part_lost');
    await applyBillingEvent(
      {
        type: 'payment.refunded',
        providerEventId: `evt_${randomUUID()}`,
        applicationId,
        providerPaymentId: 'pi_part_lost',
        providerSubscriptionId: null,
        amount: PRICE - 100,
        currency: 'USD',
        description: null,
        providerRefundId: 'dispute:dp_2',
        chargeback: true,
        disputeLost: true,
        raw: {},
      },
      { log: quiet, provider: 'stripe', mode: 'test' },
    );
    expect(await outcomes(await paymentId('pi_part_lost'))).toMatchObject([{ outcome: 'kept', reason: 'dispute' }]);
  });

  it("a full refund of a recurring subscription's payment ends nothing", async () => {
    const sessionId = await openCheckout('pro');
    expect(
      (await fireStripe('checkout.session.completed', { id: sessionId, mode: 'subscription', subscription: 'sub_pro', payment_status: 'paid' })).statusCode,
    ).toBe(200);
    expect(
      (
        await fireStripe('invoice.paid', { id: 'in_pro', subscription: 'sub_pro', amount_paid: MONTHLY, currency: 'usd', billing_reason: 'subscription_cycle' })
      ).statusCode,
    ).toBe(200);
    const id = await paymentId('in_pro');
    expect((await paymentRead(id)).fullRefundEnds).toMatchObject({ ends: false, reason: 'recurring_plan', planName: 'Pro' });

    const refunded = await fireStripe('charge.refunded', {
      id: 'ch_pro',
      object: 'charge',
      invoice: 'in_pro',
      amount: MONTHLY,
      amount_refunded: MONTHLY,
      currency: 'usd',
    });
    expect(refunded.statusCode).toBe(200);

    expect((await paymentRead(id)).status).toBe('REFUNDED');
    expect((await features()).pro_reports).toBe(true);
    expect(await outcomes(id)).toMatchObject([{ outcome: 'kept', reason: 'recurring_plan' }]);
  });

  it('a second purchase is untouched: the other pack and another plan stay', async () => {
    await buy('pack', 'pi_first');
    await buy('pack', 'pi_second');
    await buy('perp', 'pi_other_plan');
    const key = await knownLicenceKey();
    expect(await balance()).toBe(200);
    expect((await paymentRead(await paymentId('pi_first'))).fullRefundEnds).toMatchObject({
      ends: true,
      subscriptionEnds: false,
      credits: 100,
    });

    expect((await chargeRefunded('pi_first', PRICE)).statusCode).toBe(200);

    expect(await balance()).toBe(100);
    const after = await features();
    expect(after.priority_support).toBe(true);
    expect(after.max_devices).toBe(3);
    expect((await licenceCall('verify', key)).json().data).toMatchObject({ ok: true });
  });

  it('eight racing deliveries and a later replay end it once', async () => {
    const { endpoint } = await webhookService.createEndpoint({
      createdByTenantUserId: null,
      applicationId,
      url: 'https://example.invalid/hook',
      events: ['*'],
    });
    await buy('pack', 'pi_race');
    const id = await paymentId('pi_race');
    const refunds = { data: [{ id: 're_race', amount: PRICE, currency: 'usd', status: 'succeeded' }] };

    const racing = await Promise.all(Array.from({ length: 8 }, () => chargeRefunded('pi_race', PRICE, { refunds })));
    expect(racing.map((res) => res.statusCode)).toEqual(Array(8).fill(200));
    expect((await chargeRefunded('pi_race', PRICE, { refunds })).statusCode).toBe(200);

    expect(await balance()).toBe(0);
    expect(await refundLedgerEntries()).toBe(1);
    expect(await outcomes(id)).toHaveLength(1);
    const delivered = (eventType: string) => prisma.webhookDelivery.count({ where: { endpointId: endpoint.id, eventType } });
    expect(await delivered('subscription.canceled')).toBe(1);
    expect(await delivered('credit.adjusted')).toBe(1);
  });

  it('a consume key that names the refunded payment does not stop the credits being taken back', async () => {
    await buy('pack', 'pi_keyed');
    const id = await paymentId('pi_keyed');
    const spent = await app.inject({
      method: 'POST',
      url: '/api/v1/credits/consume',
      headers: { authorization: `Bearer ${liveKey}` },
      payload: { endUserId, amount: 1, idempotencyKey: `refund:${id}` },
    });
    expect(spent.statusCode, spent.body).toBe(200);

    expect((await chargeRefunded('pi_keyed', PRICE)).statusCode).toBe(200);

    expect(await balance()).toBe(-1);
    expect(await refundLedgerEntries()).toBe(1);
  });

  it("another provider's refund report for a Stripe payment ends nothing", async () => {
    await buy('pack', 'pi_not_external');
    await applyBillingEvent(
      {
        type: 'payment.refunded',
        providerEventId: `evt_${randomUUID()}`,
        applicationId,
        providerPaymentId: 'pi_not_external',
        providerRefundId: 'ext_refund_x',
        providerSubscriptionId: null,
        amount: PRICE,
        currency: 'USD',
        description: null,
        raw: {},
      },
      { log: quiet, provider: 'external', mode: 'test' },
    );

    const id = await paymentId('pi_not_external');
    expect((await paymentRead(id)).status).toBe('SUCCEEDED');
    expect(await balance()).toBe(100);
    expect((await features()).priority_support).toBe(true);
    expect(await outcomes(id)).toEqual([]);
  });

  it('a refund that fails after settling, then a second full refund, takes the credits back once', async () => {
    await buy('pack', 'pi_flip');
    const refunded = (refunds: Array<Record<string, unknown>>, total: number) =>
      chargeRefunded('pi_flip', total, { refunds: { data: refunds.map((r) => ({ amount: PRICE, currency: 'usd', ...r })) } });

    expect((await refunded([{ id: 're_a', status: 'succeeded' }], PRICE)).statusCode).toBe(200);
    expect((await refunded([{ id: 're_a', status: 'failed' }], 0)).statusCode).toBe(200);
    const id = await paymentId('pi_flip');
    const [newest, older] = await outcomes(id);
    expect(older).toMatchObject({ outcome: 'ended', reason: 'full_refund' });
    expect(newest).toMatchObject({ outcome: 'not_restored', reason: 'refund_failed', subscriptionEnded: false, creditsTakenBack: 0 });
    expect((await paymentRead(id)).fullRefundEnds).toMatchObject({ ends: false, reason: 'already_ended', credits: 0 });
    expect((await refunded([{ id: 're_a', status: 'failed' }, { id: 're_b', status: 'succeeded' }], PRICE)).statusCode).toBe(200);

    expect(await balance()).toBe(0);
    expect(await refundLedgerEntries()).toBe(1);
  });

  it('buying again after a refund issues a licence that verifies', async () => {
    await buy('perp', 'pi_once');
    expect((await chargeRefunded('pi_once', PRICE)).statusCode).toBe(200);
    expect(await licenceStatuses()).toEqual(['REVOKED']);

    await buy('perp', 'pi_again');

    expect(await licenceStatuses()).toEqual(['ACTIVE', 'REVOKED']);
    expect((await licenceCall('verify', await knownLicenceKey())).json().data).toMatchObject({ ok: true });
    expect((await features()).max_devices).toBe(3);
  });

  describe('a purchase still in checkout when the last one ends', () => {
    const complete = (sessionId: string, intent: string) =>
      fireStripe('checkout.session.completed', {
        id: sessionId,
        mode: 'payment',
        payment_status: 'paid',
        payment_intent: intent,
        amount_total: PRICE,
        currency: 'usd',
      });

    async function packSubscription() {
      return prisma.subscription.findFirstOrThrow({ where: { applicationId, endUserId, plan: { slug: 'pack' } } });
    }

    async function subscriptionEvents(endpointId: string, eventType: string): Promise<number> {
      return prisma.webhookDelivery.count({ where: { endpointId, eventType } });
    }

    it('a refund before the completion lands: the new purchase entitles and is provisioned once, and a replay does nothing', async () => {
      await buy('pack', 'pi_first_pack');
      const sessionId = await openCheckout('pack');
      expect((await chargeRefunded('pi_first_pack', PRICE)).statusCode).toBe(200);
      expect((await packSubscription()).status).toBe('CANCELED');

      expect((await complete(sessionId, 'pi_second_pack')).statusCode).toBe(200);
      expect((await complete(sessionId, 'pi_second_pack')).statusCode).toBe(200);

      const sub = await packSubscription();
      expect(sub.status).toBe('ACTIVE');
      expect(sub.canceledAt).toBeNull();
      expect((await paymentRead(await paymentId('pi_second_pack'))).status).toBe('SUCCEEDED');
      expect(await balance()).toBe(100);
      expect((await features()).priority_support).toBe(true);
    });

    it('an operator cancel before the completion lands: the new purchase entitles', async () => {
      await buy('perp', 'pi_perp_first');
      const sessionId = await openCheckout('perp');
      const sub = await prisma.subscription.findFirstOrThrow({ where: { applicationId, endUserId, plan: { slug: 'perp' } } });
      const canceled = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/end-users/${endUserId}/subscriptions/${sub.id}/cancel`,
        headers: auth(),
        payload: { atPeriodEnd: false },
      });
      expect(canceled.statusCode, canceled.body).toBe(200);
      expect((await features()).max_devices).toBeUndefined();

      expect((await complete(sessionId, 'pi_perp_second')).statusCode).toBe(200);

      expect((await features()).max_devices).toBe(3);
    });

    it("a payment for the checkout arriving on its own after the refund entitles: PayPal's capture leg", async () => {
      await buy('pack', 'pi_before_capture');
      const sessionId = await openCheckout('pack');
      expect((await chargeRefunded('pi_before_capture', PRICE)).statusCode).toBe(200);

      await applyBillingEvent(
        {
          type: 'payment.succeeded',
          providerEventId: `evt_${randomUUID()}`,
          applicationId,
          providerPaymentId: 'capture_after_refund',
          providerSubscriptionId: null,
          checkoutSessionId: sessionId,
          amount: PRICE,
          currency: 'USD',
          description: null,
          firstPeriod: true,
          raw: {},
        },
        { log: quiet, provider: 'stripe', mode: 'test' },
      );

      expect((await packSubscription()).status).toBe('ACTIVE');
      expect(await balance()).toBe(100);
    });

    it('after a refund, the new purchase issues one licence and the credits once, and refunding it ends it again', async () => {
      await buy('perp', 'pi_perp_old');
      const perpSession = await openCheckout('perp');
      expect((await chargeRefunded('pi_perp_old', PRICE)).statusCode).toBe(200);
      expect((await complete(perpSession, 'pi_perp_new')).statusCode).toBe(200);
      expect((await complete(perpSession, 'pi_perp_new')).statusCode).toBe(200);
      expect(await licenceStatuses()).toEqual(['ACTIVE', 'REVOKED']);
      expect((await features()).max_devices).toBe(3);

      await buy('pack', 'pi_pack_old');
      const packSession = await openCheckout('pack');
      expect((await chargeRefunded('pi_pack_old', PRICE)).statusCode).toBe(200);
      expect((await complete(packSession, 'pi_pack_new')).statusCode).toBe(200);
      expect((await complete(packSession, 'pi_pack_new')).statusCode).toBe(200);
      expect(await balance()).toBe(100);

      expect((await chargeRefunded('pi_perp_new', PRICE)).statusCode).toBe(200);
      expect((await chargeRefunded('pi_pack_new', PRICE)).statusCode).toBe(200);
      expect(await licenceStatuses()).toEqual(['REVOKED', 'REVOKED']);
      expect((await features()).max_devices).toBeUndefined();
      expect(await balance()).toBe(0);
      expect((await packSubscription()).status).toBe('CANCELED');
    });

    it('a second approval of a checkout its payment already activated does not reopen it after a refund', async () => {
      const sessionId = await openCheckout('pack');
      await applyBillingEvent(
        {
          type: 'payment.succeeded',
          providerEventId: `evt_${randomUUID()}`,
          applicationId,
          providerPaymentId: 'pi_capture_activates',
          providerSubscriptionId: null,
          checkoutSessionId: sessionId,
          amount: PRICE,
          currency: 'USD',
          description: null,
          firstPeriod: true,
          raw: {},
        },
        { log: quiet, provider: 'stripe', mode: 'test' },
      );
      expect((await packSubscription()).status).toBe('ACTIVE');
      expect((await chargeRefunded('pi_capture_activates', PRICE)).statusCode).toBe(200);
      expect((await packSubscription()).status).toBe('CANCELED');

      await applyBillingEvent(
        { type: 'checkout.approved', providerEventId: `evt_${randomUUID()}`, applicationId, checkoutSessionId: sessionId, provider: 'stripe', raw: {} },
        { log: quiet, provider: 'stripe', mode: 'test' },
      );

      expect((await packSubscription()).status).toBe('CANCELED');
      expect(await balance()).toBe(0);
    });

    it('an expired row and a timed licence plan stay ended when a checkout opened on them completes', async () => {
      await buy('pack', 'pi_pack_expires');
      const packSession = await openCheckout('pack');
      await prisma.subscription.updateMany({ where: { applicationId, endUserId, plan: { slug: 'pack' } }, data: { status: 'EXPIRED' } });
      expect((await complete(packSession, 'pi_pack_after_expiry')).statusCode).toBe(200);
      expect((await packSubscription()).status).toBe('EXPIRED');

      await plan(
        { slug: 'timed', name: 'Yearly licence', price: { currency: 'USD', amount: PRICE }, kind: 'LICENSE', licenseKind: 'TIMED', licenseDurationDays: 365 },
        { kind: 'LICENSE', licenseKind: 'TIMED' },
      );
      await buy('timed', 'pi_timed_first');
      const timedSession = await openCheckout('timed');
      expect((await chargeRefunded('pi_timed_first', PRICE)).statusCode).toBe(200);
      await prisma.subscription.updateMany({ where: { applicationId, endUserId, plan: { slug: 'timed' } }, data: { status: 'CANCELED' } });
      expect((await complete(timedSession, 'pi_timed_second')).statusCode).toBe(200);
      const timed = await prisma.subscription.findFirstOrThrow({ where: { applicationId, endUserId, plan: { slug: 'timed' } } });
      expect(timed.status).toBe('CANCELED');
    });

    it('a payment arriving late for a checkout already applied leaves an operator cancel ended', async () => {
      await buy('perp', 'pi_perp_delivered');
      const applied = (await prisma.checkoutSession.findFirstOrThrow({ where: { applicationId, status: 'COMPLETE' } })).providerSessionId;
      const sub = await prisma.subscription.findFirstOrThrow({ where: { applicationId, endUserId, plan: { slug: 'perp' } } });
      const canceled = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/end-users/${endUserId}/subscriptions/${sub.id}/cancel`,
        headers: auth(),
        payload: { atPeriodEnd: false },
      });
      expect(canceled.statusCode, canceled.body).toBe(200);

      await applyBillingEvent(
        {
          type: 'payment.succeeded',
          providerEventId: `evt_${randomUUID()}`,
          applicationId,
          providerPaymentId: 'capture_of_delivered_order',
          providerSubscriptionId: null,
          checkoutSessionId: applied,
          amount: PRICE,
          currency: 'USD',
          description: null,
          firstPeriod: true,
          raw: {},
        },
        { log: quiet, provider: 'stripe', mode: 'test' },
      );

      expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('CANCELED');
      expect((await features()).max_devices).toBeUndefined();
    });

    it('a refund that commits while the completion waits for the row is seen, and the purchase reopens cleanly', async () => {
      await buy('pack', 'pi_locked_first');
      const sessionId = await openCheckout('pack');
      const sub = await packSubscription();
      expect(sub.status).toBe('ACTIVE');

      let completion: ReturnType<typeof complete> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${sub.id} FOR UPDATE`;
          completion = complete(sessionId, 'pi_locked_second');
          await vi.waitFor(
            async () => {
              const [row] = await prisma.$queryRaw<Array<{ waiting: bigint }>>`
                SELECT count(*) AS waiting FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
              expect(Number(row?.waiting)).toBeGreaterThan(0);
            },
            { timeout: 10_000, interval: 20 },
          );
          const now = new Date();
          await tx.subscription.update({ where: { id: sub.id }, data: { status: 'CANCELED', canceledAt: now, cancelAt: now } });
        },
        { timeout: 15_000 },
      );
      expect((await completion!).statusCode).toBe(200);

      const after = await packSubscription();
      expect(after.status).toBe('ACTIVE');
      expect(after.canceledAt).toBeNull();
      expect(after.cancelAt).toBeNull();
    });

    it('a replayed completion of an applied session and a renewing plan stay ended', async () => {
      await buy('pack', 'pi_applied');
      const appliedSession = (await prisma.checkoutSession.findFirstOrThrow({ where: { applicationId, status: 'COMPLETE' } })).providerSessionId;
      expect((await chargeRefunded('pi_applied', PRICE)).statusCode).toBe(200);
      expect((await complete(appliedSession, 'pi_applied')).statusCode).toBe(200);
      expect((await packSubscription()).status).toBe('CANCELED');
      expect(await balance()).toBe(0);

      const proSession = await openCheckout('pro');
      await prisma.subscription.updateMany({ where: { applicationId, endUserId, plan: { slug: 'pro' } }, data: { status: 'CANCELED' } });
      expect(
        (await fireStripe('checkout.session.completed', { id: proSession, mode: 'subscription', subscription: 'sub_late', payment_status: 'paid' }))
          .statusCode,
      ).toBe(200);
      const pro = await prisma.subscription.findFirstOrThrow({ where: { applicationId, endUserId, plan: { slug: 'pro' } } });
      expect(pro.status).toBe('CANCELED');
    });

    it('eight racing refund and completion deliveries leave the buyer paid and entitled, never paid and ended', async () => {
      const { endpoint } = await webhookService.createEndpoint({
        createdByTenantUserId: null,
        applicationId,
        url: 'https://example.invalid/hook',
        events: ['*'],
      });
      await buy('pack', 'pi_race_first');
      const sessionId = await openCheckout('pack');
      const refunds = { data: [{ id: 're_race_first', amount: PRICE, currency: 'usd', status: 'succeeded' }] };

      const racing = await Promise.all(
        Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? chargeRefunded('pi_race_first', PRICE, { refunds }) : complete(sessionId, 'pi_race_second'))),
      );
      expect(racing.map((res) => res.statusCode)).toEqual(Array(8).fill(200));

      expect((await packSubscription()).status).toBe('ACTIVE');
      expect((await paymentRead(await paymentId('pi_race_second'))).status).toBe('SUCCEEDED');
      expect(await balance()).toBe(100);
      expect(await refundLedgerEntries()).toBe(1);
      // Every cancel a consumer was told about is followed by an activation.
      const canceledSent = await subscriptionEvents(endpoint.id, 'subscription.canceled');
      expect(await subscriptionEvents(endpoint.id, 'subscription.activated')).toBe(canceledSent + 1);
    });
  });

  it("an external billing system's full refund ends the one-time purchase it reported", async () => {
    await billingCredentialsService.upsertCredentials(applicationId, 'external', { webhookSecret: EXTERNAL_SECRET }, { mode: 'test' });
    const post = (type: string, data: unknown) => {
      const payload = JSON.stringify({ eventId: `evt_${randomUUID()}`, type, occurredAt: new Date().toISOString(), data });
      const t = Math.floor(Date.now() / 1000);
      const v1 = createHmac('sha256', EXTERNAL_SECRET).update(`${t}.${payload}`).digest('hex');
      return app.inject({
        method: 'POST',
        url: `/api/v1/webhooks/billing/external/${appSlug}`,
        headers: { 'content-type': 'application/json', 'x-rekey-signature': `t=${t},v1=${v1}` },
        payload,
      });
    };
    const email = `eu-${appSlug}@example.com`;
    expect((await post('subscription.activated', { subscription: { id: 'ext_pack', plan: 'pack' }, subscriber: { email } })).statusCode).toBe(200);
    const payment = { id: 'ext_pay_1', subscriptionId: 'ext_pack', amount: PRICE, currency: 'USD' };
    expect((await post('payment.succeeded', { payment })).statusCode).toBe(200);
    expect(await balance()).toBe(100);
    const id = await paymentId('ext_pay_1');
    const before = (await paymentRead(id)).fullRefundEnds;

    expect((await post('payment.refunded', { payment: { ...payment, refundId: 'ext_refund_1' } })).statusCode).toBe(200);

    expect(before).toMatchObject({ ends: true, credits: 100, subscriptionEnds: true });
    expect(await balance()).toBe(0);
    expect((await features()).priority_support).toBeUndefined();
  });
});
