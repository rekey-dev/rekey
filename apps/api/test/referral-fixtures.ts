/**
 * A referral program on a two-currency world, and a buyer who pays for `pro`
 * through Stripe webhooks, so commission is accrued and reversed by the same
 * writes production uses.
 */

import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { Prisma } from '@prisma/client';
import Stripe from 'stripe';
import { prisma } from '../src/lib/prisma.js';
import { STRIPE_API_VERSION } from '../src/modules/billing/providers/stripe-api-version.js';
import type { Buyer, TwoCurrencyWorld } from './two-currency-world.js';

const stripe = new Stripe('sk_for_signing_only', { apiVersion: STRIPE_API_VERSION });

export interface ReferralSetup {
  programId: string;
  partner: Buyer;
  partnerId: string;
  code: string;
}

/**
 * @example
 *   const r = await referralProgram(w, { basisPoints: 2000 });
 */
export async function referralProgram(
  w: TwoCurrencyWorld,
  terms: Partial<Prisma.ReferralProgramUncheckedCreateInput> = {},
): Promise<ReferralSetup> {
  const program = await prisma.referralProgram.create({
    data: {
      applicationId: w.applicationId,
      key: `p${randomUUID().slice(0, 6)}`,
      name: 'Partners',
      commissionKind: 'PERCENT',
      basisPoints: 2000,
      appliesTo: 'RECURRING',
      ...terms,
    },
  });
  const partner = await w.newBuyer();
  const row = await prisma.referralPartner.create({
    data: { applicationId: w.applicationId, programId: program.id, endUserId: partner.id, status: 'APPROVED' },
  });
  const code = `c${randomUUID().slice(0, 8)}`;
  await prisma.referralCode.create({ data: { applicationId: w.applicationId, partnerId: row.id, code } });
  return { programId: program.id, partner, partnerId: row.id, code };
}

export function stripeEvent(app: FastifyInstance, w: TwoCurrencyWorld, type: string, object: Record<string, unknown>): Promise<LightMyRequestResponse> {
  const payload = JSON.stringify({
    id: `evt_${randomUUID()}`,
    object: 'event',
    type,
    created: Math.floor(Date.now() / 1000),
    data: { object: { metadata: { applicationId: w.applicationId }, ...object } },
  });
  return app.inject({
    method: 'POST',
    url: `/api/v1/billing/webhook/stripe/${w.slug}`,
    headers: {
      'content-type': 'application/json',
      'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_ci_only' }),
    },
    payload,
  });
}

/** A subscription to `pro` for `buyer`, live through checkout completion. Returns the provider's subscription id. */
export async function subscribed(app: FastifyInstance, w: TwoCurrencyWorld, buyer: Buyer): Promise<string> {
  const { row } = await w.sessionOf(await w.checkout({}, { buyer }));
  const providerSubId = `sub_${randomUUID().slice(0, 8)}`;
  const done = await stripeEvent(app, w, 'checkout.session.completed', { id: row.providerSessionId, mode: 'subscription', subscription: providerSubId });
  expect(done.statusCode, done.body).toBe(200);
  return providerSubId;
}

/** One paid invoice of `amount` USD cents on that subscription. */
export async function invoicePaid(app: FastifyInstance, w: TwoCurrencyWorld, providerSubId: string, invoiceId: string, amount = 2000) {
  const res = await stripeEvent(app, w, 'invoice.paid', {
    id: invoiceId,
    subscription: providerSubId,
    amount_paid: amount,
    currency: 'usd',
    billing_reason: 'subscription_cycle',
  });
  expect(res.statusCode, res.body).toBe(200);
  return prisma.payment.findUniqueOrThrow({
    where: { applicationId_providerPaymentId: { applicationId: w.applicationId, providerPaymentId: invoiceId } },
  });
}

/** The partner's ledger, oldest first. */
export function ledgerOf(partnerId: string) {
  return prisma.commissionEntry.findMany({ where: { partnerId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
}

export async function balanceOf(partnerId: string): Promise<number> {
  const sum = await prisma.commissionEntry.aggregate({ where: { partnerId }, _sum: { amount: true } });
  return sum._sum.amount ?? 0;
}
