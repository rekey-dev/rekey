/**
 * The webhook URL the provider dialog tells an operator to paste must be a
 * route the API serves. Only Stripe, PayPal and Razorpay have their own
 * route; every other module, Tebex included, is served by the generic one.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BillingProviderDescriptor } from '@/lib/api';

vi.mock('@/lib/api', () => ({}));

const { webhookUrlFor } = await import('@/app/(authed)/applications/[id]/billing/shared');

const provider = (name: string, checkout = true) => ({ name, capabilities: { checkout } }) as unknown as BillingProviderDescriptor;

describe('provider webhook URL', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends Tebex and inbound-only modules to the generic route, and keeps the original routes', () => {
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://api.example.com');
    expect(webhookUrlFor(provider('tebex'), 'shop')).toBe('https://api.example.com/api/v1/webhooks/billing/tebex/shop');
    expect(webhookUrlFor(provider('external', false), 'shop')).toBe('https://api.example.com/api/v1/webhooks/billing/external/shop');
    expect(webhookUrlFor(provider('razorpay'), 'shop')).toBe('https://api.example.com/api/v1/billing/webhook/razorpay/shop');
  });
});
