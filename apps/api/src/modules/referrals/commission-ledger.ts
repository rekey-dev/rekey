/**
 * The commission ledger's writes from the money path: an accrual when a
 * referred buyer's payment is recorded, a reversal when it is refunded or
 * charged back, and a restore when such a refund later fails.
 *
 * Every entry has a dedupe key, so a replayed webhook writes nothing twice.
 * Callers run these through `isolatedFromMoneyPath`: they must never fail the
 * payment or refund they follow.
 */

import type { Prisma, ReferralAttribution, ReferralProgram } from '@prisma/client';

type Db = Prisma.TransactionClient;

const DAY_MS = 86_400_000;

/** The payment columns an accrual reads. */
export interface CommissionablePayment {
  id: string;
  applicationId: string;
  endUserId: string | null;
  planPriceId: string | null;
  amount: number;
  currency: string;
  verification: 'VERIFIED' | 'UNVERIFIED';
}

function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * DAY_MS);
}

function addMonths(from: Date, months: number): Date {
  const to = new Date(from);
  to.setUTCMonth(to.getUTCMonth() + months);
  return to;
}

function capReached(program: ReferralProgram, attribution: ReferralAttribution, now: Date): boolean {
  if (program.appliesTo === 'FIRST_PAYMENT') return attribution.commissionedPayments >= 1;
  if (program.maxCommissionedPayments !== null && attribution.commissionedPayments >= program.maxCommissionedPayments) return true;
  return program.commissionMonths !== null && attribution.firstPaidAt !== null && now > addMonths(attribution.firstPaidAt, program.commissionMonths);
}

async function commissionFor(
  tx: Db,
  program: ReferralProgram,
  partnerBasisPoints: number | null,
  payment: CommissionablePayment,
): Promise<number> {
  if (program.commissionKind === 'PERCENT') {
    const basisPoints = partnerBasisPoints ?? program.basisPoints ?? 0;
    return Math.floor((payment.amount * basisPoints) / 10_000);
  }
  const flat = await tx.referralProgramAmount.findUnique({
    where: { programId_currency: { programId: program.id, currency: payment.currency.toUpperCase() } },
  });
  return flat === null ? 0 : Math.min(flat.amount, payment.amount);
}

async function planSlugOf(tx: Db, planPriceId: string | null): Promise<string | null> {
  if (planPriceId === null) return null;
  const price = await tx.planPrice.findUnique({ where: { id: planPriceId }, select: { plan: { select: { slug: true } } } });
  return price?.plan.slug ?? null;
}

/**
 * Accrue commission on a recorded payment for every program that referred
 * its buyer. Unverified payments and payments with no buyer earn nothing.
 *
 * The buyer's attribution rows are locked first, so concurrent renewals of
 * one buyer are counted one at a time and cannot pass a recurring cap.
 *
 * @example
 * await isolatedFromMoneyPath(tx, 'accrue', () => accrueCommission(tx, payment), log);
 */
