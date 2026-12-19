import { describe, expect, it } from 'vitest';
import { couponCreateFormKey, couponEndFor } from '@/lib/coupon-form';

describe('the new-coupon form key', () => {
  it('stays the same through a refused save, so what was typed is kept', () => {
    // After one create the URL carries ?created=…; the refusal that follows does not.
    // The key depends on the saved coupons only, never on that flag.
    const afterCreate = couponCreateFormKey(1, ['c_1']);
    const afterRefusal = couponCreateFormKey(1, ['c_1']);
    expect(afterRefusal).toBe(afterCreate);
  });

  it('changes when a coupon is added, which empties the form', () => {
    expect(couponCreateFormKey(2, ['c_2', 'c_1'])).not.toBe(couponCreateFormKey(1, ['c_1']));
    // On a later page the new coupon is off screen, but the total still moves.
    expect(couponCreateFormKey(51, ['c_9'])).not.toBe(couponCreateFormKey(50, ['c_9']));
  });
});

describe('coupon end-date shortcuts', () => {
  const at = (iso: string): Date => new Date(iso);

  it('counts a week and calendar months from now', () => {
    const now = at('2026-03-01T10:00:00');
    expect(couponEndFor('week', now)).toBe(at('2026-03-08T10:00:00').toISOString());
    expect(couponEndFor('month', now)).toBe(at('2026-04-01T10:00:00').toISOString());
    expect(couponEndFor('quarter', now)).toBe(at('2026-06-01T10:00:00').toISOString());
  });

  it('ends a month from 31 January on the last day of February', () => {
    expect(couponEndFor('month', at('2026-01-31T12:00:00'))).toBe(at('2026-02-28T12:00:00').toISOString());
  });

  it('has no end for never, and leaves a chosen date to the owner', () => {
    expect(couponEndFor('never', at('2026-01-31T12:00:00'))).toBeNull();
    expect(couponEndFor('custom', at('2026-01-31T12:00:00'))).toBeNull();
  });
});
