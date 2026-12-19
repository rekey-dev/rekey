/**
 * The referral program and payout forms: a percentage typed as a percentage
 * and sent as basis points, amounts typed in major units and sent in minor
 * units, and what a program pays read back as one line.
 */

import { describe, expect, it } from 'vitest';
import { programTerms, readMoneyForm, readProgramForm } from '@/lib/referrals';

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe('the new-program form', () => {
  it('sends a percentage as basis points, and the limits that were filled', () => {
    expect(
      readProgramForm(form({ key: 'partners', name: 'Partners', commissionKind: 'PERCENT', percent: '12.5', appliesTo: 'RECURRING', maxCommissionedPayments: '12', holdDays: '0', attributionWindowDays: '' })),
    ).toEqual({
      ok: true,
      body: {
        key: 'partners',
        name: 'Partners',
        commissionKind: 'PERCENT',
        basisPoints: 1250,
        appliesTo: 'RECURRING',
        attributionModel: 'LAST_TOUCH',
        partnerApproval: false,
        maxCommissionedPayments: 12,
        holdDays: 0,
      },
    });
  });

  it('sends a fixed amount in minor units of its currency, and no payment limit for a first payment', () => {
    const read = readProgramForm(form({ key: 'k', name: 'N', commissionKind: 'FLAT', amount: '10', currency: 'usd', appliesTo: 'FIRST_PAYMENT', maxCommissionedPayments: '5', partnerApproval: 'on' }));
    expect(read).toMatchObject({ ok: true, body: { commissionKind: 'FLAT', amounts: [{ currency: 'USD', amount: 1000 }], partnerApproval: true } });
    expect(read.ok && 'maxCommissionedPayments' in read.body).toBe(false);
  });

  it('names the field that cannot be sent', () => {
    expect(readProgramForm(form({ key: 'Bad Key', name: 'N' }))).toEqual({ ok: false, code: 'bad-key' });
    expect(readProgramForm(form({ key: 'k', name: '' }))).toEqual({ ok: false, code: 'missing-name' });
    expect(readProgramForm(form({ key: 'k', name: 'N', percent: '0' }))).toEqual({ ok: false, code: 'bad-percent' });
    expect(readProgramForm(form({ key: 'k', name: 'N', commissionKind: 'FLAT', amount: '1.234', currency: 'USD' }))).toEqual({ ok: false, code: 'bad-amount' });
    expect(readProgramForm(form({ key: 'k', name: 'N', percent: '10', holdDays: '3.5' }))).toEqual({ ok: false, code: 'bad-holdDays' });
  });
});

describe('an amount typed for a payout or adjustment', () => {
  it('is sent in minor units, negative only where allowed', () => {
    expect(readMoneyForm('12.50', 'usd')).toEqual({ ok: true, amount: 1250, currency: 'USD' });
    expect(readMoneyForm('1500', 'JPY')).toEqual({ ok: true, amount: 1500, currency: 'JPY' });
    expect(readMoneyForm('-3', 'USD', { signed: true })).toEqual({ ok: true, amount: -300, currency: 'USD' });
    expect(readMoneyForm('-3', 'USD')).toEqual({ ok: false, code: 'bad-amount' });
    expect(readMoneyForm('0', 'USD')).toEqual({ ok: false, code: 'bad-amount' });
  });
});

describe('what a program pays', () => {
  const terms = { commissionKind: 'PERCENT' as const, basisPoints: 2000, amounts: [], appliesTo: 'RECURRING' as const, maxCommissionedPayments: 12, commissionMonths: null };
  it('reads as one line', () => {
    expect(programTerms(terms)).toBe('20% of every payment, up to 12 payments');
    expect(programTerms({ ...terms, appliesTo: 'FIRST_PAYMENT' })).toBe('20% of the first payment');
  });
});
