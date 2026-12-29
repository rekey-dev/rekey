/**
 * A customer moving a running Stripe subscription to another plan, and the
 * Stripe events that arrive around it. The provider is the fake: what Stripe
 * itself is asked is in stripe-plan-change.test.ts.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { RekeyError } from '../src/lib/error.js';
import { creditsService } from '../src/modules/credits/credits.service.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { subscriptionLapsed } from '../src/modules/licenses/licence-ends-with-subscription.js';
import { webhookService } from '../src/modules/webhooks/webhook.service.js';
import { configureSandboxStripe } from './fakes/billing-credentials.js';
import { fakeProviderFor, type FakeStripeProvider } from './fakes/billing-providers.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { revisePlan, seedPlan } from './seed-plan.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const DAY = 86_400_000;
const signer = new Stripe('sk_for_signing_only', { apiVersion: STRIPE_API_VERSION });
const fake = fakeProviderFor('stripe') as unknown as FakeStripeProvider;

describe('changing the plan of a running subscription', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let appSlug: string;
  let liveKey: string;
  let userAccess: string;
  let endUserId: string;
  let plans: Record<string, { id: string; priceId: string }>;
  const periodStart = new Date(Date.now() - 15 * DAY);
  const periodEnd = new Date(Date.now() + 15 * DAY);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  async function plan(slug: string, amount: number, extra: Record<string, unknown> = {}): Promise<void> {
    const row = await seedPlan(
      { applicationId, slug, name: slug, kind: 'SUBSCRIPTION', interval: 'MONTH', registrationStatus: 'REGISTERED', ...extra } as never,
      { currency: 'USD', amount },
    );
    const revised = await revisePlan({ id: row.id }, { metadata: { stripe: { priceId: `price_${slug}` } } });
    plans[slug] = { id: row.id, priceId: revised.defaultPrice!.id };
  }

  const entitle = (slug: string, data: Omit<Prisma.PlanEntitlementUncheckedCreateInput, 'planId'>) =>
    prisma.planEntitlement.create({ data: { ...data, planId: plans[slug]!.id } });

  beforeEach(async () => {
    fake.subscriptionPlans.clear();
    fake.planChanges.length = 0;
    fake.onPlanChange = null;
    fake.planChangeError = null;
    fake.planPreview = {};
    plans = {};
    appSlug = `change-${randomUUID().slice(0, 8)}`;
    const operator = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `op-${appSlug}@example.com`, password: PASSWORD, workspaceName: `WS ${appSlug}` },
    });
    const operatorAccess = operator.json().data.accessToken as string;
    applicationId = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${operatorAccess}` },
        payload: { name: appSlug, slug: appSlug, enableBilling: true },
      })
    ).json().data.id;
    liveKey = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/api-keys`,
        headers: { authorization: `Bearer ${operatorAccess}` },
        payload: { name: 'k', mode: 'live' },
      })
    ).json().data.rawKey;
    await configureSandboxStripe(applicationId);
    const buyer = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-up',
      headers: { authorization: `Bearer ${liveKey}` },
      payload: { email: `eu-${appSlug}@example.com`, password: PASSWORD },
    });
    userAccess = buyer.json().data.accessToken;
    endUserId = buyer.json().data.endUser.id;
    await webhookService.createEndpoint({ createdByTenantUserId: null, applicationId, url: 'https://example.invalid/hook', events: ['*'] });
    await plan('pro', 1000);
    await plan('team', 3000);
    await plan('pro-yearly', 10_000, { interval: 'YEAR' });
  });

  async function subscribe(slug = 'pro', extra: Prisma.SubscriptionUncheckedUpdateInput = {}) {
    const row = await prisma.subscription.create({
      data: { applicationId, endUserId, planId: plans[slug]!.id, status: 'ACTIVE', provider: 'stripe', providerSubId: 'sub_1', currentPeriodEnd: periodEnd },
    });
    const { snapshotSubscriptionPrice } = await import('../src/modules/billing/subscription-snapshot.js');
    await snapshotSubscriptionPrice(prisma, { subscriptionId: row.id, planPriceId: 'default' });
    fake.subscriptionPlans.set('sub_1', { providerPriceId: `price_${slug}`, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd });
    return prisma.subscription.update({ where: { id: row.id }, data: extra });
  }

  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/billing${path}`,
      headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
      payload,
    });
  const change = (planSlug: string, extra = {}) => post('/subscription/change', { planSlug, ...extra });

  function stripeEvent(type: string, object: Record<string, unknown>) {
    const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: 'event', type, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } });
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/stripe/${appSlug}`,
      headers: { 'content-type': 'application/json', 'stripe-signature': signer.webhooks.generateTestHeaderString({ payload, secret: 'whsec_ci_only' }) },
      payload,
    });
  }

  const line = (price: string, amount: number, proration: boolean, end = periodEnd) => ({
    amount,
    period: { start: Math.floor(Date.now() / 1000), end: Math.floor(end.getTime() / 1000) },
    pricing: { price_details: { price } },
    parent: { type: 'subscription_item_details', subscription_item_details: { proration } },
  });
  const invoicePaid = (id: string, amount: number, reason: string, lines: unknown[]) =>
    stripeEvent('invoice.paid', {
      id,
      object: 'invoice',
      amount_paid: amount,
      amount_due: amount,
      currency: 'usd',
      billing_reason: reason,
      metadata: {},
      lines: { data: lines },
      parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata: { applicationId } } },
    });
  const updated = (price: string) =>
    stripeEvent('customer.subscription.updated', {
      id: 'sub_1',
      object: 'subscription',
      status: 'active',
      cancel_at: null,
      canceled_at: null,
      trial_end: null,
      metadata: { applicationId },
      items: { data: [{ id: 'si_1', price: { id: price }, current_period_end: Math.floor(periodEnd.getTime() / 1000) }] },
    });

  const current = () => prisma.subscription.findFirstOrThrow({ where: { applicationId, providerSubId: 'sub_1' }, include: { plan: true } });
  const deliveries = (eventType: string) => prisma.webhookDelivery.findMany({ where: { applicationId, eventType } });
  const payment = (id: string) => prisma.payment.findFirstOrThrow({ where: { applicationId, providerPaymentId: id } });
  const balance = () => creditsService.getBalance(applicationId, { endUserId });

  it('moves the plan and its price together, and tells everyone once', async () => {
    const sub = await subscribe();
    await entitle('pro', { kind: 'FEATURE', key: 'projects', valueType: 'INT', value: '3' });
    await entitle('team', { kind: 'FEATURE', key: 'projects', valueType: 'INT', value: '20' });

    const res = await change('team');
    expect(res.statusCode, res.body).toBe(200);

    expect(await current()).toMatchObject({
      id: sub.id, planId: plans.team!.id, planPriceId: plans.team!.priceId, unitAmount: 3000, currency: 'USD', status: 'ACTIVE',
    });
    expect((await entitlementsService.resolveForEndUser(applicationId, endUserId)).features.projects).toBe(20);
    expect(fake.planChanges).toHaveLength(1);
    expect(fake.planChanges[0]).toMatchObject({ providerSubId: 'sub_1', creditUnusedTime: true });

    const [event] = await deliveries('subscription.plan_changed');
    expect((event!.payload as { data: unknown }).data).toMatchObject({ subscription: { id: sub.id, planSlug: 'team', previousPlanSlug: 'pro', amount: 3000 } });
    expect(await deliveries('subscription.entitlements_updated')).toHaveLength(1);
    const log = await prisma.billingEvent.findMany({ where: { applicationId, type: 'subscription.plan_changed' } });
    expect(log).toHaveLength(1);
    expect(log[0]!.data).toMatchObject({
      fromPlanSlug: 'pro', toPlanSlug: 'team', cause: 'end_user', before: { planPriceId: plans.pro!.priceId }, after: { planPriceId: plans.team!.priceId },
    });
  });

  it("shows the provider's own figures and changes nothing", async () => {
    await subscribe();
    fake.planPreview = { amountDueNow: 1001, credit: 0, renewalAmount: 3000 };
    const res = await post('/subscription/change/preview', { planSlug: 'team' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({
      currency: 'USD', amountDueNow: 1001, renewalAmount: 3000, renewsAt: '2027-01-31T00:00:00.000Z', newPlan: { slug: 'team' }, unusedTimeCredited: true,
    });
    expect(fake.planChanges).toHaveLength(0);
    expect((await current()).plan.slug).toBe('pro');
  });

  describe('the payment for the change', () => {
    it('is verified and applied when it arrives straight after', async () => {
      const sub = await subscribe();
      await change('team');
      expect((await invoicePaid('in_after', 1000, 'subscription_update', [line('price_team', 1000, true)])).json()).toMatchObject({ processed: true });
      expect(await payment('in_after')).toMatchObject({
        verification: 'VERIFIED', status: 'SUCCEEDED', amount: 1000, subscriptionId: sub.id, planPriceId: plans.team!.priceId, unitAmount: 3000,
      });
      expect(await prisma.unappliedPayment.count({ where: { applicationId } })).toBe(0);
    });

    it('waits for the change when it arrives while the row still names the old plan', async () => {
      const sub = await subscribe();
      let delivery: ReturnType<typeof invoicePaid> | undefined;
      let answered = false;
      let planSeen: string | undefined;
      fake.onPlanChange = async () => {
        delivery = invoicePaid('in_during', 1000, 'subscription_update', [line('price_team', 1000, true)]);
        void delivery.then(() => (answered = true));
        await new Promise((resolve) => setTimeout(resolve, 400));
        planSeen = (await current()).plan.slug;
        expect(answered).toBe(false);
      };
      expect((await change('team')).statusCode).toBe(200);
      expect(planSeen).toBe('pro');
      expect((await delivery!).json()).toMatchObject({ processed: true });
      expect(await payment('in_during')).toMatchObject({ verification: 'VERIFIED', subscriptionId: sub.id, planPriceId: plans.team!.priceId });
      expect(await prisma.unappliedPayment.count({ where: { applicationId } })).toBe(0);
      expect(await deliveries('subscription.plan_changed')).toHaveLength(1);
    });

    it('finishes the change here when Rekey stopped after Stripe had made it', async () => {
      await subscribe();
      fake.onPlanChange = () => {
        throw new Error('connection lost');
      };
      expect((await change('team')).statusCode).toBeGreaterThanOrEqual(500);
      expect((await current()).plan.slug).toBe('pro');

      await invoicePaid('in_healed', 1000, 'subscription_update', [line('price_team', 1000, true)]);
      expect((await current()).plan.slug).toBe('team');
      expect(await payment('in_healed')).toMatchObject({ verification: 'VERIFIED', planPriceId: plans.team!.priceId });
    });

    it('for the plan left behind is still applied, to that plan, when it arrives late', async () => {
      await subscribe();
      await entitle('pro', { kind: 'CREDIT', key: '', quantity: 100 });
      await change('team');
      await invoicePaid('in_late', 1000, 'subscription_cycle', [line('price_pro', 1000, false)]);
      expect(await payment('in_late')).toMatchObject({ verification: 'VERIFIED', planPriceId: plans.pro!.priceId, unitAmount: 1000 });
      expect((await current()).plan.slug).toBe('team');
      expect(await balance()).toBe(100);
    });

    it('that is refused changes nothing, and the next attempt is a new one', async () => {
      await subscribe();
      fake.planChangeError = new RekeyError({ statusCode: 402, code: 'SUBSCRIPTION_CHANGE_PAYMENT_FAILED', message: 'no', fix: 'card' });
      const refused = await change('team');
      expect(refused.statusCode).toBe(402);
      expect((await current()).plan.slug).toBe('pro');
      expect(await deliveries('subscription.plan_changed')).toHaveLength(0);
      fake.planChangeError = null;
      expect((await change('team')).statusCode).toBe(200);
      expect(new Set(fake.planChanges.map((c) => c.idempotencyKey)).size).toBe(2);
    });
  });

  it('goes back and forth within a day with a new idempotency key each time', async () => {
    await subscribe();
    for (const slug of ['team', 'pro', 'team']) expect((await change(slug)).statusCode).toBe(200);
    expect(new Set(fake.planChanges.map((c) => c.idempotencyKey)).size).toBe(3);
    expect((await current()).plan.slug).toBe('team');
  });

  it('makes one change of the same request sent twice at once', async () => {
    await subscribe();
    const results = await Promise.all([change('team'), change('team')]);
    expect(results.some((r) => r.statusCode === 200)).toBe(true);
    expect(fake.planChanges).toHaveLength(1);
    expect(await deliveries('subscription.plan_changed')).toHaveLength(1);
  });

  it('takes the new period from the provider when the interval changes, even an earlier end', async () => {
    await subscribe('pro-yearly', { currentPeriodEnd: new Date(Date.now() + 300 * DAY) });
    const monthEnd = new Date(Date.now() + 30 * DAY);
    fake.subscriptionPlans.set('sub_1', { providerPriceId: 'price_pro-yearly', currentPeriodStart: new Date(), currentPeriodEnd: monthEnd });
    expect((await change('pro')).statusCode).toBe(200);
    expect((await current()).currentPeriodEnd).toEqual(monthEnd);
    await invoicePaid('in_month', 0, 'subscription_update', [
      line('price_pro-yearly', -8000, true, new Date(Date.now() + 300 * DAY)),
      line('price_pro', 1000, false, monthEnd),
    ]);
    expect((await current()).currentPeriodEnd).toEqual(monthEnd);
  });

  describe('events from Stripe', () => {
    it('about our own change do nothing', async () => {
      await subscribe();
      await change('team');
      expect((await updated('price_team')).statusCode).toBe(200);
      expect(await deliveries('subscription.plan_changed')).toHaveLength(1);
      expect((await current()).plan.slug).toBe('team');
    });

    it('about a price changed in the dashboard move the plan the same way', async () => {
      await subscribe();
      fake.subscriptionPlans.set('sub_1', { providerPriceId: 'price_team', currentPeriodStart: periodStart, currentPeriodEnd: periodEnd });
      await updated('price_team');
      expect(await current()).toMatchObject({ planId: plans.team!.id, unitAmount: 3000 });
      const log = await prisma.billingEvent.findFirstOrThrow({ where: { applicationId, type: 'subscription.plan_changed' } });
      expect(log.data).toMatchObject({ cause: 'provider', fromPlanSlug: 'pro' });
      expect(log.actorType).toBe('PROVIDER');
    });

    it('redelivered after a later change do not undo it', async () => {
      await subscribe();
      await change('team');
      await updated('price_pro');
      expect((await current()).plan.slug).toBe('team');
    });
  });

  describe('licences', () => {
    const tied = { endsWithSubscription: true };
    const issue = (data: Partial<Prisma.LicenseUncheckedCreateInput>) =>
      prisma.license.create({
        data: { applicationId, endUserId, planId: plans.pro!.id, kind: 'SEATS', seatsAllowed: 5, keyPrefix: 'rl_lic_x', keyHash: randomUUID(), metadata: tied, ...data },
      });

    beforeEach(async () => {
      await entitle('pro', { kind: 'LICENSE', key: '', licenseKind: 'SEATS', quantity: 5 });
    });

    it('keeps the key and gives it the new seat limit, leaving activated machines alone', async () => {
      await entitle('team', { kind: 'LICENSE', key: '', licenseKind: 'SEATS', quantity: 2 });
      await subscribe();
      const licence = await issue({});
      for (const n of [1, 2, 3]) {
        await prisma.licenseActivation.create({ data: { applicationId, licenseId: licence.id, machineFingerprint: `machine-${n}` } });
      }
      expect((await change('team')).statusCode).toBe(200);
      const held = await prisma.license.findMany({ where: { applicationId } });
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ id: licence.id, keyHash: licence.keyHash, planId: plans.team!.id, seatsAllowed: 2, status: 'ACTIVE' });
      expect(await subscriptionLapsed(held[0]!)).toBe(false);
      expect(await prisma.licenseActivation.count({ where: { licenseId: licence.id } })).toBe(3);
    });

    it('stops the key on a plan without a licence, and brings it back with the plan', async () => {
      await subscribe();
      const licence = await issue({});
      await change('team');
      const stopped = await prisma.license.findUniqueOrThrow({ where: { id: licence.id } });
      expect(stopped.planId).toBe(plans.pro!.id);
      expect(await subscriptionLapsed(stopped)).toBe(true);
      await change('pro');
      expect(await subscriptionLapsed(await prisma.license.findUniqueOrThrow({ where: { id: licence.id } }))).toBe(false);
      expect(await prisma.license.count({ where: { applicationId } })).toBe(1);
    });

    it('moves a revoked key too, so a plan change does not earn a new one', async () => {
      await entitle('team', { kind: 'LICENSE', key: '', licenseKind: 'SEATS', quantity: 9 });
      await subscribe();
      await issue({ status: 'REVOKED', revokedAt: new Date() });
      await change('team');
      const held = await prisma.license.findMany({ where: { applicationId } });
      expect(held).toHaveLength(1);
      expect(held[0]!.status).toBe('REVOKED');
    });

    it('issues a licence when only the new plan has one', async () => {
      await prisma.planEntitlement.deleteMany({ where: { plan: { applicationId } } });
      await entitle('team', { kind: 'LICENSE', key: '', licenseKind: 'SEATS', quantity: 4 });
      await subscribe();
      await change('team');
      expect(await prisma.license.findFirstOrThrow({ where: { applicationId } })).toMatchObject({ planId: plans.team!.id, seatsAllowed: 4 });
    });

    it('leaves a key the subscription did not hand out alone', async () => {
      await entitle('team', { kind: 'LICENSE', key: '', licenseKind: 'SEATS', quantity: 4 });
      await subscribe();
      const byHand = await issue({ metadata: {} });
      await change('team');
      expect(await prisma.license.findUniqueOrThrow({ where: { id: byHand.id } })).toMatchObject({ planId: plans.pro!.id, seatsAllowed: 5 });
    });
  });

  describe('credits', () => {
    beforeEach(async () => {
      await entitle('pro', { kind: 'CREDIT', key: '', quantity: 100 });
      await entitle('team', { kind: 'CREDIT', key: '', quantity: 1100 });
      await entitle('pro-yearly', { kind: 'CREDIT', key: '', quantity: 1200 });
    });

    it('brings the difference for the time left, once however often the plan is switched', async () => {
      await subscribe();
      await change('team');
      const first = await balance();
      expect(first).toBeGreaterThanOrEqual(498);
      expect(first).toBeLessThanOrEqual(500);
      await invoicePaid('in_credit', 1000, 'subscription_update', [line('price_team', 1000, true)]);
      expect(await balance()).toBe(first);
      await change('pro');
      expect(fake.planChanges.at(-1)).toMatchObject({ creditUnusedTime: false });
      await change('team');
      expect(await balance()).toBe(first);
    });

    it('gives a new period its credits in full, once', async () => {
      await subscribe();
      const yearEnd = new Date(Date.now() + 365 * DAY);
      fake.subscriptionPlans.set('sub_1', { providerPriceId: 'price_pro', currentPeriodStart: new Date(), currentPeriodEnd: yearEnd });
      await change('pro-yearly');
      expect(fake.planChanges[0]).toMatchObject({ creditUnusedTime: false });
      expect(await balance()).toBe(1200);
      await invoicePaid('in_year', 10_000, 'subscription_update', [line('price_pro-yearly', 10_000, false, yearEnd)]);
      expect(await payment('in_year')).toMatchObject({ verification: 'VERIFIED' });
      expect(await balance()).toBe(1200);
    });

    it('does not refund a year whose credits were already handed out', async () => {
      await subscribe('pro-yearly');
      const res = await change('pro');
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('SUBSCRIPTION_CHANGE_CREDITS_GRANTED');
      expect(fake.planChanges).toHaveLength(0);
    });
  });

  describe('a subscription the customer once had to the plan', () => {
    const older = (extra: Prisma.SubscriptionUncheckedCreateInput | object) =>
      prisma.subscription.create({ data: { applicationId, endUserId, planId: plans.team!.id, status: 'CANCELED', provider: 'stripe', ...extra } });

    it('is folded in with its payments', async () => {
      const sub = await subscribe();
      const old = await older({ providerSubId: 'sub_old' });
      await prisma.payment.create({
        data: { applicationId, endUserId, subscriptionId: old.id, provider: 'stripe', providerPaymentId: 'in_old', amount: 3000, currency: 'USD', status: 'SUCCEEDED' },
      });
      const res = await change('team');
      expect(res.statusCode, res.body).toBe(200);
      expect((await payment('in_old')).subscriptionId).toBe(sub.id);
      expect(await prisma.subscription.count({ where: { applicationId } })).toBe(1);
    });

    it('that was an abandoned checkout still reports a late payment of it', async () => {
      const sub = await subscribe();
      await older({ status: 'PENDING', metadata: { checkoutSessionId: 'cs_left', checkoutSessionIds: ['cs_left'], providerBySession: { cs_left: 'stripe' } } });
      expect((await change('team')).statusCode).toBe(200);
      await stripeEvent('checkout.session.completed', {
        id: 'cs_left', mode: 'subscription', payment_status: 'paid', subscription: 'sub_second', metadata: { applicationId },
      });
      const row = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
      expect(row.providerSubId).toBe('sub_1');
      expect((row.metadata as { unappliedCompletions?: unknown[] }).unappliedCompletions).toHaveLength(1);
    });

    it('that is still live refuses the change', async () => {
      await subscribe();
      await older({ status: 'ACTIVE', providerSubId: 'sub_other' });
      const res = await change('team', { subscriptionId: (await current()).id });
      expect(res.json().error.code).toBe('SUBSCRIPTION_CHANGE_TARGET_HELD');
      expect(fake.planChanges).toHaveLength(0);
    });
  });

  describe('is refused', () => {
    const refusedWith = async (code: string, slug = 'team', status = 409) => {
      const id = (await current()).id;
      for (const path of ['/subscription/change/preview', '/subscription/change']) {
        const res = await post(path, { planSlug: slug, subscriptionId: id });
        expect(res.statusCode, res.body).toBe(status);
        expect(res.json().error.code).toBe(code);
        expect(res.json().error.fix).toBeTruthy();
      }
      expect(fake.planChanges).toHaveLength(0);
    };

    it('for the plan it is on', async () => {
      await subscribe();
      await refusedWith('SUBSCRIPTION_CHANGE_SAME_PLAN', 'pro');
    });
    it('while cancelling, trialing or past due', async () => {
      const sub = await subscribe('pro', { cancelAt: periodEnd });
      await refusedWith('SUBSCRIPTION_CHANGE_CANCELLING');
      await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAt: null, status: 'TRIALING' } });
      await refusedWith('SUBSCRIPTION_CHANGE_NOT_ACTIVE');
      await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'PAST_DUE' } });
      await refusedWith('SUBSCRIPTION_CHANGE_NOT_ACTIVE');
    });
    it('at a provider that cannot do it', async () => {
      await subscribe('pro', { provider: 'paypal' });
      await refusedWith('SUBSCRIPTION_CHANGE_NOT_AVAILABLE');
    });
    it('to a plan that is off sale, unregistered, or not a subscription', async () => {
      await subscribe();
      await revisePlan({ id: plans.team!.id }, { active: false });
      await refusedWith('PLAN_INACTIVE', 'team', 400);
      await revisePlan({ id: plans.team!.id }, { active: true, metadata: {} });
      await refusedWith('SUBSCRIPTION_CHANGE_PLAN_NOT_READY');
      await seedPlan({ applicationId, slug: 'pack', name: 'Pack', kind: 'CREDIT', creditsAmount: 5 }, { currency: 'USD', amount: 500 });
      await refusedWith('SUBSCRIPTION_CHANGE_PLAN_NOT_RECURRING', 'pack');
    });
    it('to a plan with no price in its currency', async () => {
      await subscribe();
      await seedPlan({ applicationId, slug: 'euro', name: 'Euro', kind: 'SUBSCRIPTION' }, { currency: 'EUR', amount: 900 });
      await refusedWith('SUBSCRIPTION_CHANGE_CURRENCY_UNAVAILABLE', 'euro');
    });
    it('to an add-on of the plan it leaves', async () => {
      await subscribe();
      await prisma.plan.update({ where: { id: plans.team!.id }, data: { requiresPlanId: plans.pro!.id } });
      await refusedWith('BILLING_REQUIRED_PLAN_NOT_HELD');
    });
    it('with terms agreed for the plan it is on', async () => {
      await subscribe('pro', { entitlementOverrides: { 'FEATURE:projects': 50 } });
      await refusedWith('SUBSCRIPTION_CHANGE_CUSTOM_TERMS');
    });
    it("for somebody else's subscription", async () => {
      const sub = await subscribe();
      const other = await prisma.endUser.create({ data: { applicationId, email: 'other@example.com' } });
      await prisma.subscription.update({ where: { id: sub.id }, data: { endUserId: other.id } });
      await refusedWith('SUBSCRIPTION_NOT_FOUND', 'team', 404);
    });
  });
});
