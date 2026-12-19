/**
 * A full refund and a renewal of one subscription take their locks in the
 * same order (payment, subscription, referral attribution), so applying
 * them at once never deadlocks.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { applyBillingEvent } from '../src/modules/billing/webhooks/apply.js';
import type { DomainBillingEvent } from '../src/modules/billing/providers/module-types.js';
import { attributeReferee } from '../src/modules/referrals/attribution.js';
import { twoCurrencyWorld, type TwoCurrencyWorld } from './two-currency-world.js';
import { invoicePaid, referralProgram, stripeEvent, subscribed } from './referral-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const RACERS = 8;

let app: FastifyInstance;
let w: TwoCurrencyWorld;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  w = await twoCurrencyWorld(app);
});

const fullRefund = (providerPaymentId: string) =>
  applyBillingEvent(
    {
      type: 'payment.refunded',
      providerEventId: `evt_${randomUUID()}`,
      applicationId: w.applicationId,
      providerPaymentId,
      providerSubscriptionId: null,
      amount: null,
      currency: 'usd',
      description: null,
      raw: {},
      refunds: [{ providerRefundId: `re_${providerPaymentId}`, amount: 2000, status: 'succeeded' }],
    } as DomainBillingEvent,
    { log: quiet, provider: 'stripe', note: vi.fn() },
  );

const renewal = (providerSubId: string, invoiceId: string) =>
  stripeEvent(app, w, 'invoice.paid', {
    id: invoiceId,
    subscription: providerSubId,
    amount_paid: 2000,
    currency: 'usd',
    billing_reason: 'subscription_cycle',
  });

it('full refunds and renewals of one referred subscription applied at once all succeed', async () => {
  const r = await referralProgram(w);
  const buyer = await w.newBuyer();
  await attributeReferee(prisma, { applicationId: w.applicationId, refereeEndUserId: buyer.id, code: r.code, source: 'API' });
  const sub = await subscribed(app, w, buyer);
  const paid: string[] = [];
  for (let i = 0; i < RACERS; i += 1) paid.push((await invoicePaid(app, w, sub, `in_paid_${i}`)).providerPaymentId!);

  const results = await Promise.allSettled([
    ...paid.map((id) => fullRefund(id)),
    ...paid.map((_, i) => renewal(sub, `in_renewal_${i}`)),
  ]);

  const failures = results.flatMap((res) =>
    res.status === 'rejected' ? [String(res.reason)] : res.value !== undefined && res.value.statusCode !== 200 ? [res.value.body] : [],
  );
  expect(failures).toEqual([]);
  expect(await prisma.payment.count({ where: { applicationId: w.applicationId, status: 'REFUNDED' } })).toBe(RACERS);
  expect(await prisma.payment.count({ where: { applicationId: w.applicationId, providerPaymentId: { startsWith: 'in_renewal_' } } })).toBe(RACERS);
});
