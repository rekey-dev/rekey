/**
 * Referral programs in the panel: the rows the API returns, and reading the
 * program and money forms into what the API takes.
 */

import { basisPointsToPercentText, percentToBasisPoints } from './coupon-form';
import { formatMoney } from './format';
import { majorToMinor } from './money-input';

export interface ReferralProgramRow {
  id: string;
  key: string;
  name: string;
  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  commissionKind: 'PERCENT' | 'FLAT';
  basisPoints: number | null;
  amounts: Array<{ currency: string; amount: number }>;
  appliesTo: 'FIRST_PAYMENT' | 'RECURRING';
  maxCommissionedPayments: number | null;
  commissionMonths: number | null;
  attributionModel: 'FIRST_TOUCH' | 'LAST_TOUCH';
  attributionWindowDays: number;
  conversionWindowDays: number | null;
  holdDays: number;
  planSlugs: string[];
  partnerApproval: boolean;
  createdAt: string;
}

export interface ReferralCodeRow {
  id: string;
  code: string;
  disabledAt: string | null;
  createdAt: string;
}

export interface ReferralPartnerRow {
  id: string;
  programId: string;
  programKey: string;
  endUserId: string | null;
  /** Null once the partner is erased. */
  email: string | null;
  status: 'PENDING' | 'APPROVED' | 'SUSPENDED';
  basisPoints: number | null;
  codes: ReferralCodeRow[];
  createdAt: string;
}

export interface ReferralBalance {
  currency: string;
  balance: number;
  payable: number;
}

export interface ReferralAttributionRow {
  id: string;
  programId: string;
  partnerId: string;
  refereeEndUserId: string;
  refereeEmail: string | null;
  source: 'LINK' | 'CODE' | 'API';
  status: 'ACTIVE' | 'IN_REVIEW' | 'REJECTED' | 'EXPIRED';
  reason: string | null;
  attributedAt: string;
  firstPaidAt: string | null;
  commissionedPayments: number;
}

export interface CommissionEntryRow {
  id: string;
  kind: 'ACCRUAL' | 'REVERSAL' | 'ADJUSTMENT' | 'PAYOUT';
  amount: number;
  currency: string;
  paymentId: string | null;
  availableAt: string;
  note: string | null;
  createdAt: string;
}

export interface ReferralPayoutRow {
  id: string;
  amount: number;
  currency: string;
  method: string;
  externalReference: string | null;
  status: 'RECORDED' | 'VOIDED';
  createdAt: string;
  voidedAt: string | null;
}

export interface PayableRow {
  partnerId: string;
  endUserId: string | null;
  email: string | null;
  currency: string;
  payable: number;
}

/** Why an attribution is held or refused, in the operator's words. */
export const ATTRIBUTION_REASON: Record<string, string> = {
  same_device: 'Signed in from a device the partner also uses',
  chargeback: 'A payment was charged back',
  self_referral: 'The partner referred themself',
  same_email: 'Same mailbox as the partner',
  same_organization: 'In a team account with the partner',
  conversion_window_passed: 'Did not pay within the window',
  rejected_in_review: 'Rejected in review',
};

/**
 * What a program pays, as one line.
 *
 * @example
 * programTerms({ commissionKind: 'PERCENT', basisPoints: 2000, amounts: [], appliesTo: 'RECURRING', maxCommissionedPayments: 12, commissionMonths: null });
 * // '20% of every payment, up to 12 payments'
 */
export function programTerms(
  p: Pick<ReferralProgramRow, 'commissionKind' | 'basisPoints' | 'amounts' | 'appliesTo' | 'maxCommissionedPayments' | 'commissionMonths'>,
): string {
  const rate =
    p.commissionKind === 'PERCENT'
      ? `${basisPointsToPercentText(p.basisPoints ?? 0)}%`
      : p.amounts.map((a) => formatMoney(a.amount, a.currency)).join(' or ');
  if (p.appliesTo === 'FIRST_PAYMENT') return `${rate} of the first payment`;
  const caps = [
    p.maxCommissionedPayments !== null ? `up to ${p.maxCommissionedPayments} payments` : null,
    p.commissionMonths !== null ? `for ${p.commissionMonths} months` : null,
  ].filter((c): c is string => c !== null);
  return [`${rate} of every payment`, ...caps].join(', ');
}

