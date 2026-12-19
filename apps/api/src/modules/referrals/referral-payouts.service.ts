/**
 * What a partner has earned, what is payable, and the payouts and
 * adjustments an operator records. Rekey never moves the money: a payout here
 * records a transfer the operator made on their own rails.
 */

import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { referralErrors } from './referral-errors.js';
import { referralProgramsService } from './referral-programs.service.js';

type Db = Prisma.TransactionClient | typeof prisma;

export interface PartnerBalance {
  currency: string;
  /** Everything in the ledger: earned, less taken back and paid. */
  balance: number;
  /** What may be paid now: held commission and commission under review left out. */
  payable: number;
}

/**
 * One partner's balances by currency. Never converted: money in two
 * currencies is two rows.
 *
 * @example
 * const balances = await partnerBalances(prisma, partnerId);
 */
export async function partnerBalances(db: Db, partnerId: string, now = new Date()): Promise<PartnerBalance[]> {
  const rows = await db.$queryRaw<Array<{ currency: string; balance: bigint; payable: bigint }>>`
    SELECT e.currency,
           COALESCE(SUM(e.amount), 0) AS balance,
           COALESCE(SUM(e.amount) FILTER (
             WHERE e.available_at <= ${now} AND (a.status IS NULL OR a.status <> 'IN_REVIEW')
           ), 0) AS payable
      FROM commission_entries e
      LEFT JOIN referral_attributions a ON a.id = e.attribution_id
     WHERE e.partner_id = ${partnerId}
     GROUP BY e.currency
     ORDER BY e.currency`;
  return rows.map((r) => ({ currency: r.currency, balance: Number(r.balance), payable: Number(r.payable) }));
}

/**
 * Every partner of the Application with something payable, by currency, for
 * the payable report.
 */
export async function payableReport(applicationId: string, page: { take: number; skip: number }, now = new Date()) {
  const rows = await prisma.$queryRaw<Array<{ partner_id: string; end_user_id: string | null; email: string | null; currency: string; payable: bigint }>>`
    SELECT p.id AS partner_id, p.end_user_id, u.email, e.currency, SUM(e.amount) AS payable
      FROM commission_entries e
      JOIN referral_partners p ON p.id = e.partner_id
      LEFT JOIN end_users u ON u.id = p.end_user_id
      LEFT JOIN referral_attributions a ON a.id = e.attribution_id
     WHERE e.application_id = ${applicationId}
       AND e.available_at <= ${now}
       AND (a.status IS NULL OR a.status <> 'IN_REVIEW')
     GROUP BY p.id, p.end_user_id, u.email, e.currency
    HAVING SUM(e.amount) > 0
     ORDER BY e.currency, SUM(e.amount) DESC, p.id
     LIMIT ${page.take} OFFSET ${page.skip}`;
  const [{ total }] = await prisma.$queryRaw<[{ total: bigint }]>`
    SELECT COUNT(*) AS total FROM (
      SELECT 1
        FROM commission_entries e
        LEFT JOIN referral_attributions a ON a.id = e.attribution_id
       WHERE e.application_id = ${applicationId}
         AND e.available_at <= ${now}
         AND (a.status IS NULL OR a.status <> 'IN_REVIEW')
       GROUP BY e.partner_id, e.currency
      HAVING SUM(e.amount) > 0) t`;
  return {
    items: rows.map((r) => ({ partnerId: r.partner_id, endUserId: r.end_user_id, email: r.email, currency: r.currency, payable: Number(r.payable) })),
    total: Number(total),
  };
}

export const referralPayoutsService = {
  ledger(applicationId: string, partnerId: string, page: { take: number; skip: number }) {
    const where = { applicationId, partnerId };
    return Promise.all([
      prisma.commissionEntry.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...page }),
      prisma.commissionEntry.count({ where }),
    ]);
  },

  payouts(applicationId: string, partnerId: string, page: { take: number; skip: number }) {
    const where = { applicationId, partnerId };
    return Promise.all([
      prisma.referralPayout.findMany({ where, orderBy: { createdAt: 'desc' }, ...page }),
      prisma.referralPayout.count({ where }),
    ]);
  },

  /**
   * Record a transfer the operator made to a partner. Refused above what is
   * payable in that currency; the partner row is locked so two operators
   * recording at once cannot both spend the same balance.
   */
  async recordPayout(
    applicationId: string,
    partnerId: string,
    input: { amount: number; currency: string; method: string; externalReference?: string | undefined },
    actorId: string,
  ) {
    const partner = await referralProgramsService.getPartner(applicationId, partnerId);
    const currency = input.currency.toUpperCase();
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM referral_partners WHERE id = ${partner.id} FOR UPDATE`;
      const payable = (await partnerBalances(tx, partner.id)).find((b) => b.currency === currency)?.payable ?? 0;
      if (input.amount > payable) throw referralErrors.payoutExceedsPayable(Math.max(0, payable), currency);
      const payout = await tx.referralPayout.create({
        data: {
          applicationId,
          partnerId: partner.id,
          amount: input.amount,
          currency,
          method: input.method,
          externalReference: input.externalReference ?? null,
          recordedBy: actorId,
        },
      });
      await tx.commissionEntry.create({
        data: {
          applicationId,
          partnerId: partner.id,
          kind: 'PAYOUT',
          amount: -input.amount,
          currency,
          payoutId: payout.id,
          dedupeKey: `payout:${payout.id}`,
          availableAt: payout.createdAt,
          actorId,
        },
      });
      return payout;
    });
  },

  /** Void a payout recorded in error: the partner's balance gets it back. */
  async voidPayout(applicationId: string, payoutId: string, actorId: string) {
    return prisma.$transaction(async (tx) => {
      const payout = await tx.referralPayout.findFirst({ where: { id: payoutId, applicationId } });
      if (payout === null) throw referralErrors.payoutNotFound();
      const now = new Date();
      const voided = await tx.referralPayout.updateMany({
        where: { id: payout.id, status: 'RECORDED' },
        data: { status: 'VOIDED', voidedBy: actorId, voidedAt: now },
      });
      if (voided.count === 0) throw referralErrors.payoutAlreadyVoided();
      await tx.commissionEntry.create({
        data: {
          applicationId,
          partnerId: payout.partnerId,
          kind: 'ADJUSTMENT',
          amount: payout.amount,
          currency: payout.currency,
          payoutId: payout.id,
          dedupeKey: `void:${payout.id}`,
          availableAt: now,
          note: 'payout_voided',
          actorId,
        },
      });
      return tx.referralPayout.findUniqueOrThrow({ where: { id: payout.id } });
    });
  },

  /** A correction in either direction, with the operator's reason. Payable at once. */
  async recordAdjustment(
    applicationId: string,
    partnerId: string,
    input: { amount: number; currency: string; note: string },
    actorId: string,
  ) {
    const partner = await referralProgramsService.getPartner(applicationId, partnerId);
    const now = new Date();
    return prisma.commissionEntry.create({
      data: {
        applicationId,
        partnerId: partner.id,
        kind: 'ADJUSTMENT',
        amount: input.amount,
        currency: input.currency.toUpperCase(),
        dedupeKey: `adjustment:${randomUUID()}`,
        availableAt: now,
        note: input.note,
        actorId,
      },
    });
  },
};