export async function accrueCommission(tx: Db, payment: CommissionablePayment, now = new Date()): Promise<number> {
  if (payment.verification !== 'VERIFIED' || payment.endUserId === null || payment.amount <= 0) return 0;
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM referral_attributions
     WHERE application_id = ${payment.applicationId}
       AND referee_end_user_id = ${payment.endUserId}
       AND status IN ('ACTIVE', 'IN_REVIEW')
     ORDER BY id
       FOR UPDATE`;
  if (locked.length === 0) return 0;

  let accrued = 0;
  for (const { id } of locked) {
    const attribution = await tx.referralAttribution.findUniqueOrThrow({
      where: { id },
      include: { program: true, partner: true },
    });
    const { program, partner } = attribution;
    if (program.status !== 'ACTIVE' || partner.status !== 'APPROVED') continue;
    if (attribution.firstPaidAt === null && program.conversionWindowDays !== null && now > addDays(attribution.attributedAt, program.conversionWindowDays)) {
      await tx.referralAttribution.update({ where: { id }, data: { status: 'EXPIRED', reason: 'conversion_window_passed' } });
      continue;
    }
    if (capReached(program, attribution, now)) continue;
    if (program.planSlugs.length > 0) {
      const slug = await planSlugOf(tx, payment.planPriceId);
      if (slug === null || !program.planSlugs.includes(slug)) continue;
    }
    const amount = await commissionFor(tx, program, partner.basisPoints, payment);
    if (amount <= 0) continue;

    const written = await tx.commissionEntry.createMany({
      data: [
        {
          applicationId: payment.applicationId,
          partnerId: partner.id,
          attributionId: id,
          kind: 'ACCRUAL',
          amount,
          currency: payment.currency.toUpperCase(),
          paymentId: payment.id,
          dedupeKey: `accrual:${program.id}:${payment.id}`,
          availableAt: addDays(now, program.holdDays),
        },
      ],
      skipDuplicates: true,
    });
    if (written.count === 0) continue;
    await tx.referralAttribution.update({
      where: { id },
      data: { commissionedPayments: { increment: 1 }, ...(attribution.firstPaidAt === null && { firstPaidAt: now }) },
    });
    accrued += amount;
  }
  return accrued;
}

/**
 * Entries of a rejected attribution are left alone: the rejection already took
 * back what they earned, so reversing or restoring them again would count twice.
 */
const NOT_REJECTED = { OR: [{ attributionId: null }, { attribution: { status: { not: 'REJECTED' as const } } }] };

/**
 * Take back what a rejected attribution earned, one adjustment per payment, so
 * a later refund of that payment finds nothing left to reverse. Each
 * adjustment becomes payable when the last entry it offsets does, so the
 * partner's payable amount never dips below what they are owed.
 *
 * @example
 * await takeBackRejected(tx, attribution, actorId);
 */
export async function takeBackRejected(
  tx: Db,
  attribution: { id: string; applicationId: string; partnerId: string },
  actorId: string | null,
): Promise<number> {
  const earned = await tx.commissionEntry.groupBy({
    by: ['paymentId', 'currency'],
    where: { attributionId: attribution.id },
    _sum: { amount: true },
    _max: { availableAt: true },
  });
  const takeBack = earned.filter((e) => (e._sum.amount ?? 0) > 0);
  if (takeBack.length === 0) return 0;
  await tx.commissionEntry.createMany({
    data: takeBack.map((e) => ({
      applicationId: attribution.applicationId,
      partnerId: attribution.partnerId,
      attributionId: attribution.id,
      kind: 'ADJUSTMENT' as const,
      amount: -(e._sum.amount ?? 0),
      currency: e.currency,
      paymentId: e.paymentId,
      dedupeKey: `rejected:${attribution.id}:${e.paymentId ?? e.currency}`,
      availableAt: e._max.availableAt ?? new Date(),
      note: 'attribution_rejected',
      actorId,
    })),
    skipDuplicates: true,
  });
  return takeBack.reduce((sum, e) => sum + (e._sum.amount ?? 0), 0);
}

/** The refund columns a reversal reads. */
export interface ReversedRefund {
  id: string;
  /** The payment's counted refunded total after this refund. */
  totalRefunded: number;
  chargeback: boolean;
}

async function netForPaymentByPartner(tx: Db, applicationId: string, paymentId: string): Promise<Map<string, number>> {
  const rows = await tx.commissionEntry.groupBy({
    by: ['partnerId'],
    where: { applicationId, paymentId },
    _sum: { amount: true },
  });
  return new Map(rows.map((row) => [row.partnerId, row._sum.amount ?? 0]));
}

/**
 * Take back commission in proportion to what has been refunded of a payment.
 * The target is rounded up, so a partner never keeps commission on money the
 * buyer got back, and it never takes back more than is left for the payment.
 * A chargeback also puts the buyer's attribution in review, which stops its
 * later payments from becoming payable until the operator looks.
 *
 * @example
 * await isolatedFromMoneyPath(tx, 'reverse', () => reverseCommission(tx, payment, { id: refund.id, totalRefunded: 700, chargeback: false }), log);
 */
export async function reverseCommission(
  tx: Db,
  payment: { id: string; applicationId: string; amount: number },
  refund: ReversedRefund,
  now = new Date(),
): Promise<number> {
  if (payment.amount <= 0) return 0;
  const accruals = await tx.commissionEntry.findMany({
    where: { applicationId: payment.applicationId, paymentId: payment.id, kind: 'ACCRUAL', ...NOT_REJECTED },
    // The order accrual locks attributions in, so a chargeback cannot deadlock with a renewal.
    orderBy: [{ attributionId: 'asc' }, { id: 'asc' }],
  });
  if (accruals.length === 0) return 0;
  const net = await netForPaymentByPartner(tx, payment.applicationId, payment.id);
  const refunded = Math.min(refund.totalRefunded, payment.amount);

  let reversed = 0;
  for (const accrual of accruals) {
    const left = net.get(accrual.partnerId) ?? 0;
    const alreadyBack = accrual.amount - left;
    const target = Math.ceil((accrual.amount * refunded) / payment.amount);
    const take = Math.min(left, target - alreadyBack);
    if (take > 0) {
      const written = await tx.commissionEntry.createMany({
        data: [
          {
            applicationId: payment.applicationId,
            partnerId: accrual.partnerId,
            attributionId: accrual.attributionId,
            kind: 'REVERSAL',
            amount: -take,
            currency: accrual.currency,
            paymentId: payment.id,
            refundId: refund.id,
            dedupeKey: `reversal:${refund.id}:${accrual.partnerId}`,
            availableAt: now,
          },
        ],
        skipDuplicates: true,
      });
      if (written.count > 0) reversed += take;
    }
    if (refund.chargeback && accrual.attributionId !== null) {
      await tx.referralAttribution.updateMany({
        where: { id: accrual.attributionId, status: 'ACTIVE' },
        data: { status: 'IN_REVIEW', reason: 'chargeback' },
      });
    }
  }
  return reversed;
}

/**
 * Give back what a refund took when that refund is later reported failed.
 *
 * @example
 * await isolatedFromMoneyPath(tx, 'restore', () => restoreReversedCommission(tx, payment.applicationId, refund.id), log);
 */
export async function restoreReversedCommission(tx: Db, applicationId: string, refundId: string, now = new Date()): Promise<number> {
  const refund = await tx.refund.findUnique({ where: { id: refundId }, select: { paymentId: true } });
  if (refund === null) return 0;
  const reversals = await tx.commissionEntry.findMany({
    where: { applicationId, paymentId: refund.paymentId, refundId, kind: 'REVERSAL', ...NOT_REJECTED },
  });
  let restored = 0;
  for (const reversal of reversals) {
    const written = await tx.commissionEntry.createMany({
      data: [
        {
          applicationId,
          partnerId: reversal.partnerId,
          attributionId: reversal.attributionId,
          kind: 'ADJUSTMENT',
          amount: -reversal.amount,
          currency: reversal.currency,
          paymentId: reversal.paymentId,
          refundId,
          dedupeKey: `restore:${refundId}:${reversal.partnerId}`,
          availableAt: now,
          note: 'refund_failed',
        },
      ],
      skipDuplicates: true,
    });
    if (written.count > 0) restored -= reversal.amount;
  }
  return restored;
}
