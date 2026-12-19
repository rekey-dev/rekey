/**
 * Wire shapes for referrals, and their JSON schemas. Response schemas list
 * every field, so Fastify's serializer drops anything a row carries that is
 * not on this list.
 */

import type {
  CommissionEntry,
  ReferralAttribution,
  ReferralCode,
  ReferralPartner,
  ReferralPayout,
  ReferralProgram,
  ReferralProgramAmount,
} from '@prisma/client';
import type { PartnerBalance } from './referral-payouts.service.js';

type JsonSchema = Record<string, unknown>;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

const str = (description: string): JsonSchema => ({ type: 'string', description });
const nullableStr = (description: string): JsonSchema => ({ type: 'string', nullable: true, description });
const int = (description: string): JsonSchema => ({ type: 'integer', description });
const nullableInt = (description: string): JsonSchema => ({ type: 'integer', nullable: true, description });
const dateTime = (description: string): JsonSchema => ({ type: 'string', format: 'date-time', description });
const nullableDateTime = (description: string): JsonSchema => ({ type: 'string', nullable: true, format: 'date-time', description });

export type ObjectSchema = JsonSchema & { type: 'object'; properties: Record<string, JsonSchema>; required: string[] };

function object(properties: Record<string, JsonSchema>): ObjectSchema {
  return { type: 'object', properties, required: Object.keys(properties) };
}

export const PROGRAM_SCHEMA = object({
  id: str('The program id.'),
  key: str('Your stable name for the program, unique in this Application.'),
  name: str('Shown to partners.'),
  status: { type: 'string', enum: ['ACTIVE', 'PAUSED', 'ARCHIVED'], description: 'Only an ACTIVE program attributes buyers or earns commission.' },
  commissionKind: { type: 'string', enum: ['PERCENT', 'FLAT'] },
  basisPoints: nullableInt('PERCENT only: 2000 is 20% of what the buyer paid.'),
  amounts: {
    type: 'array',
    description: 'FLAT only: the commission per payment in each currency, in minor units. A payment in any other currency earns nothing.',
    items: object({ currency: str('Upper-case ISO 4217.'), amount: int('Minor units of `currency`.') }),
  },
  appliesTo: { type: 'string', enum: ['FIRST_PAYMENT', 'RECURRING'] },
  maxCommissionedPayments: nullableInt('RECURRING only: the most payments that earn. Null is no cap.'),
  commissionMonths: nullableInt('RECURRING only: months after the first payment that still earn. Null is no cap.'),
  attributionModel: { type: 'string', enum: ['FIRST_TOUCH', 'LAST_TOUCH'] },
  attributionWindowDays: int('Days from a click on a referral link to sign-up.'),
  conversionWindowDays: nullableInt('Days from attribution to the first payment. Null is no limit.'),
  holdDays: int('Days from a payment until its commission is payable.'),
  planSlugs: { type: 'array', items: { type: 'string' }, description: 'Plans that earn commission. Empty is every plan.' },
  partnerApproval: { type: 'boolean', description: 'New partners wait for an operator before their codes work.' },
  createdAt: dateTime('When the program was created.'),
});

export function serializeProgram(p: ReferralProgram & { amounts: ReferralProgramAmount[] }) {
  return {
    id: p.id,
    key: p.key,
    name: p.name,
    status: p.status,
    commissionKind: p.commissionKind,
    basisPoints: p.basisPoints,
    amounts: p.amounts.map((a) => ({ currency: a.currency, amount: a.amount })),
    appliesTo: p.appliesTo,
    maxCommissionedPayments: p.maxCommissionedPayments,
    commissionMonths: p.commissionMonths,
    attributionModel: p.attributionModel,
    attributionWindowDays: p.attributionWindowDays,
    conversionWindowDays: p.conversionWindowDays,
    holdDays: p.holdDays,
    planSlugs: p.planSlugs,
    partnerApproval: p.partnerApproval,
    createdAt: p.createdAt.toISOString(),
  };
}

export const CODE_SCHEMA = object({
  id: str('The code id.'),
  code: str('What goes in a link as `?ref=` or is typed at checkout. Lowercase.'),
  disabledAt: nullableDateTime('When the code stopped working. Null while it works.'),
  createdAt: dateTime('When the code was added.'),
});

export function serializeCode(c: ReferralCode) {
  return { id: c.id, code: c.code, disabledAt: iso(c.disabledAt), createdAt: c.createdAt.toISOString() };
}

export const PARTNER_SCHEMA = object({
  id: str('The partner id.'),
  programId: str('The program the partner earns in.'),
  programKey: str('That program\'s key.'),
  endUserId: nullableStr('The end user who earns. Null once that end user is erased; the ledger stays.'),
  status: { type: 'string', enum: ['PENDING', 'APPROVED', 'SUSPENDED'], description: 'Only an APPROVED partner\'s codes attribute buyers and earn.' },
  basisPoints: nullableInt('This partner\'s own rate, replacing the program\'s. PERCENT programs only.'),
  codes: { type: 'array', items: CODE_SCHEMA, description: 'At most 10 active codes.' },
  createdAt: dateTime('When the partner joined or was added.'),
});