export type ProgramFormRead = { ok: true; body: Record<string, unknown> } | { ok: false; code: string };

const KEY = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function wholeNumber(raw: FormDataEntryValue | null, min: number, max: number): number | null | 'bad' {
  const text = String(raw ?? '').trim();
  if (text === '') return null;
  if (!/^\d+$/.test(text)) return 'bad';
  const n = Number(text);
  return n >= min && n <= max ? n : 'bad';
}

/**
 * The new-program form as the body of POST .../referrals/programs. A
 * percentage is typed as a percentage and sent as basis points; a flat
 * reward is typed as its currency is written and sent in minor units.
 *
 * @example
 * readProgramForm(form); // { ok: true, body: { key: 'partners', commissionKind: 'PERCENT', basisPoints: 2000, ... } }
 */
export function readProgramForm(form: FormData): ProgramFormRead {
  const key = String(form.get('key') ?? '').trim();
  const name = String(form.get('name') ?? '').trim();
  if (!KEY.test(key)) return { ok: false, code: 'bad-key' };
  if (name === '') return { ok: false, code: 'missing-name' };
  const appliesTo = form.get('appliesTo') === 'FIRST_PAYMENT' ? 'FIRST_PAYMENT' : 'RECURRING';
  const body: Record<string, unknown> = {
    key,
    name,
    appliesTo,
    attributionModel: form.get('attributionModel') === 'FIRST_TOUCH' ? 'FIRST_TOUCH' : 'LAST_TOUCH',
    partnerApproval: form.get('partnerApproval') === 'on',
  };

  if (form.get('commissionKind') === 'FLAT') {
    const currency = String(form.get('currency') ?? '').trim().toUpperCase();
    const amount = majorToMinor(String(form.get('amount') ?? ''), currency);
    if (amount === null || amount < 1) return { ok: false, code: 'bad-amount' };
    Object.assign(body, { commissionKind: 'FLAT', amounts: [{ currency, amount }] });
  } else {
    const basisPoints = percentToBasisPoints(String(form.get('percent') ?? ''));
    if (basisPoints === null) return { ok: false, code: 'bad-percent' };
    Object.assign(body, { commissionKind: 'PERCENT', basisPoints });
  }

  const numbers = {
    attributionWindowDays: wholeNumber(form.get('attributionWindowDays'), 1, 365),
    holdDays: wholeNumber(form.get('holdDays'), 0, 365),
    maxCommissionedPayments: appliesTo === 'RECURRING' ? wholeNumber(form.get('maxCommissionedPayments'), 1, 1000) : null,
  };
  for (const [field, value] of Object.entries(numbers)) {
    if (value === 'bad') return { ok: false, code: `bad-${field}` };
    if (value !== null) body[field] = value;
  }
  return { ok: true, body };
}

export type MoneyFormRead = { ok: true; amount: number; currency: string } | { ok: false; code: string };

/**
 * An amount typed in major units of a currency, as minor units. `signed`
 * allows a leading minus, for adjustments.
 *
 * @example
 * readMoneyForm('12.50', 'usd'); // { ok: true, amount: 1250, currency: 'USD' }
 * readMoneyForm('-3', 'USD', { signed: true }); // { ok: true, amount: -300, currency: 'USD' }
 */
export function readMoneyForm(rawAmount: string, rawCurrency: string, opts: { signed?: boolean } = {}): MoneyFormRead {
  const currency = rawCurrency.trim().toUpperCase();
  const text = rawAmount.trim();
  const negative = opts.signed === true && text.startsWith('-');
  const minor = majorToMinor(negative ? text.slice(1) : text, currency);
  if (minor === null || minor === 0) return { ok: false, code: 'bad-amount' };
  return { ok: true, amount: negative ? -minor : minor, currency };
}
