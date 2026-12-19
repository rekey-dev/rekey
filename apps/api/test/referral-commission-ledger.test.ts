/**
 * Commission from payment to ledger: what a referred buyer's payments accrue,
 * what refunds and chargebacks take back, how recurring caps hold under
 * concurrent renewals, and that referral bookkeeping can never cost a buyer
 * their payment.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import type { RefundPaymentInput, RefundPaymentResult } from '../src/modules/billing/providers/types.js';
import { fakeStripe } from './fakes/billing-providers.js';
import { applyBillingEvent } from '../src/modules/billing/webhooks/apply.js';
import type { DomainBillingEvent } from '../src/modules/billing/providers/module-types.js';
import { attributeReferee } from '../src/modules/referrals/attribution.js';
import { isolatedFromMoneyPath, retriedWhole } from '../src/modules/referrals/isolated.js';
import { Prisma } from '@prisma/client';
import { accrueCommission } from '../src/modules/referrals/commission-ledger.js';
import { referralProgramsService } from '../src/modules/referrals/referral-programs.service.js';
import { partnerBalances } from '../src/modules/referrals/referral-payouts.service.js';
import { unappliedPaymentsService } from '../src/modules/billing/unapplied-payments.service.js';
import { twoCurrencyWorld, type Buyer, type TwoCurrencyWorld } from './two-currency-world.js';
import { balanceOf, invoicePaid, ledgerOf, referralProgram, stripeEvent, subscribed, type ReferralSetup } from './referral-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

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

async function referredBuyer(r: ReferralSetup): Promise<Buyer> {
  const buyer = await w.newBuyer();
  const result = await attributeReferee(prisma, { applicationId: w.applicationId, refereeEndUserId: buyer.id, code: r.code, source: 'API' });
  expect(result).toMatchObject({ outcome: 'attributed', status: 'ACTIVE' });
  return buyer;
}

const refund = (providerPaymentId: string, extra: Record<string, unknown>) =>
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
      ...extra,
    } as DomainBillingEvent,
    { log: quiet, provider: 'stripe', note: vi.fn() },
  );

describe('accrual', () => {
  it('a referred buyer’s payment accrues the program rate, held, once per payment', async () => {
    const r = await referralProgram(w, { basisPoints: 2000, holdDays: 30 });
    const buyer = await referredBuyer(r);
    const sub = await subscribed(app, w, buyer);
    const payment = await invoicePaid(app, w, sub, 'in_accrue', 2000);
    await invoicePaid(app, w, sub, 'in_accrue', 2000);

    const ledger = await ledgerOf(r.partnerId);
    expect(ledger).toMatchObject([{ kind: 'ACCRUAL', amount: 400, currency: 'USD', paymentId: payment.id }]);
    const held = ledger[0]!.availableAt.getTime() - ledger[0]!.createdAt.getTime();
    expect(held).toBeGreaterThan(29 * 86_400_000);
    const attribution = await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: buyer.id } });
    expect(attribution).toMatchObject({ commissionedPayments: 1 });
    expect(attribution.firstPaidAt).not.toBeNull();
  });

  it('a buyer nobody referred accrues nothing, and neither does a suspended partner’s referral', async () => {
    const r = await referralProgram(w);
    const stranger = await w.newBuyer();
    await invoicePaid(app, w, await subscribed(app, w, stranger), 'in_stranger');
    const buyer = await referredBuyer(r);
    await prisma.referralPartner.update({ where: { id: r.partnerId }, data: { status: 'SUSPENDED' } });
    await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_suspended');
    expect(await ledgerOf(r.partnerId)).toEqual([]);
  });

  it('an unverified payment, one the provider confirmed but no price matched, accrues nothing', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    const accrued = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: { applicationId: w.applicationId, endUserId: buyer.id, amount: 2000, currency: 'USD', status: 'SUCCEEDED', verification: 'UNVERIFIED' },
      });
      return accrueCommission(tx, payment);
    });
    expect(accrued).toBe(0);
    expect(await ledgerOf(r.partnerId)).toEqual([]);
  });

  it('a one-time purchase accrues when its checkout completes', async () => {
    const r = await referralProgram(w, { appliesTo: 'FIRST_PAYMENT', planSlugs: ['lifetime'] });
    await w.createPlan({ slug: 'lifetime', name: 'Lifetime', price: { currency: 'USD', amount: 5000 }, kind: 'LICENSE', licenseKind: 'PERPETUAL' });
    const buyer = await referredBuyer(r);
    const { row } = await w.sessionOf(await w.checkout({ planSlug: 'lifetime' }, { buyer }));
    const done = await stripeEvent(app, w, 'checkout.session.completed', {
      id: row.providerSessionId,
      mode: 'payment',
      payment_status: 'paid',
      payment_intent: `pi_${randomUUID().slice(0, 8)}`,
      amount_total: 5000,
      currency: 'usd',
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(await ledgerOf(r.partnerId)).toMatchObject([{ kind: 'ACCRUAL', amount: 1000 }]);
  });

  it('a payment for a plan the program does not name accrues nothing', async () => {
    const r = await referralProgram(w, { planSlugs: ['lifetime'] });
    const buyer = await referredBuyer(r);
    await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_not_on_program');
    expect(await ledgerOf(r.partnerId)).toEqual([]);
  });

  it('a flat program pays its amount in the payment’s currency and nothing in a currency it has no amount for', async () => {
    const r = await referralProgram(w, { commissionKind: 'FLAT', basisPoints: null });
    await prisma.referralProgramAmount.create({ data: { applicationId: w.applicationId, programId: r.programId, currency: 'EUR', amount: 500 } });
    const buyer = await referredBuyer(r);
    const sub = await subscribed(app, w, buyer);
    await invoicePaid(app, w, sub, 'in_flat_none');
    expect(await ledgerOf(r.partnerId)).toEqual([]);

    await prisma.referralProgramAmount.create({ data: { applicationId: w.applicationId, programId: r.programId, currency: 'USD', amount: 700 } });
    await invoicePaid(app, w, sub, 'in_flat_usd');
    expect(await ledgerOf(r.partnerId)).toMatchObject([{ kind: 'ACCRUAL', amount: 700, currency: 'USD' }]);
  });

  it('a first-payment program pays once; a recurring program stops at its payment cap', async () => {
    const once = await referralProgram(w, { appliesTo: 'FIRST_PAYMENT' });
    const onceBuyer = await referredBuyer(once);
    const onceSub = await subscribed(app, w, onceBuyer);
    for (const id of ['in_once_1', 'in_once_2', 'in_once_3']) await invoicePaid(app, w, onceSub, id);
    expect(await ledgerOf(once.partnerId)).toHaveLength(1);

    const capped = await referralProgram(w, { appliesTo: 'RECURRING', maxCommissionedPayments: 2 });
    const cappedBuyer = await referredBuyer(capped);
    const cappedSub = await subscribed(app, w, cappedBuyer);
    for (const id of ['in_cap_1', 'in_cap_2', 'in_cap_3']) await invoicePaid(app, w, cappedSub, id);
    expect((await ledgerOf(capped.partnerId)).map((e) => e.amount)).toEqual([400, 400]);
  });

  it('a recurring program stops earning once its months have run from the first payment', async () => {
    const r = await referralProgram(w, { appliesTo: 'RECURRING', commissionMonths: 3 });
    const buyer = await referredBuyer(r);
    const sub = await subscribed(app, w, buyer);
    await invoicePaid(app, w, sub, 'in_months_1');
    await prisma.referralAttribution.updateMany({
      where: { refereeEndUserId: buyer.id },
      data: { firstPaidAt: new Date(Date.now() - 100 * 86_400_000) },
    });
    await invoicePaid(app, w, sub, 'in_months_2');
    expect(await ledgerOf(r.partnerId)).toHaveLength(1);
  });

  it('a buyer who first pays after the conversion window earns nothing and the attribution expires', async () => {
    const r = await referralProgram(w, { conversionWindowDays: 14 });
    const buyer = await referredBuyer(r);
    await prisma.referralAttribution.updateMany({
      where: { refereeEndUserId: buyer.id },
      data: { attributedAt: new Date(Date.now() - 15 * 86_400_000) },
    });
    await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_late');
    expect(await ledgerOf(r.partnerId)).toEqual([]);
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: buyer.id } })).toMatchObject({
      status: 'EXPIRED',
      reason: 'conversion_window_passed',
    });
  });

  it('eight payments at once against a cap of three accrue exactly three', async () => {
    const r = await referralProgram(w, { appliesTo: 'RECURRING', maxCommissionedPayments: 3 });
    const buyer = await referredBuyer(r);
    // Eight money transactions recording a payment for the same buyer at once,
    // as eight renewals of different subscriptions would.
    await Promise.all(
      Array.from({ length: 8 }, () =>
        prisma.$transaction(async (tx) => {
          const payment = await tx.payment.create({
            data: { applicationId: w.applicationId, endUserId: buyer.id, amount: 2000, currency: 'USD', status: 'SUCCEEDED' },
          });
          await isolatedFromMoneyPath(tx, 'accrue', () => accrueCommission(tx, payment));
        }),
      ),
    );
    expect(await ledgerOf(r.partnerId)).toHaveLength(3);
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: buyer.id } })).toMatchObject({
      commissionedPayments: 3,
    });
  });

  it('eight deliveries of one payment at once accrue it once', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    const sub = await subscribed(app, w, buyer);
    await Promise.all(Array.from({ length: 8 }, () => invoicePaid(app, w, sub, 'in_same')));
    expect(await ledgerOf(r.partnerId)).toMatchObject([{ kind: 'ACCRUAL', amount: 400 }]);
  });
});

describe('reversal', () => {
  it('a full refund takes the whole commission back, once, however often it is delivered', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    const payment = await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_full');
    const event = { refunds: [{ providerRefundId: 're_full', amount: 2000, status: 'succeeded' }] };
    await refund('in_full', event);
    await refund('in_full', event);

    const ledger = await ledgerOf(r.partnerId);
    expect(ledger.map((e) => [e.kind, e.amount])).toEqual([
      ['ACCRUAL', 400],
      ['REVERSAL', -400],
    ]);
    expect(ledger[1]).toMatchObject({ paymentId: payment.id });
    expect(await balanceOf(r.partnerId)).toBe(0);
  });

  it('partial refunds take back their share rounded up, and never more than was earned', async () => {
    const r = await referralProgram(w, { basisPoints: 3333 });
    const buyer = await referredBuyer(r);
    await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_part', 2000);
    // 33.33% of 2000 is 666.
    await refund('in_part', { refunds: [{ providerRefundId: 're_p1', amount: 1 }] });
    await refund('in_part', { refunds: [{ providerRefundId: 're_p2', amount: 999 }] });
    await refund('in_part', { refunds: [{ providerRefundId: 're_p3', amount: 1000 }] });

    const amounts = (await ledgerOf(r.partnerId)).map((e) => e.amount);
    // ceil(666 * 1 / 2000) = 1, then ceil(666 * 1000 / 2000) - 1 = 332, then the rest.
    expect(amounts).toEqual([666, -1, -332, -333]);
    expect(await balanceOf(r.partnerId)).toBe(0);
  });

  it('a chargeback takes the commission back and puts the referral in review', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_dispute');
    await refund('in_dispute', { chargeback: true, refunds: [{ providerRefundId: 'dp_1', amount: 2000 }] });

    expect(await balanceOf(r.partnerId)).toBe(0);
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: buyer.id } })).toMatchObject({
      status: 'IN_REVIEW',
      reason: 'chargeback',
    });
  });

  it('a refund that later fails gives the commission back', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_failing');
    await refund('in_failing', { refunds: [{ providerRefundId: 're_fails', amount: 2000, status: 'pending' }] });
    expect(await balanceOf(r.partnerId)).toBe(0);
    await refund('in_failing', { refunds: [{ providerRefundId: 're_fails', amount: 2000, status: 'failed' }] });

    expect((await ledgerOf(r.partnerId)).map((e) => [e.kind, e.amount])).toEqual([
      ['ACCRUAL', 400],
      ['REVERSAL', -400],
      ['ADJUSTMENT', 400],
    ]);
    expect(await balanceOf(r.partnerId)).toBe(400);
  });

  it('an operator refund reverses commission like a provider refund', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    const payment = await invoicePaid(app, w, await subscribed(app, w, buyer), 'in_operator');
    const stripe = fakeStripe as { refundPayment?: (input: RefundPaymentInput) => Promise<RefundPaymentResult> };
    stripe.refundPayment = async (input) => ({ refundId: 're_operator', amount: input.amount ?? 0, currency: 'USD', status: 'succeeded' });
    onTestFinished(() => {
      delete stripe.refundPayment;
    });
    const res = await w.operator('POST', `/payments/${payment.id}/refunds`, { amount: 1000 });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect((await ledgerOf(r.partnerId)).map((e) => e.amount)).toEqual([400, -200]);
  });
});

describe('a rejected referral', () => {
  async function heldForReview(r: ReferralSetup, invoiceId: string) {
    const buyer = await referredBuyer(r);
    const payment = await invoicePaid(app, w, await subscribed(app, w, buyer), invoiceId);
    const attribution = await prisma.referralAttribution.update({
      where: { programId_refereeEndUserId: { programId: r.programId, refereeEndUserId: buyer.id } },
      data: { status: 'IN_REVIEW', reason: 'same_device' },
    });
    return { buyer, payment, attribution };
  }

  async function netOf(attributionId: string): Promise<number> {
    const sum = await prisma.commissionEntry.aggregate({ where: { attributionId }, _sum: { amount: true } });
    return sum._sum.amount ?? 0;
  }

  async function otherBuyerEarns(r: ReferralSetup): Promise<void> {
    await invoicePaid(app, w, await subscribed(app, w, await referredBuyer(r)), 'in_honest');
  }

  it('a refund after the rejection takes nothing more back', async () => {
    const r = await referralProgram(w);
    await otherBuyerEarns(r);
    const held = await heldForReview(r, 'in_rejected_full');
    await referralProgramsService.reviewAttribution(w.applicationId, held.attribution.id, 'REJECTED', 'op');
    await refund('in_rejected_full', { refunds: [{ providerRefundId: 're_after_reject', amount: 2000 }] });

    expect(await netOf(held.attribution.id)).toBe(0);
    expect(await balanceOf(r.partnerId)).toBe(400);
  });

  it('a refund split around the rejection takes back exactly what was earned', async () => {
    const r = await referralProgram(w);
    await otherBuyerEarns(r);
    const held = await heldForReview(r, 'in_rejected_split');
    await refund('in_rejected_split', { refunds: [{ providerRefundId: 're_split_1', amount: 1000 }] });
    await referralProgramsService.reviewAttribution(w.applicationId, held.attribution.id, 'REJECTED', 'op');
    await refund('in_rejected_split', { refunds: [{ providerRefundId: 're_split_2', amount: 1000 }] });

    expect(await netOf(held.attribution.id)).toBe(0);
    expect(await balanceOf(r.partnerId)).toBe(400);
  });

  it('a refund that fails after the rejection gives nothing back', async () => {
    const r = await referralProgram(w);
    await otherBuyerEarns(r);
    const held = await heldForReview(r, 'in_rejected_failed');
    await refund('in_rejected_failed', { refunds: [{ providerRefundId: 're_will_fail', amount: 1000, status: 'pending' }] });
    await referralProgramsService.reviewAttribution(w.applicationId, held.attribution.id, 'REJECTED', 'op');
    await refund('in_rejected_failed', { refunds: [{ providerRefundId: 're_will_fail', amount: 1000, status: 'failed' }] });

    expect(await netOf(held.attribution.id)).toBe(0);
    expect(await balanceOf(r.partnerId)).toBe(400);
  });

  it('deleting a buyer held for review takes back what they earned the partner', async () => {
    const r = await referralProgram(w, { holdDays: 0 });
    await otherBuyerEarns(r);
    const held = await heldForReview(r, 'in_deleted_referee');
    const payable = async () => (await partnerBalances(prisma, r.partnerId)).map((b) => b.payable);
    expect(await payable()).toEqual([400]);

    const res = await w.operator('DELETE', `/end-users/${held.buyer.id}`);
    expect(res.statusCode, res.body).toBeLessThan(300);

    expect(await payable()).toEqual([400]);
    expect(await balanceOf(r.partnerId)).toBe(400);
    const entries = await prisma.commissionEntry.findMany({ where: { partnerId: r.partnerId, paymentId: held.payment.id } });
    expect(entries.reduce((sum, e) => sum + e.amount, 0)).toBe(0);
  });
});

describe('an unapplied payment', () => {
  it('accrues commission when the operator applies it', async () => {
    const r = await referralProgram(w);
    const buyer = await referredBuyer(r);
    await subscribed(app, w, buyer);
    const payment = await prisma.payment.create({
      data: { applicationId: w.applicationId, amount: 2000, currency: 'USD', status: 'SUCCEEDED', verification: 'UNVERIFIED' },
    });
    const kase = await prisma.unappliedPayment.create({
      data: { applicationId: w.applicationId, paymentId: payment.id, endUserId: buyer.id, provider: 'stripe', amount: 2000, currency: 'USD' },
    });
    expect(await ledgerOf(r.partnerId)).toEqual([]);

    await unappliedPaymentsService.grantEntitlement({ applicationId: w.applicationId, caseId: kase.id, days: 30, actorId: 'op' });

    expect(await ledgerOf(r.partnerId)).toMatchObject([{ kind: 'ACCRUAL', amount: 400, paymentId: payment.id }]);
  });
});

describe('money history', () => {
  it('a partner or program with ledger entries cannot be deleted, and deleting the application still removes it all', async () => {
    const r = await referralProgram(w);
    await invoicePaid(app, w, await subscribed(app, w, await referredBuyer(r)), 'in_history');
    await expect(prisma.referralPartner.delete({ where: { id: r.partnerId } })).rejects.toThrow();
    await expect(prisma.referralProgram.delete({ where: { id: r.programId } })).rejects.toThrow();
    expect(await balanceOf(r.partnerId)).toBe(400);

    await prisma.application.delete({ where: { id: w.applicationId } });
    expect(await prisma.commissionEntry.count({ where: { partnerId: r.partnerId } })).toBe(0);
  });
});

describe('tenant isolation', () => {
  it('a code from one application attributes nothing in another, and its payments accrue nothing there', async () => {
    const r = await referralProgram(w);
    const other = await twoCurrencyWorld(app);
    const buyer = await other.newBuyer();
    const result = await attributeReferee(prisma, { applicationId: other.applicationId, refereeEndUserId: buyer.id, code: r.code, source: 'API' });
    expect(result).toEqual({ outcome: 'ignored', reason: 'unknown_code' });

    const crossed = await attributeReferee(prisma, { applicationId: w.applicationId, refereeEndUserId: buyer.id, code: r.code, source: 'API' });
    expect(crossed.outcome).toBe('ignored');
    expect(await prisma.referralAttribution.count()).toBe(0);
  });
});

describe('the money path', () => {
  const known = (code: string, message: string, meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client, ...(meta && { meta }) });

  it('a deadlock or serialization failure fails the money transaction, so it is retried whole', () => {
    expect(retriedWhole(known('P2034', 'Transaction failed due to a write conflict or a deadlock. Please retry your transaction'))).toBe(true);
    expect(retriedWhole(known('P2010', 'Raw query failed.', { code: '40P01', message: 'deadlock detected' }))).toBe(true);
    expect(retriedWhole(known('P2010', 'Raw query failed. Code: `40001`. Message: could not serialize access'))).toBe(true);
    expect(retriedWhole(new Error('ERROR: deadlock detected (SQLSTATE 40P01)'))).toBe(true);

    expect(retriedWhole(known('P2002', 'Unique constraint failed'))).toBe(false);
    expect(retriedWhole(known('P2010', 'Raw query failed.', { code: '42P01', message: 'relation does not exist' }))).toBe(false);
    expect(retriedWhole(new Error('relation "a_table_that_is_not_there" does not exist'))).toBe(false);
  });

  it('a payment still commits when referral bookkeeping fails inside its transaction', async () => {
    const warn = vi.fn();
    const before = await prisma.payment.count();
    await prisma.$transaction(async (tx) => {
      await tx.payment.create({ data: { applicationId: w.applicationId, amount: 100, currency: 'USD', status: 'SUCCEEDED' } });
      await isolatedFromMoneyPath(tx, 'accrue', () => tx.$executeRawUnsafe('SELECT * FROM a_table_that_is_not_there'), { warn });
      await tx.payment.create({ data: { applicationId: w.applicationId, amount: 200, currency: 'USD', status: 'SUCCEEDED' } });
    });
    expect(await prisma.payment.count()).toBe(before + 2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ step: 'accrue' }), 'referral bookkeeping skipped');
  });
});