export function serializePartner(p: ReferralPartner & { codes: ReferralCode[]; program: { key: string } }) {
  return {
    id: p.id,
    programId: p.programId,
    programKey: p.program.key,
    endUserId: p.endUserId,
    status: p.status,
    basisPoints: p.basisPoints,
    codes: p.codes.map(serializeCode),
    createdAt: p.createdAt.toISOString(),
  };
}

export const ATTRIBUTION_SCHEMA = object({
  id: str('The attribution id.'),
  programId: str('The program.'),
  partnerId: str('The partner credited with the buyer.'),
  codeId: nullableStr('The code that brought the buyer.'),
  refereeEndUserId: str('The buyer.'),
  source: { type: 'string', enum: ['LINK', 'CODE', 'API'], description: 'A followed link, a typed code, or your server.' },
  status: {
    type: 'string',
    enum: ['ACTIVE', 'IN_REVIEW', 'REJECTED', 'EXPIRED'],
    description: 'IN_REVIEW earns but is not payable until approved; REJECTED and EXPIRED earn nothing.',
  },
  reason: nullableStr('Why it is REJECTED, IN_REVIEW or EXPIRED: `self_referral`, `same_email`, `same_organization`, `same_device`, `chargeback`, `conversion_window_passed`, `rejected_in_review`.'),
  clickedAt: nullableDateTime('When the buyer followed the link, for a LINK attribution.'),
  attributedAt: dateTime('When the buyer was attributed.'),
  firstPaidAt: nullableDateTime('The buyer\'s first payment that earned commission.'),
  commissionedPayments: int('How many of the buyer\'s payments have earned commission.'),
});

export function serializeAttribution(a: ReferralAttribution) {
  return {
    id: a.id,
    programId: a.programId,
    partnerId: a.partnerId,
    codeId: a.codeId,
    refereeEndUserId: a.refereeEndUserId,
    source: a.source,
    status: a.status,
    reason: a.reason,
    clickedAt: iso(a.clickedAt),
    attributedAt: a.attributedAt.toISOString(),
    firstPaidAt: iso(a.firstPaidAt),
    commissionedPayments: a.commissionedPayments,
  };
}

export const ENTRY_SCHEMA = object({
  id: str('The ledger entry id.'),
  kind: { type: 'string', enum: ['ACCRUAL', 'REVERSAL', 'ADJUSTMENT', 'PAYOUT'] },
  amount: int('Signed minor units: positive in the partner\'s favour, negative for reversals and payouts.'),
  currency: str('Upper-case ISO 4217.'),
  paymentId: nullableStr('The payment that earned or lost it.'),
  refundId: nullableStr('The refund or chargeback that took it back.'),
  payoutId: nullableStr('The payout it records.'),
  availableAt: dateTime('When it counts towards what is payable.'),
  note: nullableStr('An adjustment\'s reason.'),
  createdAt: dateTime('When it was written.'),
});

export function serializeEntry(e: CommissionEntry) {
  return {
    id: e.id,
    kind: e.kind,
    amount: e.amount,
    currency: e.currency,
    paymentId: e.paymentId,
    refundId: e.refundId,
    payoutId: e.payoutId,
    availableAt: e.availableAt.toISOString(),
    note: e.note,
    createdAt: e.createdAt.toISOString(),
  };
}

export const PAYOUT_SCHEMA = object({
  id: str('The payout id.'),
  partnerId: str('The partner paid.'),
  amount: int('Minor units of `currency`.'),
  currency: str('Upper-case ISO 4217.'),
  method: str('How it was paid, in the operator\'s words.'),
  externalReference: nullableStr('The operator\'s own id for the transfer.'),
  status: { type: 'string', enum: ['RECORDED', 'VOIDED'] },
  createdAt: dateTime('When it was recorded.'),
  voidedAt: nullableDateTime('When it was voided.'),
});

export function serializePayout(p: ReferralPayout) {
  return {
    id: p.id,
    partnerId: p.partnerId,
    amount: p.amount,
    currency: p.currency,
    method: p.method,
    externalReference: p.externalReference,
    status: p.status,
    createdAt: p.createdAt.toISOString(),
    voidedAt: iso(p.voidedAt),
  };
}

export const BALANCE_SCHEMA = object({
  currency: str('Upper-case ISO 4217. Balances in different currencies are never added.'),
  balance: int('Signed minor units in the ledger: earned, less taken back and paid.'),
  payable: int('Minor units that may be paid now. Held commission and commission under review are left out.'),
});

export function serializeBalance(b: PartnerBalance) {
  return { currency: b.currency, balance: b.balance, payable: b.payable };
}
