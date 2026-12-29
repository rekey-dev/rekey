/** One product that sells to buyers with no account, and Stripe's side of paying it. */

import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import { prisma } from '../src/lib/prisma.js';
import { configureSandboxStripe } from './fakes/billing-credentials.js';

export const PRICE = 4999;
export const PASSWORD = 'pw-one-two-three';
export const RETURN_URLS = { successUrl: 'https://shop.example/thanks', cancelUrl: 'https://shop.example/' };

const stripe = new Stripe('sk_for_signing_only', { apiVersion: STRIPE_API_VERSION });

export type GuestShop = Awaited<ReturnType<typeof guestShop>>;

export async function guestShop(app: FastifyInstance, options: { guestCheckout?: boolean; stripe?: boolean } = {}) {
  const slug = `guest-${randomUUID().slice(0, 8)}`;
  const operatorToken = await app
    .inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `op-${slug}@example.com`, password: PASSWORD, workspaceName: `WS ${slug}` },
    })
    .then((r) => (r.json().data as { accessToken: string }).accessToken);
  const operator = (method: 'POST' | 'PATCH' | 'GET', path: string, payload?: object): Promise<LightMyRequestResponse> =>
    app.inject({
      method,
      url: `/api/v1/tenant/applications${path}`,
      headers: { authorization: `Bearer ${operatorToken}` },
      ...(payload !== undefined && { payload }),
    });

  const applicationId = (await operator('POST', '/', { name: 'Pixelforge', slug, enableBilling: true })).json().data.id as string;
  const secretKey = (await operator('POST', `/${applicationId}/api-keys`, { name: 'k', mode: 'live' })).json().data.rawKey as string;
  const { publicKey: publishableKey, tenantId } = await prisma.application.findUniqueOrThrow({
    where: { id: applicationId },
    select: { publicKey: true, tenantId: true },
  });
  if (options.stripe !== false) await configureSandboxStripe(applicationId);

  const setGuestCheckout = (guestCheckout: boolean) => operator('PATCH', `/${applicationId}/billing-config`, { guestCheckout });
  if (options.guestCheckout !== false) await setGuestCheckout(true);

  async function plan(payload: Record<string, unknown> = {}): Promise<{ id: string; slug: string }> {
    const res = await operator('POST', `/${applicationId}/plans`, {
      slug: 'pro',
      name: 'Pixelforge Pro',
      price: { currency: 'USD', amount: PRICE },
      kind: 'LICENSE',
      licenseKind: 'PERPETUAL',
      ...payload,
    });
    if (res.statusCode !== 201) throw new Error(`plan ${res.statusCode}: ${res.body}`);
    return res.json().data as { id: string; slug: string };
  }

  const buy = (payload: Record<string, unknown> = {}, remoteAddress?: string): Promise<LightMyRequestResponse> =>
    app.inject({
      method: 'POST',
      url: '/api/v1/billing/checkout/guest',
      headers: { authorization: `Bearer ${publishableKey}` },
      payload: { planSlug: 'pro', ...RETURN_URLS, ...payload },
      ...(remoteAddress !== undefined && { remoteAddress }),
    });

  /** Open a checkout and return the provider's session id. */
  async function open(payload: Record<string, unknown> = {}): Promise<string> {
    const res = await buy(payload);
    if (res.statusCode !== 200) throw new Error(`guest checkout ${res.statusCode}: ${res.body}`);
    return (res.json().data.url as string).split('/').pop()!;
  }

  const deliver = (type: string, object: Record<string, unknown>, eventId = `evt_${randomUUID()}`): Promise<LightMyRequestResponse> => {
    const payload = JSON.stringify({ id: eventId, object: 'event', type, data: { object } });
    return app.inject({
      method: 'POST',
      url: `/api/v1/billing/webhook/stripe/${slug}`,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_ci_only' }),
      },
      payload,
    });
  };

  const paidSession = (sessionId: string, email: string | null, overrides: Record<string, unknown> = {}) => ({
    id: sessionId,
    object: 'checkout.session',
    metadata: { applicationId },
    mode: 'payment',
    payment_status: 'paid',
    payment_intent: `pi_${sessionId}`,
    amount_total: PRICE,
    currency: 'usd',
    customer_email: null,
    customer_details: { email },
    ...overrides,
  });

  const pay = (sessionId: string, email: string | null, overrides: Record<string, unknown> = {}, eventId?: string) =>
    deliver('checkout.session.completed', paidSession(sessionId, email, overrides), eventId);

  async function signUp(email: string): Promise<{ id: string; accessToken: string }> {
    const data = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${secretKey}` },
        payload: { email, password: PASSWORD },
      })
    ).json().data as { accessToken: string; endUser: { id: string } };
    return { id: data.endUser.id, accessToken: data.accessToken };
  }

  return { applicationId, tenantId, slug, publishableKey, secretKey, operator, setGuestCheckout, plan, buy, open, deliver, pay, paidSession, signUp };
}
