/**
 * The Stripe adapter opens the customer portal on "update payment method"
 * for the subscription's customer, and makes its own portal settings when
 * the account has none.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RealStripeProvider } from '../src/modules/billing/providers/stripe-real.js';

const stub = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; params: Record<string, unknown> }>,
  hasDefaultConfiguration: true,
}));

vi.mock('stripe', () => {
  class FakeStripe {
    subscriptions = {
      retrieve: async (id: string) => ({ id, customer: 'cus_42' }),
    };
    billingPortal = {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          stub.calls.push({ op: 'sessions.create', params });
          if (!stub.hasDefaultConfiguration && params.configuration === undefined) {
            throw new Error(
              'No configuration provided and your live mode default configuration has not been created.',
            );
          }
          return { url: 'https://billing.stripe.com/p/session/live_1' };
        },
      },
      configurations: {
        create: async (params: Record<string, unknown>) => {
          stub.calls.push({ op: 'configurations.create', params });
          return { id: 'bpc_1' };
        },
      },
    };
  }
  return { default: FakeStripe };
});

describe("Stripe's payment method update page", () => {
  const provider = (): RealStripeProvider =>
    new RealStripeProvider({ apiKey: 'sk_test_x', webhookSecret: 'whsec_x', publishableKey: 'pk_test_x' });
  const input = { providerSubId: 'sub_1', returnUrl: 'https://portal.example/acme' };

  beforeEach(() => {
    stub.calls.length = 0;
    stub.hasDefaultConfiguration = true;
  });

  it("opens the portal for the subscription's customer, straight on the card form, and comes back to the return page", async () => {
    expect(await provider().createPaymentUpdateLink(input)).toEqual({ url: 'https://billing.stripe.com/p/session/live_1' });
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]!.params).toMatchObject({
      customer: 'cus_42',
      return_url: input.returnUrl,
      flow_data: { type: 'payment_method_update', after_completion: { type: 'redirect', redirect: { return_url: input.returnUrl } } },
    });
  });

  it('makes portal settings with card update on when the account has none, then opens the page', async () => {
    stub.hasDefaultConfiguration = false;
    expect((await provider().createPaymentUpdateLink(input)).url).toBe('https://billing.stripe.com/p/session/live_1');
    expect(stub.calls.map((c) => c.op)).toEqual(['sessions.create', 'configurations.create', 'sessions.create']);
    expect(stub.calls[1]!.params).toMatchObject({ features: { payment_method_update: { enabled: true } } });
    expect(stub.calls[2]!.params.configuration).toBe('bpc_1');
  });

  it('passes on any other refusal', async () => {
    const p = provider();
    vi.spyOn((p as unknown as { stripe: { billingPortal: { sessions: { create: unknown } } } }).stripe.billingPortal.sessions, 'create' as never).mockRejectedValue(
      new Error('No such customer') as never,
    );
    await expect(p.createPaymentUpdateLink(input)).rejects.toThrow('No such customer');
  });
});
