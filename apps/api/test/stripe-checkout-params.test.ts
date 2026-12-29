/**
 * What `RealStripeProvider` asks Stripe for, with the SDK stubbed.
 *
 * Checkout must not pin `payment_method_types`: a pinned `['card']` hides Link
 * and every method the operator enabled in their Stripe account. And a webhook
 * endpoint Rekey registers must pin the API version its client speaks, or its
 * events arrive in the account's default version, whose shapes can differ.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EndUser } from '@prisma/client';
import { pricedPlanFixture as pricedPlan, type FixturePlan } from './priced-plan-fixture.js';
import { RealStripeProvider } from '../src/modules/billing/providers/stripe-real.js';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import type { CheckoutSessionInput } from '../src/modules/billing/providers/types.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const spy = vi.hoisted(() => ({
  sessions: [] as Record<string, unknown>[],
  endpoints: [] as Record<string, unknown>[],
}));

vi.mock('stripe', () => {
  class FakeStripe {
    checkout = {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          spy.sessions.push(params);
          return { id: 'cs_fake', url: 'https://checkout.stripe.test/cs_fake' };
        },
      },
    };
    webhookEndpoints = {
      list: async () => ({ data: [] }),
      del: async () => ({}),
      create: async (params: Record<string, unknown>) => {
        spy.endpoints.push(params);
        return { id: 'we_fake', secret: 'whsec_fake' };
      },
    };
  }
  return { default: FakeStripe };
});

function input(): CheckoutSessionInput {
  return {
    application: { id: 'app_1', slug: 'app' },
    endUser: { id: 'eu_1', email: 'buyer@example.com' } as unknown as EndUser,
    plan: pricedPlan({
      id: 'pl_1',
      applicationId: 'app_1',
      slug: 'pro',
      name: 'Pro',
      amount: 5000,
      currency: 'USD',
      interval: 'MONTH',
      metadata: { stripe: { priceId: 'price_fake' } },
    } as unknown as FixturePlan, null),
    successUrl: 'https://app.example/ok',
    cancelUrl: 'https://app.example/cancel',
  };
}

const provider = (): RealStripeProvider =>
  new RealStripeProvider({ apiKey: 'sk_test_x', webhookSecret: 'whsec_x' });

describe('Stripe checkout offers the account’s payment methods', () => {
  beforeEach(() => {
    spy.sessions.length = 0;
  });

  it('a subscription session does not pin payment_method_types', async () => {
    await provider().createCheckoutSession(input());
    expect(spy.sessions).toHaveLength(1);
    expect(spy.sessions[0]).toMatchObject({ mode: 'subscription', line_items: [{ price: 'price_fake', quantity: 1 }] });
    expect(spy.sessions[0]).not.toHaveProperty('payment_method_types');
  });
});

describe('a Stripe checkout for a buyer with no account', () => {
  it('asks Stripe’s page for the address, names no end user, and routes the refund home', async () => {
    spy.sessions.length = 0;
    const { endUser: _nobody, ...guest } = input();
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');
    await provider().createGuestCheckout({ ...guest, expiresAt });
    expect(spy.sessions).toHaveLength(1);
    expect(spy.sessions[0]).toMatchObject({
      mode: 'payment',
      metadata: { applicationId: 'app_1', planId: 'pl_1' },
      payment_intent_data: { metadata: { applicationId: 'app_1', planId: 'pl_1' } },
      expires_at: expiresAt.getTime() / 1000,
      success_url: 'https://app.example/ok',
    });
    expect(spy.sessions[0]).not.toHaveProperty('customer_email');
    expect(JSON.stringify(spy.sessions[0])).not.toContain('endUserId');
  });
});

describe('Stripe webhook registration', () => {
  beforeEach(() => {
    spy.endpoints.length = 0;
  });

  it('pins the endpoint to the client’s API version and subscribes async payment success', async () => {
    const result = await provider().registerWebhook('https://api.example/api/v1/billing/webhook/stripe/app');
    expect(result).toEqual({ webhookId: 'we_fake', secret: 'whsec_fake' });
    expect(spy.endpoints).toHaveLength(1);
    expect(spy.endpoints[0]).toMatchObject({ api_version: STRIPE_API_VERSION });
    expect(STRIPE_API_VERSION).toBe('2026-09-30.endive');
    expect(spy.endpoints[0]!.enabled_events).toEqual(
      expect.arrayContaining([
        'checkout.session.completed',
        'checkout.session.async_payment_succeeded',
        'checkout.session.async_payment_failed',
      ]),
    );
  });
});
