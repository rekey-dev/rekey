/**
 * Renewals of one subscription can land together, and Stripe can deliver one
 * paid invoice more than once at the same moment. Every delivery must be
 * acknowledged, and each invoice recorded and commissioned once.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { attributeReferee } from '../src/modules/referrals/attribution.js';
import { twoCurrencyWorld, type TwoCurrencyWorld } from './two-currency-world.js';
import { ledgerOf, referralProgram, stripeEvent, subscribed } from './referral-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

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

async function referredSubscription() {
  const r = await referralProgram(w, { basisPoints: 2000 });
  const buyer = await w.newBuyer();
  await attributeReferee(prisma, { applicationId: w.applicationId, refereeEndUserId: buyer.id, code: r.code, source: 'API' });
  return { partnerId: r.partnerId, providerSubId: await subscribed(app, w, buyer) };
}

const paid = (providerSubId: string, invoiceId: string, periodEnd: number) =>
  stripeEvent(app, w, 'invoice.paid', {
    id: invoiceId,
    subscription: providerSubId,
    amount_paid: 2000,
    currency: 'usd',
    billing_reason: 'subscription_cycle',
    lines: { data: [{ period: { end: periodEnd } }] },
  });

describe('concurrent invoice deliveries for one subscription', () => {
  it('eight renewals each delivered twice, all at once, are all acknowledged, each recorded and commissioned once, and the period ends at the latest', async () => {
    const { partnerId, providerSubId } = await referredSubscription();
    const base = Math.floor(Date.now() / 1000);
    const invoices = Array.from({ length: RACERS }, (_, i) => ({ id: `in_${randomUUID().slice(0, 8)}`, periodEnd: base + (i + 1) * 30 * 86_400 }));

    const responses = await Promise.all([...invoices, ...invoices].map((inv) => paid(providerSubId, inv.id, inv.periodEnd)));

    expect(responses.map((r) => r.statusCode)).toEqual(Array(2 * RACERS).fill(200));
    const payments = await prisma.payment.findMany({ where: { applicationId: w.applicationId, providerPaymentId: { in: invoices.map((i) => i.id) } } });
    expect(payments).toHaveLength(invoices.length);
    const ledger = await ledgerOf(partnerId);
    expect(ledger.map((e) => e.paymentId).sort()).toEqual(payments.map((p) => p.id).sort());
    expect(ledger.every((e) => e.kind === 'ACCRUAL' && e.amount === 400)).toBe(true);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: payments[0]!.subscriptionId! } });
    expect(sub.currentPeriodEnd?.getTime()).toBe(invoices.at(-1)!.periodEnd * 1000);
  });
});
