/**
 * A Dodo Payments checkout from the public route: each price is registered as
 * one tax-inclusive Dodo product and reused, the checkout carries Rekey's
 * checkout id and Application in its metadata, and the provider's cancel and
 * refund calls send what Dodo's API reference asks for. Dodo is a stubbed
 * `fetch`.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Prisma, Subscription } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { RealDodoProvider } from '../src/modules/billing/providers/dodo.js';
import { updatePlanAndDefaultPrice } from '../src/modules/plans/default-price.js';
import { DODO_TEST_CREDENTIALS } from './fakes/billing-providers.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const REGISTERED = 'https://app.example';
const DODO_TEST_HOST = 'https://test.dodopayments.com';

interface SentRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function capture(input: unknown, init: RequestInit | undefined): SentRequest {
  return {
    method: init?.method ?? 'GET',
    url: String(input),
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
  };
}

describe('Dodo Payments checkout', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let liveKey: string;
  let sent: SentRequest[];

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

  beforeEach(async () => {
    sent = [];
    let products = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith(DODO_TEST_HOST)) return new Response('', { status: 200 });
      const request = capture(input, init);
      sent.push(request);
      if (url === `${DODO_TEST_HOST}/products`) return Response.json({ product_id: `pdt_${(products += 1)}` });
      if (url === `${DODO_TEST_HOST}/checkouts`) return Response.json({ session_id: 'cks_1', checkout_url: 'https://test.checkout.dodopayments.com/cks_1' });
      if (request.method === 'PATCH' && url.startsWith(`${DODO_TEST_HOST}/subscriptions/`)) return Response.json({});
      throw new Error(`unexpected Dodo request ${request.method} ${url}`);
    });
    const slug = `dodo-${Math.random().toString(36).slice(2, 8)}`;
    const operator = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: PASSWORD, workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    applicationId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${operator}` },
        payload: { name: `App ${slug}`, slug, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    liveKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/api-keys`,
        headers: { authorization: `Bearer ${operator}` },
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    await billingCredentialsService.upsertCredentials(applicationId, 'dodo', { ...DODO_TEST_CREDENTIALS }, { mode: 'test', currencies: ['USD'] });
    for (const payload of [
      { slug: 'pro', name: 'Pro', price: { currency: 'USD', amount: 1999 }, interval: 'MONTH' },
      { slug: 'pack', name: 'Pack', price: { currency: 'USD', amount: 500 }, kind: 'CREDIT', creditsAmount: 10 },
    ]) {
      const plan = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${applicationId}/plans`,
        headers: { authorization: `Bearer ${operator}` },
        payload,
      });
      expect(plan.statusCode, plan.body).toBe(201);
    }
    const current = await prisma.application.findUniqueOrThrow({ where: { id: applicationId } });
    await prisma.application.update({
      where: { id: applicationId },
      data: { authConfig: { ...(current.authConfig as Prisma.JsonObject), appUrl: `${REGISTERED}/account` } },
    });
  });

  function buyer(): Promise<string> {
    return app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email: `eu-${randomUUID()}@example.com`, password: PASSWORD },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
  }

  async function checkout(planSlug: string, token?: string) {
    token ??= await buyer();
    return app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': token },
      payload: { planSlug, provider: 'dodo', successUrl: `${REGISTERED}/account?paid=1`, cancelUrl: `${REGISTERED}/account` },
    });
  }

  it('registers the price as one tax-inclusive product, reuses it, and stamps the checkout', async () => {
    const first = await checkout('pro');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data.url).toBe('https://test.checkout.dodopayments.com/cks_1');
    expect((await checkout('pro')).statusCode).toBe(200);

    const products = sent.filter((r) => r.url.endsWith('/products'));
    expect(products).toHaveLength(1);
    expect(products[0]!.headers.authorization).toBe(`Bearer ${DODO_TEST_CREDENTIALS.apiKey}`);
    expect(products[0]!.body).toMatchObject({
      price: { type: 'recurring_price', currency: 'USD', price: 1999, tax_inclusive: true, purchasing_power_parity: false, payment_frequency_interval: 'Month' },
      tax_category: 'saas',
    });

    const checkouts = sent.filter((r) => r.url.endsWith('/checkouts'));
    expect(checkouts).toHaveLength(2);
    const body = checkouts[0]!.body!;
    expect(body.product_cart).toEqual([{ product_id: 'pdt_1', quantity: 1 }]);
    expect(body.return_url).toBe(`${REGISTERED}/account?paid=1`);
    expect(body.feature_flags).toMatchObject({ allow_discount_code: false, allow_currency_selection: false });
    const metadata = body.metadata as Record<string, string>;
    expect(metadata.rekey_application_id).toBe(applicationId);
    expect(checkouts[0]!.headers['idempotency-key']).toBe(metadata.rekey_checkout);

    const subscription = await prisma.subscription.findFirstOrThrow({ where: { applicationId, metadata: { path: ['checkoutSessionId'], equals: metadata.rekey_checkout! } } });
    expect(subscription).toMatchObject({ status: 'PENDING', provider: 'dodo' });
  });

  it('refuses a second checkout of a plan whose subscription is paused at Dodo, so resuming cannot bill twice', async () => {
    const token = await buyer();
    expect((await checkout('pro', token)).statusCode).toBe(200);
    const row = await prisma.subscription.findFirstOrThrow({ where: { applicationId } });
    await prisma.subscription.update({ where: { id: row.id }, data: { status: 'PENDING', providerSubId: 'sub_paused' } });
    const before = sent.filter((r) => r.url.endsWith('/checkouts')).length;

    const again = await checkout('pro', token);
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error).toMatchObject({ code: 'BILLING_SUBSCRIPTION_PAUSED', details: { subscriptionId: row.id } });
    expect(sent.filter((r) => r.url.endsWith('/checkouts'))).toHaveLength(before);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ providerSubId: 'sub_paused' });
  });

  it('lists a paused subscription after the live ones and cancels it at Dodo by the id the refusal names', async () => {
    const token = await buyer();
    const userHeaders = { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': token };
    expect((await checkout('pro', token)).statusCode).toBe(200);
    const paused = await prisma.subscription.findFirstOrThrow({ where: { applicationId } });
    await prisma.subscription.update({ where: { id: paused.id }, data: { status: 'PENDING', providerSubId: 'sub_paused' } });
    const pack = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug: 'pack' } } });
    const live = await prisma.subscription.create({
      data: { applicationId, endUserId: paused.endUserId, planId: pack.id, status: 'ACTIVE' },
    });

    const listed = await app.inject({ method: 'GET', url: '/api/v1/billing/subscriptions', headers: userHeaders });
    expect(listed.statusCode, listed.body).toBe(200);
    expect((listed.json().data.items as { id: string; status: string }[]).map((s) => [s.id, s.status])).toEqual([
      [live.id, 'ACTIVE'],
      [paused.id, 'PENDING'],
    ]);

    const refused = await checkout('pro', token);
    const subscriptionId = (refused.json().error.details as { subscriptionId: string }).subscriptionId;
    const cancel = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/subscription/cancel',
      headers: userHeaders,
      payload: { subscriptionId },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(cancel.json().data).toMatchObject({ id: paused.id, status: 'CANCELED' });
    expect(sent.filter((r) => r.method === 'PATCH').map((r) => [r.url, r.body])).toEqual([
      [`${DODO_TEST_HOST}/subscriptions/sub_paused`, { status: 'cancelled' }],
    ]);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: live.id } })).toMatchObject({ status: 'ACTIVE' });
  });

  it('registers a one-time price as a one-time product rather than charging an inline amount', async () => {
    const res = await checkout('pack');
    expect(res.statusCode, res.body).toBe(200);
    const product = sent.find((r) => r.url.endsWith('/products'))!;
    expect(product.body).toMatchObject({ price: { type: 'one_time_price', currency: 'USD', price: 500, tax_inclusive: true }, tax_category: 'digital_products' });
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug: 'pack' } }, include: { defaultPrice: true } });
    expect(plan.defaultPrice?.metadata).toMatchObject({ dodo: { planId: 'pdt_1', mode: 'test' } });
  });

  it('keeps the registration through a plan edit', async () => {
    expect((await checkout('pro')).statusCode).toBe(200);
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug: 'pro' } } });
    await updatePlanAndDefaultPrice(plan.id, { name: 'Pro, renamed' });
    const renamed = await prisma.planPrice.findUniqueOrThrow({ where: { id: plan.defaultPriceId! } });
    expect(renamed.metadata).toMatchObject({ dodo: { planId: 'pdt_1' } });

  });

  it('drops the registration when an unsold price is repriced in place, since the product charges the old amount', async () => {
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug: 'pack' } } });
    await prisma.planPrice.update({ where: { id: plan.defaultPriceId! }, data: { metadata: { dodo: { planId: 'pdt_old', mode: 'test' } } } });
    await updatePlanAndDefaultPrice(plan.id, {}, { price: { currency: 'USD', amount: 700 } });
    const repriced = await prisma.plan.findUniqueOrThrow({ where: { id: plan.id }, include: { defaultPrice: true } });
    expect(repriced.defaultPriceId).toBe(plan.defaultPriceId);
    expect(repriced.defaultPrice?.amount).toBe(700);
    expect(repriced.defaultPrice?.metadata).not.toHaveProperty('dodo');
  });

  it('registers the price again after the credentials move to the other mode', async () => {
    expect((await checkout('pro')).statusCode).toBe(200);
    await prisma.billingCredentials.update({ where: { applicationId_provider: { applicationId, provider: 'dodo' } }, data: { mode: 'live' } });
    const again = await checkout('pro');
    expect(again.statusCode, again.body).toBe(200);
    expect(sent.filter((r) => r.url.endsWith('/products'))).toHaveLength(2);
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug: 'pro' } }, include: { defaultPrice: true } });
    expect(plan.defaultPrice?.metadata).toMatchObject({ dodo: { planId: 'pdt_2', mode: 'live' } });
  });
});

describe('Dodo Payments cancellation and refunds', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stub(reply: (request: SentRequest) => Response): SentRequest[] {
    const requests: SentRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = capture(input, init);
      requests.push(request);
      return reply(request);
    });
    return requests;
  }

  const provider = (mode: 'test' | 'live' = 'test') => new RealDodoProvider(DODO_TEST_CREDENTIALS, mode);
  const subscription = { providerSubId: 'sub_1' } as Subscription;

  it('cancels at the period end by default and at once when asked, on the host of the credential mode', async () => {
    const requests = stub(() => Response.json({}));
    await provider('live').cancelSubscription({ subscription });
    await provider('live').cancelSubscription({ subscription, atPeriodEnd: false });
    expect(requests.map((r) => [r.method, r.url, r.body])).toEqual([
      ['PATCH', 'https://live.dodopayments.com/subscriptions/sub_1', { cancel_at_next_billing_date: true }],
      ['PATCH', 'https://live.dodopayments.com/subscriptions/sub_1', { status: 'cancelled' }],
    ]);
  });

  const inactiveThenStatus = (status: string) => (r: SentRequest) =>
    r.method === 'GET' ? Response.json({ subscription_id: 'sub_1', status }) : Response.json({ code: 'SUBSCRIPTION_INACTIVE', message: 'not live' }, { status: 409 });

  it('treats cancelling a subscription Dodo reports ended as done', async () => {
    const requests = stub(inactiveThenStatus('cancelled'));
    await expect(provider().cancelSubscription({ subscription })).resolves.toBeUndefined();
    expect(requests.map((r) => r.method)).toEqual(['PATCH', 'GET']);
  });

  it('does not treat a refused cancellation of a paused subscription as done, since it can still resume and bill', async () => {
    stub(inactiveThenStatus('paused'));
    await expect(provider().cancelSubscription({ subscription, atPeriodEnd: false })).rejects.toMatchObject({ code: 'BILLING_PROVIDER_REFUSED' });
  });

  it('refunds a whole payment without items, under the caller idempotency key', async () => {
    const requests = stub(() => Response.json({ refund_id: 'ref_1', status: 'succeeded', amount: 1999, currency: 'USD' }));
    const result = await provider().refundPayment({ providerPaymentId: 'pay_1', idempotencyKey: 'rekey-refund-1' });
    expect(requests[0]!.body).toEqual({ payment_id: 'pay_1' });
    expect(requests[0]!.headers['idempotency-key']).toBe('rekey-refund-1');
    expect(result).toEqual({ refundId: 'ref_1', amount: 1999, currency: 'USD', status: 'succeeded' });
  });

  it('refunds part of a payment as its one product, in the currency the buyer paid in', async () => {
    const requests = stub((r) =>
      r.method === 'GET'
        ? Response.json({ payment_id: 'pay_1', product_cart: [{ product_id: 'pdt_1', quantity: 1 }] })
        : Response.json({ refund_id: 'ref_2', status: 'pending', amount: 500, currency: 'EUR' }),
    );
    const result = await provider().refundPayment({ providerPaymentId: 'pay_1', amount: 500, currency: 'eur', idempotencyKey: 'k2' });
    expect(requests[1]!.body).toEqual({ payment_id: 'pay_1', items: [{ item_id: 'pdt_1', amount: 500 }], currency: 'EUR' });
    expect(result.status).toBe('pending');
  });

  it('refuses a partial refund of a payment that does not name exactly one product', async () => {
    const requests = stub(() => Response.json({ payment_id: 'pay_1', product_cart: [{ product_id: 'a' }, { product_id: 'b' }] }));
    await expect(provider().refundPayment({ providerPaymentId: 'pay_1', amount: 1, currency: 'USD', idempotencyKey: 'k3' })).rejects.toMatchObject({
      code: 'DODO_PARTIAL_REFUND_UNSUPPORTED',
    });
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('never puts the API key in a refusal', async () => {
    stub(() => Response.json({ code: 'INVALID_API_KEY', message: 'bad key' }, { status: 401 }));
    const refused = await provider().cancelSubscription({ subscription }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'BILLING_PROVIDER_REFUSED' });
    expect(JSON.stringify(refused)).not.toContain(DODO_TEST_CREDENTIALS.apiKey);
  });
});
