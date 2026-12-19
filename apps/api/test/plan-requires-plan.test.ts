/**
 * A plan that can only be bought after another one.
 *
 * Numbers merge by the highest value a subject holds, so a seller of extra
 * devices sells steps: "2 PCs" requires "1 PC", and so on. Asserted here: the
 * operator routes accept, clear and refuse the requirement; both plan lists
 * carry it; checkout refuses a buyer who does not currently hold the required
 * plan, before the provider is called or a row is written; and the operator
 * list warns about a step a buyer can skip.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { configureSandboxStripe } from './fakes/billing-credentials.js';
import { fakeStripe } from './fakes/billing-providers.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const WEBHOOK_SECRET = 'whsec_ci_only';
const STEP = 499;

const stripe = new Stripe('sk_for_signing_only', { apiVersion: STRIPE_API_VERSION });

describe('a plan that requires another plan', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let appSlug: string;
  let operator: string;
  let liveKey: string;
  let userAccess: string;
  let endUserId: string;

  const auth = () => ({ authorization: `Bearer ${operator}` });
  const plansUrl = () => `/api/v1/tenant/applications/${applicationId}/plans`;

  async function createStep(slug: string, devices: number, requiresPlan?: string) {
    const created = await app.inject({
      method: 'POST',
      url: plansUrl(),
      headers: auth(),
      payload: {
        slug,
        name: `Extra PC ${devices}`,
        kind: 'LICENSE',
        licenseKind: 'PERPETUAL',
        price: { currency: 'USD', amount: STEP },
        ...(requiresPlan !== undefined && { requiresPlan }),
      },
    });
    expect(created.statusCode).toBe(201);
    const put = await app.inject({
      method: 'PUT',
      url: `${plansUrl()}/${slug}/entitlements`,
      headers: auth(),
      payload: { kind: 'FEATURE', key: 'max_devices', valueType: 'INT', value: String(devices) },
    });
    expect(put.statusCode).toBe(200);
    return created.json().data as { requiresPlan: string | null };
  }

  const patch = (slug: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `${plansUrl()}/${slug}`, headers: auth(), payload });

  const checkout = (planSlug: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
      payload: { planSlug, provider: 'stripe', successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/cancel' },
    });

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

  /** Buy a plan and have Stripe report it paid. */
  async function buy(planSlug: string, paymentIntent: string): Promise<void> {
    const res = await checkout(planSlug);
    expect(res.statusCode).toBe(200);
    const sessionId = (res.json().data as { subscription: { metadata: { checkoutSessionId: string } } }).subscription.metadata
      .checkoutSessionId;
    const paid = await fireStripe('checkout.session.completed', {
      id: sessionId,
      mode: 'payment',
      payment_status: 'paid',
      payment_intent: paymentIntent,
      amount_total: STEP,
      currency: 'usd',
    });
    expect(paid.statusCode).toBe(200);
  }

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    appSlug = `requires-${Math.random().toString(36).slice(2, 8)}`;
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

    await createStep('pc_1', 1);
    expect((await createStep('pc_2', 2, 'pc_1')).requiresPlan).toBe('pc_1');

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

  describe('checkout', () => {
    it('refuses a buyer who does not hold the required plan, before the provider or any row', async () => {
      fakeStripe.lastCheckout = null;
      const res = await checkout('pc_2');

      expect(res.statusCode).toBe(409);
      const body = res.json() as { error: { code: string; fix: string; details: { requiredPlan: { slug: string; name: string } } } };
      expect(body.error.code).toBe('BILLING_REQUIRED_PLAN_NOT_HELD');
      expect(body.error.details.requiredPlan).toEqual({ slug: 'pc_1', name: 'Extra PC 1' });
      expect(body.error.fix).toContain('planSlug "pc_1"');
      expect(fakeStripe.lastCheckout).toBeNull();
      expect(await prisma.subscription.count({ where: { applicationId } })).toBe(0);
    });

    it('sells the step to a buyer whose paid purchase of the required plan is live', async () => {
      await buy('pc_1', 'pi_step_one');

      expect((await checkout('pc_2')).statusCode).toBe(200);
    });

    it('stops counting the required plan once it is canceled or expired', async () => {
      await buy('pc_1', 'pi_step_one');
      for (const status of ['CANCELED', 'EXPIRED'] as const) {
        await prisma.subscription.updateMany({ where: { applicationId, endUserId }, data: { status } });

        const res = await checkout('pc_2');
        expect(res.statusCode).toBe(409);
        expect((res.json() as { error: { code: string } }).error.code).toBe('BILLING_REQUIRED_PLAN_NOT_HELD');
      }
    });

    it('stops counting a required plan whose purchase was refunded in full', async () => {
      await buy('pc_1', 'pi_step_one');
      expect((await entitlementsService.resolveGrants(applicationId, endUserId)).features.max_devices).toBe(1);

      const refunded = await fireStripe('charge.refunded', {
        id: 'ch_step_one',
        object: 'charge',
        amount: STEP,
        amount_refunded: STEP,
        currency: 'usd',
        payment_intent: 'pi_step_one',
      });
      expect(refunded.statusCode).toBe(200);

      expect((await entitlementsService.resolveGrants(applicationId, endUserId)).features.max_devices).toBeUndefined();
      const res = await checkout('pc_2');
      expect(res.statusCode).toBe(409);
      expect((res.json() as { error: { code: string } }).error.code).toBe('BILLING_REQUIRED_PLAN_NOT_HELD');
    });

    it('refuses a free plan on the self-serve free tier to a buyer who does not hold the required plan', async () => {
      const created = await app.inject({
        method: 'POST',
        url: plansUrl(),
        headers: auth(),
        payload: { slug: 'loyal', name: 'Loyal', kind: 'SUBSCRIPTION', requiresPlan: 'pc_1' },
      });
      expect(created.statusCode, created.body).toBe(201);
      const subscribe = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/billing/subscribe',
          headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
          payload: { planSlug: 'loyal' },
        });

      const refused = await subscribe();
      expect(refused.statusCode).toBe(409);
      expect((refused.json() as { error: { code: string } }).error.code).toBe('BILLING_REQUIRED_PLAN_NOT_HELD');

      await buy('pc_1', 'pi_step_one');
      expect((await subscribe()).statusCode).toBe(201);
    });

    it('sells the step to anyone once the requirement is cleared', async () => {
      const cleared = await patch('pc_2', { requiresPlan: null });
      expect(cleared.statusCode).toBe(200);
      expect((cleared.json().data as { requiresPlan: string | null }).requiresPlan).toBeNull();

      expect((await checkout('pc_2')).statusCode).toBe(200);
    });
  });

  describe('previews', () => {
    type Requirement = { plan: { slug: string; name: string }; met: boolean | null } | null;
    const routing = async (plan: string, withBuyer = true): Promise<Requirement> => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/billing/checkout/preview`,
        headers: auth(),
        payload: { country: 'US', plan, ...(withBuyer && { endUserId }) },
      });
      expect(res.statusCode, res.body).toBe(200);
      return (res.json().data as { items: Array<{ requirement: Requirement }> }).items[0]!.requirement;
    };
    const required = { slug: 'pc_1', name: 'Extra PC 1' };

    it('report no requirement for a plan with none', async () => {
      expect(await routing('pc_1')).toBeNull();
    });

    it('report the requirement unmet, then met once bought, then unmet once it is no longer held', async () => {
      expect(await routing('pc_2')).toEqual({ plan: required, met: false });

      await buy('pc_1', 'pi_step_one');
      expect(await routing('pc_2')).toEqual({ plan: required, met: true });

      const stepOne = await prisma.subscription.findFirstOrThrow({ where: { applicationId, endUserId, plan: { slug: 'pc_1' } } });
      const canceled = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/end-users/${endUserId}/subscriptions/${stepOne.id}/cancel`,
        headers: auth(),
        payload: { atPeriodEnd: false },
      });
      expect(canceled.statusCode, canceled.body).toBe(200);
      expect(await routing('pc_2')).toEqual({ plan: required, met: false });
    });

    it('name the requirement without judging it when no end user is named', async () => {
      expect(await routing('pc_2', false)).toEqual({ plan: required, met: null });
    });

    it('carry the requirement on the coupon quote, judged for the buyer', async () => {
      const coupon = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/coupons`,
        headers: auth(),
        payload: { code: 'HALF', discountType: 'PERCENT', basisPoints: 5000 },
      });
      expect(coupon.statusCode, coupon.body).toBe(201);
      const quote = async (planSlug: string) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/billing/coupons/validate',
          headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': userAccess },
          payload: { code: 'HALF', planSlug, provider: 'stripe' },
        });
        expect(res.statusCode, res.body).toBe(200);
        return (res.json().data as { requirement: Requirement }).requirement;
      };

      expect(await quote('pc_1')).toBeNull();
      expect(await quote('pc_2')).toEqual({ plan: required, met: false });
      await buy('pc_1', 'pi_step_one');
      expect(await quote('pc_2')).toEqual({ plan: required, met: true });
    });
  });

  describe('operator routes', () => {
    it.each([
      ['the plan itself', 'pc_2', 'pc_2'],
      ['a plan that already requires it', 'pc_1', 'pc_2'],
      ['a plan that is not in this Application', 'pc_2', 'pc_nowhere'],
    ])('refuses %s', async (_label, slug, requiresPlan) => {
      const res = await patch(slug, { requiresPlan });

      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe('PLAN_REQUIREMENT_INVALID');
    });

    it('refuses a cycle through a chain of plans', async () => {
      await createStep('pc_3', 3, 'pc_2');

      const res = await patch('pc_1', { requiresPlan: 'pc_3' });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe('PLAN_REQUIREMENT_INVALID');
    });

    it('answers a create naming its own slug as a requirement for what it is', async () => {
      const create = (slug: string) =>
        app.inject({
          method: 'POST',
          url: plansUrl(),
          headers: auth(),
          payload: { slug, name: 'Again', kind: 'LICENSE', licenseKind: 'PERPETUAL', requiresPlan: slug },
        });

      const unknown = await create('pc_9');
      expect(unknown.statusCode).toBe(400);
      expect((unknown.json() as { error: { code: string } }).error.code).toBe('PLAN_REQUIREMENT_INVALID');

      const taken = await create('pc_1');
      expect(taken.statusCode).toBe(409);
      expect((taken.json() as { error: { code: string } }).error.code).toBe('PLAN_SLUG_TAKEN');
    });
  });

  describe('the default plan', () => {
    const nominate = (defaultPlanSlug: string) =>
      app.inject({ method: 'PATCH', url: `/api/v1/tenant/applications/${applicationId}/billing-config`, headers: auth(), payload: { defaultPlanSlug } });
    const createFree = (slug: string, requiresPlan?: string) =>
      app.inject({
        method: 'POST',
        url: plansUrl(),
        headers: auth(),
        payload: { slug, name: slug, kind: 'SUBSCRIPTION', ...(requiresPlan !== undefined && { requiresPlan }) },
      });
    const codeOf = (res: { json: () => unknown }) => (res.json() as { error: { code: string; fix: string } }).error;

    it('cannot be given a requirement', async () => {
      expect((await createFree('free')).statusCode).toBe(201);
      expect((await nominate('free')).statusCode).toBe(200);

      const res = await patch('free', { requiresPlan: 'pc_1' });
      expect(res.statusCode).toBe(409);
      expect(codeOf(res).code).toBe('DEFAULT_PLAN_HAS_REQUIREMENT');
      expect(codeOf(res).fix).toContain('defaultPlanSlug');
    });

    it('cannot be a plan that has a requirement', async () => {
      expect((await createFree('loyal', 'pc_1')).statusCode).toBe(201);

      const res = await nominate('loyal');
      expect(res.statusCode).toBe(409);
      expect(codeOf(res).code).toBe('DEFAULT_PLAN_HAS_REQUIREMENT');
      expect(codeOf(res).fix).toContain('"requiresPlan": null');
    });
  });

  describe('requirement loops under concurrent edits', () => {
    it('refuses exactly one of eight edits closing a ring at once', async () => {
      const ring = Array.from({ length: 8 }, (_, i) => `ring_${i}`);
      for (const slug of ring) await createStep(slug, 1);

      const results = await Promise.all(ring.map((slug, i) => patch(slug, { requiresPlan: ring[(i + 1) % ring.length] })));

      expect(results.filter((r) => r.statusCode === 400)).toHaveLength(1);
      const listed = await app.inject({ method: 'GET', url: plansUrl(), headers: auth() });
      const next = new Map((listed.json().data as { items: Array<{ slug: string; requiresPlan: string | null }> }).items.map((p) => [p.slug, p.requiresPlan]));
      let at: string | null | undefined = 'ring_0';
      const seen = new Set<string>();
      while (at && !seen.has(at)) {
        seen.add(at);
        at = next.get(at);
      }
      expect(at).toBeNull();
    });
  });

  describe('plan lists', () => {
    type Warned = { slug: string; ladderWarnings: Array<{ kind: string; requiredPlan?: { slug: string; name: string } }> };
    const notOnSale = async (slug: string) => {
      const res = await app.inject({ method: 'GET', url: plansUrl(), headers: auth() });
      const plan = (res.json().data as { items: Warned[] }).items.find((p) => p.slug === slug);
      return plan?.ladderWarnings.filter((w) => w.kind === 'REQUIRED_PLAN_NOT_ON_SALE');
    };

    it('warns when the required plan is archived after the requirement was set', async () => {
      expect(await notOnSale('pc_2')).toEqual([]);
      expect((await patch('pc_1', { active: false })).statusCode).toBe(200);

      expect(await notOnSale('pc_2')).toEqual([{ kind: 'REQUIRED_PLAN_NOT_ON_SALE', requiredPlan: { slug: 'pc_1', name: 'Extra PC 1' } }]);
    });

    it('warns when the requirement is set to a plan already archived', async () => {
      await createStep('pc_old', 1);
      expect((await patch('pc_old', { active: false })).statusCode).toBe(200);
      await createStep('pc_after_old', 2, 'pc_old');

      expect(await notOnSale('pc_after_old')).toEqual([{ kind: 'REQUIRED_PLAN_NOT_ON_SALE', requiredPlan: { slug: 'pc_old', name: 'Extra PC 1' } }]);
    });

    it('carries requiresPlan on the public catalogue', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/billing/plans',
        headers: { authorization: `Bearer ${liveKey}` },
      });
      expect(res.statusCode).toBe(200);
      const items = (res.json().data as { items: Array<{ slug: string; requiresPlan: string | null }> }).items;
      expect(Object.fromEntries(items.map((p) => [p.slug, p.requiresPlan]))).toEqual({ pc_1: null, pc_2: 'pc_1' });
    });

    it('warns on a step a buyer can take without paying for the cheaper one', async () => {
      await createStep('pc_3', 3);

      const res = await app.inject({ method: 'GET', url: plansUrl(), headers: auth() });
      expect(res.statusCode).toBe(200);
      type Listed = { slug: string; ladderWarnings: Array<{ feature: string; otherPlan: { slug: string } }> };
      const bySlug = new Map((res.json().data as { items: Listed[] }).items.map((p) => [p.slug, p.ladderWarnings]));
      expect(bySlug.get('pc_1')).toEqual([]);
      expect(bySlug.get('pc_2')).toEqual([]);
      expect(bySlug.get('pc_3')?.map((w) => [w.feature, w.otherPlan.slug])).toEqual([
        ['max_devices', 'pc_2'],
        ['max_devices', 'pc_1'],
      ]);

      await patch('pc_3', { requiresPlan: 'pc_2' });
      const after = await app.inject({ method: 'GET', url: plansUrl(), headers: auth() });
      expect((after.json().data as { items: Listed[] }).items.every((p) => p.ladderWarnings.length === 0)).toBe(true);
    });
  });
});
