/**
 * Programs, partners, codes and the review queue, for the operator and for an
 * end user who joins a program. Every read and write is scoped to one
 * Application.
 */

import { randomBytes } from 'node:crypto';
import {
  Prisma,
  type ReferralAttribution,
  type ReferralAttributionStatus,
  type ReferralCommissionKind,
  type ReferralCommissionScope,
  type ReferralAttributionModel,
  type ReferralPartnerStatus,
  type ReferralProgramStatus,
} from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { normalizeReferralCode } from './attribution.js';
import { takeBackRejected } from './commission-ledger.js';
import { referralErrors } from './referral-errors.js';

/** The most active codes one partner holds. */
export const MAX_ACTIVE_CODES = 10;

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Ten characters from a 31-letter alphabet with no look-alikes: about 50 bits. */
export function randomReferralCode(): string {
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

export interface ProgramTerms {
  name: string;
  commissionKind: ReferralCommissionKind;
  basisPoints?: number | null | undefined;
  amounts?: Array<{ currency: string; amount: number }> | undefined;
  appliesTo: ReferralCommissionScope;
  maxCommissionedPayments?: number | null | undefined;
  commissionMonths?: number | null | undefined;
  attributionModel?: ReferralAttributionModel | undefined;
  attributionWindowDays?: number | undefined;
  conversionWindowDays?: number | null | undefined;
  holdDays?: number | undefined;
  planSlugs?: string[] | undefined;
  partnerApproval?: boolean | undefined;
}

function checkTerms(terms: Pick<ProgramTerms, 'commissionKind' | 'basisPoints' | 'amounts' | 'appliesTo' | 'maxCommissionedPayments' | 'commissionMonths'>): void {
  if (terms.commissionKind === 'PERCENT' && (terms.basisPoints == null || (terms.amounts?.length ?? 0) > 0)) {
    throw referralErrors.termsInvalid('a PERCENT program takes `basisPoints` and no `amounts`.');
  }
  if (terms.commissionKind === 'FLAT' && (terms.basisPoints != null || (terms.amounts?.length ?? 0) === 0)) {
    throw referralErrors.termsInvalid('a FLAT program takes `amounts` and no `basisPoints`.');
  }
  if (terms.appliesTo === 'FIRST_PAYMENT' && (terms.maxCommissionedPayments != null || terms.commissionMonths != null)) {
    throw referralErrors.termsInvalid('a FIRST_PAYMENT program earns once, so it takes no caps.');
  }
  const currencies = (terms.amounts ?? []).map((a) => a.currency.toUpperCase());
  if (new Set(currencies).size !== currencies.length) throw referralErrors.termsInvalid('each currency appears once in `amounts`.');
}

const partnerInclude = {
  codes: { orderBy: { createdAt: 'asc' } },
  program: { select: { id: true, key: true, name: true, commissionKind: true, status: true } },
} as const;

/** A filter with the keys left out that the caller did not set. */
function given<T extends Record<string, unknown>>(filter: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(filter).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** Move an attribution out of review; rejecting it takes back what it earned. False when it was not in review. */
async function decideReview(
  tx: Prisma.TransactionClient,
  row: ReferralAttribution,
  decision: 'ACTIVE' | 'REJECTED',
  reason: string | null,
  actorId: string | null,
): Promise<boolean> {
  const decided = await tx.referralAttribution.updateMany({ where: { id: row.id, status: 'IN_REVIEW' }, data: { status: decision, reason } });
  if (decided.count === 0) return false;
  if (decision === 'REJECTED') await takeBackRejected(tx, row, actorId);
  return true;
}

/**
 * Reject a referee's attributions still in review, before the referee is
 * deleted. The delete removes the attributions and leaves their commission
 * with no attribution, which counts as payable with nobody left to review it.
 *
 * @example
 * const rejected = await rejectReferralsHeldForReview(tx, applicationId, endUserId, operatorId);
 */
export async function rejectReferralsHeldForReview(
  tx: Prisma.TransactionClient,
  applicationId: string,
  refereeEndUserId: string,
  actorId: string,
): Promise<ReferralAttribution[]> {
  const held = await tx.referralAttribution.findMany({
    where: { applicationId, refereeEndUserId, status: 'IN_REVIEW' },
    orderBy: { id: 'asc' },
  });
  const rejected: ReferralAttribution[] = [];
  for (const row of held) {
    if (await decideReview(tx, row, 'REJECTED', 'referee_deleted', actorId)) rejected.push(row);
  }
  return rejected;
}

const programInclude = { amounts: { orderBy: { currency: 'asc' } } } as const;

export const referralProgramsService = {
  list(applicationId: string, page: { take: number; skip: number }) {
    const where = { applicationId };
    return Promise.all([
      prisma.referralProgram.findMany({ where, include: programInclude, orderBy: { createdAt: 'desc' }, ...page }),
      prisma.referralProgram.count({ where }),
    ]);
  },

  async get(applicationId: string, idOrKey: string) {
    const program = await prisma.referralProgram.findFirst({
      where: { applicationId, OR: [{ id: idOrKey }, { key: idOrKey }] },
      include: programInclude,
    });
    if (program === null) throw referralErrors.programNotFound();
    return program;
  },

  async create(applicationId: string, key: string, terms: ProgramTerms) {
    checkTerms(terms);
    try {
      return await prisma.referralProgram.create({
        data: {
          applicationId,
          key,
          name: terms.name,
          commissionKind: terms.commissionKind,
          basisPoints: terms.basisPoints ?? null,
          appliesTo: terms.appliesTo,
          maxCommissionedPayments: terms.maxCommissionedPayments ?? null,
          commissionMonths: terms.commissionMonths ?? null,
          ...(terms.attributionModel !== undefined && { attributionModel: terms.attributionModel }),
          ...(terms.attributionWindowDays !== undefined && { attributionWindowDays: terms.attributionWindowDays }),
          conversionWindowDays: terms.conversionWindowDays ?? null,
          ...(terms.holdDays !== undefined && { holdDays: terms.holdDays }),
          planSlugs: terms.planSlugs ?? [],
          ...(terms.partnerApproval !== undefined && { partnerApproval: terms.partnerApproval }),
          amounts: {
            create: (terms.amounts ?? []).map((a) => ({ applicationId, currency: a.currency.toUpperCase(), amount: a.amount })),
          },
        },
        include: programInclude,
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw referralErrors.programKeyTaken(key);
      throw err;
    }
  },

  /**
   * Change a program. New terms apply to payments recorded from now on;
   * commission already in the ledger stays as it was earned.
   */
  async update(
    applicationId: string,
    idOrKey: string,
    patch: { [K in keyof Omit<ProgramTerms, 'commissionKind' | 'appliesTo' | 'amounts'>]?: ProgramTerms[K] | undefined } & {
      status?: ReferralProgramStatus | undefined;
    },
  ) {
    const current = await this.get(applicationId, idOrKey);
    const merged = {
      commissionKind: current.commissionKind,
      appliesTo: current.appliesTo,
      basisPoints: patch.basisPoints !== undefined ? patch.basisPoints : current.basisPoints,
      amounts: current.amounts,
      maxCommissionedPayments: patch.maxCommissionedPayments !== undefined ? patch.maxCommissionedPayments : current.maxCommissionedPayments,
      commissionMonths: patch.commissionMonths !== undefined ? patch.commissionMonths : current.commissionMonths,
    };
    checkTerms(merged);
    return prisma.referralProgram.update({
      where: { id: current.id },
      data: {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.status !== undefined && { status: patch.status }),
        ...(patch.basisPoints !== undefined && { basisPoints: patch.basisPoints }),
        ...(patch.maxCommissionedPayments !== undefined && { maxCommissionedPayments: patch.maxCommissionedPayments }),
        ...(patch.commissionMonths !== undefined && { commissionMonths: patch.commissionMonths }),
        ...(patch.attributionModel !== undefined && { attributionModel: patch.attributionModel }),
        ...(patch.attributionWindowDays !== undefined && { attributionWindowDays: patch.attributionWindowDays }),
        ...(patch.conversionWindowDays !== undefined && { conversionWindowDays: patch.conversionWindowDays }),
        ...(patch.holdDays !== undefined && { holdDays: patch.holdDays }),
        ...(patch.planSlugs !== undefined && { planSlugs: patch.planSlugs }),
        ...(patch.partnerApproval !== undefined && { partnerApproval: patch.partnerApproval }),
      },
      include: programInclude,
    });
  },

  listPartners(applicationId: string, filter: { programId?: string | undefined; status?: ReferralPartnerStatus | undefined }, page: { take: number; skip: number }) {
    const where = { applicationId, ...given(filter) };
    return Promise.all([
      prisma.referralPartner.findMany({ where, include: partnerInclude, orderBy: { createdAt: 'desc' }, ...page }),
      prisma.referralPartner.count({ where }),
    ]);
  },

  async getPartner(applicationId: string, partnerId: string) {
    const partner = await prisma.referralPartner.findFirst({ where: { id: partnerId, applicationId }, include: partnerInclude });
    if (partner === null) throw referralErrors.partnerNotFound();
    return partner;
  },

  /**
   * Make an end user a partner with one random code. An operator chooses the
   * status; an end user joining gets PENDING unless the program approves
   * partners automatically.
   */
  async addPartner(applicationId: string, input: { programId: string; endUserId: string; status?: ReferralPartnerStatus | undefined; basisPoints?: number | null | undefined }) {
    const program = await this.get(applicationId, input.programId);
    const endUser = await prisma.endUser.findFirst({ where: { id: input.endUserId, applicationId }, select: { id: true } });
    if (endUser === null) throw referralErrors.endUserNotFound();
    if (input.basisPoints != null && program.commissionKind !== 'PERCENT') {
      throw referralErrors.termsInvalid('a partner rate applies to PERCENT programs only.');
    }
    try {
      const partner = await prisma.referralPartner.create({
        data: {
          applicationId,
          programId: program.id,
          endUserId: endUser.id,
          status: input.status ?? (program.partnerApproval ? 'PENDING' : 'APPROVED'),
          basisPoints: input.basisPoints ?? null,
          codes: { create: { applicationId, code: randomReferralCode() } },
        },
        include: partnerInclude,
      });
      return partner;
    } catch (err) {
      if (isUniqueViolation(err)) throw referralErrors.partnerExists();
      throw err;
    }
  },

  async updatePartner(applicationId: string, partnerId: string, patch: { status?: ReferralPartnerStatus | undefined; basisPoints?: number | null | undefined }) {
    const partner = await this.getPartner(applicationId, partnerId);
    if (patch.basisPoints != null && partner.program.commissionKind !== 'PERCENT') {
      throw referralErrors.termsInvalid('a partner rate applies to PERCENT programs only.');
    }
    return prisma.referralPartner.update({
      where: { id: partner.id },
      data: {
        ...(patch.status !== undefined && { status: patch.status }),
        ...(patch.basisPoints !== undefined && { basisPoints: patch.basisPoints }),
      },
      include: partnerInclude,
    });
  },

  /** Add a code: the operator's own choice, or a random one. */
  async addCode(applicationId: string, partnerId: string, code?: string | undefined) {
    const partner = await this.getPartner(applicationId, partnerId);
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM referral_partners WHERE id = ${partner.id} FOR UPDATE`;
      const active = await tx.referralCode.count({ where: { partnerId: partner.id, disabledAt: null } });
      if (active >= MAX_ACTIVE_CODES) throw referralErrors.codeLimit(MAX_ACTIVE_CODES);
      const value = code === undefined ? randomReferralCode() : normalizeReferralCode(code);
      try {
        return await tx.referralCode.create({ data: { applicationId, partnerId: partner.id, code: value } });
      } catch (err) {
        if (isUniqueViolation(err)) throw referralErrors.codeTaken(value);
        throw err;
      }
    });
  },

  async disableCode(applicationId: string, partnerId: string, codeId: string) {
    const disabled = await prisma.referralCode.updateMany({
      where: { id: codeId, partnerId, applicationId, disabledAt: null },
      data: { disabledAt: new Date() },
    });
    if (disabled.count === 0 && (await prisma.referralCode.count({ where: { id: codeId, partnerId, applicationId } })) === 0) {
      throw referralErrors.codeNotFound();
    }
  },

  listAttributions(
    applicationId: string,
    filter: { status?: ReferralAttributionStatus | undefined; partnerId?: string | undefined; programId?: string | undefined },
    page: { take: number; skip: number },
  ) {
    const where = { applicationId, ...given(filter) };
    return Promise.all([
      prisma.referralAttribution.findMany({ where, orderBy: { attributedAt: 'desc' }, ...page }),
      prisma.referralAttribution.count({ where }),
    ]);
  },

  /**
   * Decide an attribution held for review. Approving lets its held commission
   * become payable; rejecting takes back whatever it earned.
   */
  async reviewAttribution(applicationId: string, attributionId: string, decision: 'ACTIVE' | 'REJECTED', actorId: string) {
    return prisma.$transaction(async (tx) => {
      const row = await tx.referralAttribution.findFirst({ where: { id: attributionId, applicationId } });
      if (row === null) throw referralErrors.attributionNotFound();
      const decided = await decideReview(tx, row, decision, decision === 'ACTIVE' ? null : 'rejected_in_review', actorId);
      if (!decided) throw referralErrors.attributionNotInReview();
      return tx.referralAttribution.findUniqueOrThrow({ where: { id: row.id } });
    });
  },
};
