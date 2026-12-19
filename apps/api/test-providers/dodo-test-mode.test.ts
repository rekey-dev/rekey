/**
 * Dodo Payments in test mode (test.dodopayments.com).
 *
 * Each run registers its plans as real test-mode products and opens real
 * checkout sessions. Nothing is paid, because no one completes a checkout.
 * Dodo has no delete for a product, so the products stay in the test account
 * under the harness prefix.
 */

import { afterAll, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import { dodoRequest } from '../src/modules/billing/providers/dodo-http.js';
import { RealDodoProvider } from '../src/modules/billing/providers/dodo.js';
import { plansService } from '../src/modules/plans/plans.service.js';
import { describeSandbox, dodoTestMode } from './support/credentials.js';
import { HARNESS_PREFIX, newRunId } from './support/naming.js';
import { closeSandboxApp, configureProvider, createFixture, startCheckout } from './support/fixture.js';

/** A well-formed signing secret. No webhook reaches this run, so it verifies nothing. */
const UNUSED_WEBHOOK_SECRET = `whsec_${Buffer.from('rekey-harness-unused-signing-key').toString('base64')}`;

describeSandbox('dodo', 'Dodo Payments in test mode', dodoTestMode, (creds) => {
  const runId = newRunId();

  afterAll(async () => {
    await closeSandboxApp();
  });

  async function registeredProduct(applicationId: string, slug: string): Promise<Record<string, unknown>> {
    const plan = await prisma.plan.findUniqueOrThrow({ where: { applicationId_slug: { applicationId, slug } } });
    const price = await prisma.planPrice.findUniqueOrThrow({ where: { id: plan.defaultPriceId! } });
    const productId = (price.metadata as { dodo?: { planId?: string } } | null)?.dodo?.planId;
    expect(productId).toMatch(/^pdt_/);
    return (await dodoRequest({ mode: 'test', apiKey: creds.apiKey }, 'GET', `/products/${productId}`)) as Record<string, unknown>;
  }

  it('registers a subscription and a one-time plan at their exact price and opens a checkout for each', async () => {
    const fixture = await createFixture('dodo-checkout');
    await configureProvider(fixture, 'dodo', { apiKey: creds.apiKey, webhookSecret: UNUSED_WEBHOOK_SECRET });
    await plansService.create({
      applicationId: fixture.applicationId,
      slug: 'dodo-monthly',
      name: `${HARNESS_PREFIX} Dodo monthly ${runId}`,
      price: { currency: 'USD', amount: 500 },
      interval: 'MONTH',
    });
    await plansService.create({
      applicationId: fixture.applicationId,
      slug: 'dodo-pack',
      name: `${HARNESS_PREFIX} Dodo pack ${runId}`,
      price: { currency: 'USD', amount: 300 },
      kind: 'CREDIT',
      creditsAmount: 10,
    });

    for (const slug of ['dodo-monthly', 'dodo-pack']) {
      const res = await startCheckout(fixture, { planSlug: slug, provider: 'dodo' });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.url).toMatch(/^https:\/\/[^/]*dodopayments\.com\//);
    }

    const monthly = await registeredProduct(fixture.applicationId, 'dodo-monthly');
    expect(monthly.price).toMatchObject({ type: 'recurring_price', price: 500, currency: 'USD', tax_inclusive: true, payment_frequency_interval: 'Month' });
    const pack = await registeredProduct(fixture.applicationId, 'dodo-pack');
    expect(pack.price).toMatchObject({ type: 'one_time_price', price: 300, currency: 'USD', tax_inclusive: true });
  });

  it('treats cancelling a subscription Dodo does not have as done, and names a refund it refuses', async () => {
    const dodo = new RealDodoProvider({ apiKey: creds.apiKey, webhookSecret: UNUSED_WEBHOOK_SECRET }, 'test');
    const subscription = { providerSubId: `sub_${HARNESS_PREFIX}_${runId}` } as Parameters<RealDodoProvider['cancelSubscription']>[0]['subscription'];
    await expect(dodo.cancelSubscription({ subscription, atPeriodEnd: true })).resolves.toBeUndefined();
    await expect(
      dodo.refundPayment({ providerPaymentId: `pay_${HARNESS_PREFIX}_${runId}`, idempotencyKey: `harness-${runId}` }),
    ).rejects.toMatchObject({ code: 'BILLING_PROVIDER_REFUSED' });
  });
});
