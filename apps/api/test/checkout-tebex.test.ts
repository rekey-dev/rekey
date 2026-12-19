/**
 * A Tebex checkout from the public route to the webhook that completes it:
 * the buyer address a secret-key caller declares reaches Tebex, never the
 * caller's own, and the checkout id Rekey put in `custom` is what the signed
 * webhook is matched on. Tebex is a stubbed `fetch`.
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { TEBEX_TEST_CREDENTIALS } from './fakes/billing-providers.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const REGISTERED = 'https://app.example';
const BUYER_ADDRESS = '198.51.100.7';
const SERVER_ADDRESS = '203.0.113.50';

describe('Tebex checkout', () => {
  let app: FastifyInstance;
  let applicationId: string;
  let slug: string;
  let liveKey: string;
  let sentCheckout: Record<string, unknown> | null;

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
    sentCheckout = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === 'https://headless.tebex.io/api/accounts/abcd-ci') {
        return Response.json({ data: { id: 1, currency: 'USD' } });
      }
      if (url === 'https://checkout.tebex.io/api/checkout') {
        sentCheckout = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ ident: 'b1', links: { checkout: 'https://pay.tebex.io/b1' } });
      }
      if (url.includes('tebex')) throw new Error(`unexpected Tebex request ${url}`);
      return new Response('', { status: 200 });
    });
    slug = `tbx-${Math.random().toString(36).slice(2, 8)}`;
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
    await billingCredentialsService.upsertCredentials(applicationId, 'tebex', { ...TEBEX_TEST_CREDENTIALS }, { mode: 'test', currencies: ['USD'] });
    const plan = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${applicationId}/plans`,
      headers: { authorization: `Bearer ${operator}` },
      payload: { slug: 'pro', name: 'Pro', price: { currency: 'USD', amount: 1999 }, interval: 'MONTH' },
    });
    expect(plan.statusCode, plan.body).toBe(201);
    const current = await prisma.application.findUniqueOrThrow({ where: { id: applicationId } });
    await prisma.application.update({
      where: { id: applicationId },
      data: { authConfig: { ...(current.authConfig as Prisma.JsonObject), appUrl: `${REGISTERED}/account` } },
    });
  });

  async function buyerToken(): Promise<string> {
    return app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email: `eu-${randomUUID()}@example.com`, password: PASSWORD },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
  }

  function checkout(token: string, network: { remoteAddress: string; headers?: Record<string, string> }) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout',
      remoteAddress: network.remoteAddress,
      headers: { authorization: `Bearer ${liveKey}`, 'x-rekey-user-token': token, ...network.headers },
      payload: { planSlug: 'pro', provider: 'tebex', successUrl: `${REGISTERED}/account?paid=1`, cancelUrl: `${REGISTERED}/account` },
    });
  }

  it('sends the buyer address the server declared to Tebex, and the signed webhook completes that checkout', async () => {
    const res = await checkout(await buyerToken(), { remoteAddress: SERVER_ADDRESS, headers: { 'x-rekey-client-ip': BUYER_ADDRESS } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.url).toBe('https://pay.tebex.io/b1');
    const basket = sentCheckout!.basket as { ip: string };
    expect(basket.ip).toBe(BUYER_ADDRESS);
    const packageCustom = (sentCheckout!.items as Array<{ package: { custom: Record<string, string> } }>)[0]!.package.custom;

    const subscription = await prisma.subscription.findFirstOrThrow({ where: { applicationId } });
    expect(subscription.status).toBe('PENDING');

    const sample = JSON.parse(readFileSync(new URL('./fixtures/tebex/payment-subject.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const product = (sample.products as Array<Record<string, unknown>>)[0]!;
    const initial = {
      ...sample,
      transaction_id: 'tbx-wire-1',
      status: { id: 1, description: 'Complete' },
      recurring_payment_reference: 'tbx-r-wire',
      coupons: [],
      gift_cards: [],
      products: [{ ...product, paid_price: { amount: 19.99, currency: 'USD' }, custom: packageCustom }],
    };
    const event = {
      id: 'evt-wire-start',
      type: 'recurring-payment.started',
      subject: { reference: 'tbx-r-wire', next_payment_at: '2099-01-01T00:00:00.000000Z', status: { id: 2 }, initial_payment: initial, last_payment: initial },
    };
    const raw = JSON.stringify(event);
    const signature = createHmac('sha256', TEBEX_TEST_CREDENTIALS.webhookSecret)
      .update(createHash('sha256').update(raw).digest('hex'))
      .digest('hex');
    const delivered = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/tebex/${slug}`,
      remoteAddress: '54.87.231.232',
      headers: { 'content-type': 'application/json', 'x-signature': signature },
      payload: raw,
    });
    expect(delivered.statusCode, delivered.body).toBe(200);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: subscription.id } })).toMatchObject({
      status: 'ACTIVE',
      providerSubId: 'tbx-r-wire',
    });
    expect(await prisma.payment.findFirstOrThrow({ where: { providerPaymentId: 'tbx-wire-1' } })).toMatchObject({
      amount: 1999,
      currency: 'USD',
      subscriptionId: subscription.id,
    });
  });

  it('refuses a secret-key checkout that declares no buyer address rather than send the server\'s own, and calls Tebex for nothing', async () => {
    const res = await checkout(await buyerToken(), { remoteAddress: SERVER_ADDRESS });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('TEBEX_BUYER_ADDRESS_REQUIRED');
    expect(sentCheckout).toBeNull();
  });
});
