/** The line under a plan's name in the portal says what buying it gives. */

import { describe, expect, it } from 'vitest';
import { planGives } from '@/lib/format';

describe('what a plan gives', () => {
  it('names the computers a licence covers and that it is paid once', () => {
    expect(planGives({ kind: 'LICENSE', licenseKind: 'SEATS', licenseSeatsAllowed: 2 })).toBe('A licence key for 2 computers. Pay once.');
    expect(planGives({ kind: 'LICENSE', licenseKind: 'SEATS', licenseSeatsAllowed: 1 })).toBe('A licence key for 1 computer. Pay once.');
    expect(planGives({ kind: 'LICENSE', licenseKind: 'PERPETUAL' })).toBe('A licence key that does not expire. Pay once.');
  });

  it('says how long a timed licence works', () => {
    expect(planGives({ kind: 'LICENSE', licenseKind: 'TIMED', licenseDurationDays: 365 })).toBe('A licence key that works for 365 days.');
  });

  it('mentions a free trial, and adds nothing to a plain subscription', () => {
    expect(planGives({ kind: 'SUBSCRIPTION', trialDays: 14 })).toBe('Free for 14 days, then billed.');
    expect(planGives({ kind: 'SUBSCRIPTION', trialDays: null })).toBeNull();
  });
});
