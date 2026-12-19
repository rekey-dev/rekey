/**
 * Attributing a buyer to the partner whose code brought them.
 *
 * Refusals are recorded, not thrown: a REJECTED attribution with its reason is
 * what lets the operator see a partner referring themselves. Nothing here ever
 * tells the buyer or the partner which rule applied.
 */

import { Prisma, type PrismaClient, type ReferralAttributionSource, type ReferralAttributionStatus } from '@prisma/client';
import { recipientCapKey } from '../email/custom/send-caps.js';

type Db = PrismaClient | Prisma.TransactionClient;

const DAY_MS = 86_400_000;

export interface AttributeInput {
  applicationId: string;
  refereeEndUserId: string;
  code: string;
  source: ReferralAttributionSource;
  /** When the buyer followed the link, from a signed referral token. Absent for a typed code or a server call. */
  clickedAt?: Date | undefined;
  now?: Date | undefined;
}

export type AttributeOutcome =
  | { outcome: 'attributed'; attributionId: string; status: Extract<ReferralAttributionStatus, 'ACTIVE' | 'IN_REVIEW'> }
  | { outcome: 'rejected'; attributionId: string; reason: 'self_referral' | 'same_email' | 'same_organization' }
  | {
      outcome: 'ignored';
      reason: 'unknown_referee' | 'unknown_code' | 'program_inactive' | 'partner_not_approved' | 'window_passed' | 'existing_customer' | 'already_attributed';
    };

/** Codes are case-insensitive and stored lowercase. */
export function normalizeReferralCode(code: string): string {
  return code.trim().toLowerCase();
}

async function selfReferralReason(
  db: Db,
  applicationId: string,
  partnerEndUserId: string | null,
  refereeEndUserId: string,
): Promise<'self_referral' | 'same_email' | 'same_organization' | null> {
  if (partnerEndUserId === null) return null;
  if (partnerEndUserId === refereeEndUserId) return 'self_referral';
  const people = await db.endUser.findMany({
    where: { applicationId, id: { in: [partnerEndUserId, refereeEndUserId] } },
    select: { email: true },
  });
  if (people.length === 2 && recipientCapKey(people[0]!.email) === recipientCapKey(people[1]!.email)) return 'same_email';
  const sharedOrganization = await db.organizationMembership.findFirst({
    where: {
      endUserId: refereeEndUserId,
      organization: { applicationId, memberships: { some: { endUserId: partnerEndUserId } } },
    },
    select: { id: true },
  });
  return sharedOrganization === null ? null : 'same_organization';
}

async function sharesADevice(db: Db, applicationId: string, partnerEndUserId: string | null, refereeEndUserId: string): Promise<boolean> {
  if (partnerEndUserId === null) return false;
  const partnerDevices = await db.device.findMany({
    where: { applicationId, endUserId: partnerEndUserId },
    select: { fingerprint: true },
  });
  if (partnerDevices.length === 0) return false;
  const shared = await db.device.findFirst({
    where: { applicationId, endUserId: refereeEndUserId, fingerprint: { in: partnerDevices.map((d) => d.fingerprint) } },
    select: { id: true },
  });
  return shared !== null;
}

/**
 * Attribute a buyer to the partner who owns `code`, applying the program's
 * window and touch rules and the self-referral checks.
 *
 * @example
 * const result = await attributeReferee(prisma, { applicationId, refereeEndUserId, code: 'k3x9q2', source: 'LINK', clickedAt });
 */
export async function attributeReferee(db: Db, input: AttributeInput): Promise<AttributeOutcome> {
  const now = input.now ?? new Date();
  const referee = await db.endUser.findFirst({
    where: { id: input.refereeEndUserId, applicationId: input.applicationId },
    select: { id: true },
  });
  if (referee === null) return { outcome: 'ignored', reason: 'unknown_referee' };
  const code = await db.referralCode.findUnique({
    where: { applicationId_code: { applicationId: input.applicationId, code: normalizeReferralCode(input.code) } },
    include: { partner: { include: { program: true } } },
  });
  if (code === null || code.disabledAt !== null) return { outcome: 'ignored', reason: 'unknown_code' };
  const { partner } = code;
  const { program } = partner;
  if (program.status !== 'ACTIVE') return { outcome: 'ignored', reason: 'program_inactive' };
  if (partner.status !== 'APPROVED') return { outcome: 'ignored', reason: 'partner_not_approved' };
  if (input.clickedAt !== undefined && now.getTime() - input.clickedAt.getTime() > program.attributionWindowDays * DAY_MS) {
    return { outcome: 'ignored', reason: 'window_passed' };
  }

  const paidBefore = await db.payment.findFirst({
    where: { applicationId: input.applicationId, endUserId: input.refereeEndUserId, status: { in: ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } },
    select: { id: true },
  });
  if (paidBefore !== null) return { outcome: 'ignored', reason: 'existing_customer' };

  const refused = await selfReferralReason(db, input.applicationId, partner.endUserId, input.refereeEndUserId);
  const status: ReferralAttributionStatus =
    refused !== null ? 'REJECTED' : (await sharesADevice(db, input.applicationId, partner.endUserId, input.refereeEndUserId)) ? 'IN_REVIEW' : 'ACTIVE';
  const fields = {
    partnerId: partner.id,
    codeId: code.id,
    source: input.source,
    status,
    reason: refused ?? (status === 'IN_REVIEW' ? 'same_device' : null),
    clickedAt: input.clickedAt ?? null,
    attributedAt: now,
  };

  const existing = await db.referralAttribution.findUnique({
    where: { programId_refereeEndUserId: { programId: program.id, refereeEndUserId: input.refereeEndUserId } },
  });
  let attributionId: string;
  if (existing === null) {
    try {
      attributionId = (
        await db.referralAttribution.create({
          data: { applicationId: input.applicationId, programId: program.id, refereeEndUserId: input.refereeEndUserId, ...fields },
        })
      ).id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { outcome: 'ignored', reason: 'already_attributed' };
      throw err;
    }
  } else {
    const replaceable =
      existing.status === 'REJECTED' ||
      (program.attributionModel === 'LAST_TOUCH' && existing.status === 'ACTIVE' && refused === null);
    if (!replaceable || existing.partnerId === partner.id) return { outcome: 'ignored', reason: 'already_attributed' };
    const moved = await db.referralAttribution.updateMany({
      where: { id: existing.id, firstPaidAt: null, status: existing.status },
      data: fields,
    });
    if (moved.count === 0) return { outcome: 'ignored', reason: 'already_attributed' };
    attributionId = existing.id;
  }

  if (refused !== null) return { outcome: 'rejected', attributionId, reason: refused };
  return { outcome: 'attributed', attributionId, status: status as 'ACTIVE' | 'IN_REVIEW' };
}
