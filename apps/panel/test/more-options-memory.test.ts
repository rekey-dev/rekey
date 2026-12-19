import { describe, expect, it } from 'vitest';
import { readOpenForms, writeOpenForms } from '@/lib/more-options';

describe('remembered "More options" blocks', () => {
  it('round-trips the forms left open', () => {
    expect(readOpenForms(writeOpenForms(['coupon-create', 'plan-edit']))).toEqual(['coupon-create', 'plan-edit']);
  });

  it('reads nothing from a missing or tampered cookie', () => {
    expect(readOpenForms(undefined)).toEqual([]);
    expect(readOpenForms('<script>.Plan Edit.coupon-create')).toEqual(['coupon-create']);
  });

  it('keeps the cookie bounded however many forms are opened', () => {
    const many = Array.from({ length: 200 }, (_, i) => `form-${i}`);
    expect(readOpenForms(writeOpenForms(many))).toHaveLength(60);
  });
});
