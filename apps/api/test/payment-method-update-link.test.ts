/**
 * A payer whose renewal failed gets a link to the provider's page where they
 * replace the card, and is sent back to a page the product registered.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { RealPaypalProvider } from '../src/modules/billing/providers/paypal.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { fakeStripe } from './fakes/billing-providers.js';
import { seedPlan } from './seed-plan.js';

operatorsConfirmTheirEmail();

describe('the payment method update link', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function payer(slug: string, sub: { provider?: string; providerSubId?: string; status?: 'PAST_DUE' | 'CANCELED' }) {
    const tenantToken = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    const applicationId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { name: `App ${slug}`, slug, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    await prisma.application.update({ where: { id: applicationId }, data: { hostedPortalEnabled: true } });
    const liveKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/api-keys`,
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { name: 'k', mode: 'live', scopes: ['auth:write', 'billing:read', 'billing:write'] },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    const session = await app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email: `eu-${slug}@example.com`, password: 'pw-one-two-three' },
      })
      .then((r) => r.json().data as { endUser: { id: string }; accessToken: string });
    const plan = await seedPlan(
      { applicationId, slug: `plan-${slug}`, name: 'Paid', interval: 'MONTH', active: true },
      { currency: 'usd', amount: 9900 },
    );
    const subscription = await prisma.subscription.create({
      data: {
        applicationId,
        endUserId: session.endUser.id,
        planId: plan.id,
        status: sub.status ?? 'PAST_DUE',
        currentPeriodEnd: new Date(Date.now() + 5 * 86_400_000),
        ...(sub.provider && { provider: sub.provider }),
        ...(sub.providerSubId && { providerSubId: sub.providerSubId }),
      },
    });
    const ask = (payload: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/billing/subscription/payment-update-link',
        headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': session.accessToken },
        payload,
      });
    return { ask, subscription, slug };
  }

  it("answers the provider's page for a past-due Stripe subscription and returns to the hosted portal", async () => {
    const { ask, subscription, slug } = await payer('pml-stripe', { provider: 'stripe', providerSubId: 'sub_pml_1' });
    const res = await ask();
    expect(res.statusCode).toBe(200);
    const data = res.json().data as { url: string; subscriptionId: string };
    expect(data.url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    expect(data.subscriptionId).toBe(subscription.id);
    expect(fakeStripe.lastPaymentUpdate?.providerSubId).toBe('sub_pml_1');
    expect(fakeStripe.lastPaymentUpdate?.returnUrl).toMatch(new RegExp(`/${slug}$`));
  });

  it('refuses a return page on an origin the product never registered', async () => {
    const { ask } = await payer('pml-return', { provider: 'stripe', providerSubId: 'sub_pml_2' });
    for (const returnUrl of ['https://elsewhere.example/after', 'javascript:alert(1)', 'not a url']) {
      const res = await ask({ returnUrl });
      expect(res.statusCode, returnUrl).toBe(400);
      expect(res.json().error.code).toBe('PAYMENT_UPDATE_RETURN_URL_INVALID');
    }
  });

  it('says so when the provider has no such page', async () => {
    const { ask } = await payer('pml-razorpay', { provider: 'razorpay', providerSubId: 'sub_rzp_3' });
    const res = await ask();
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_UPDATE_NOT_AVAILABLE');
    expect(res.json().error.fix).toContain('razorpay');
  });

  it("sends a PayPal payer to PayPal's automatic payments, in the mode the product is in", async () => {
    const { ask } = await payer('pml-paypal', { provider: 'paypal', providerSubId: 'I-PML3' });
    expect((await ask()).json().data.url).toBe('https://www.sandbox.paypal.com/myaccount/autopay/');
    const credentials = { clientId: 'c', clientSecret: 's', webhookId: 'w' };
    const url = async (mode: 'live' | 'test') => (await new RealPaypalProvider(credentials, mode).createPaymentUpdateLink()).url;
    expect(await url('live')).toBe('https://www.paypal.com/myaccount/autopay/');
    expect(await url('test')).toBe('https://www.sandbox.paypal.com/myaccount/autopay/');
  });

  it('finds nothing to update on an ended subscription, or on one that belongs to someone else', async () => {
    const ended = await payer('pml-ended', { provider: 'stripe', providerSubId: 'sub_pml_4', status: 'CANCELED' });
    expect((await ended.ask()).json().error.code).toBe('SUBSCRIPTION_NOT_FOUND');
    const other = await payer('pml-other', { provider: 'stripe', providerSubId: 'sub_pml_5' });
    const crossed = await other.ask({ subscriptionId: ended.subscription.id });
    expect(crossed.statusCode).toBe(404);
  });
});
