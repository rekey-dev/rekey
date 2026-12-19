/**
 * A product that sells only through the owner's own billing system has no
 * checkout in Rekey, so its coupons page must not say a buyer enters a code
 * there.
 */

import { describe, expect, it } from 'vitest';
import { checkoutTakesCoupons, couponsPageDescription, rekeyRunsCheckout } from '@/lib/coupon-form';

const external = { capabilities: { checkout: false }, status: { enabled: true } };
const stripe = { capabilities: { checkout: true }, status: { enabled: true } };
const stripeOff = { capabilities: { checkout: true }, status: { enabled: false } };

describe('coupons on a product with no Rekey checkout', () => {
  it('knows when only the own billing system is enabled', () => {
    expect(rekeyRunsCheckout([external])).toBe(false);
    expect(rekeyRunsCheckout([external, stripeOff])).toBe(false);
    expect(rekeyRunsCheckout([external, stripe])).toBe(true);
    expect(rekeyRunsCheckout([])).toBe(true);
  });

  it('does not tell the owner a buyer enters the code at checkout', () => {
    expect(couponsPageDescription(true)).toMatch(/enters at checkout/);
    expect(couponsPageDescription(false)).not.toMatch(/enters at checkout/);
    expect(couponsPageDescription(false)).toMatch(/runs no checkout/);
  });

  it('does not promise a discount when every checkout provider refuses Rekey coupons', () => {
    const tebex = { capabilities: { checkout: true }, status: { enabled: true } };
    const stripeTakes = { capabilities: { checkout: true, discounts: { oneTime: true, recurring: true } }, status: { enabled: true } };
    expect(checkoutTakesCoupons([tebex])).toBe(false);
    expect(checkoutTakesCoupons([tebex, external])).toBe(false);
    expect(checkoutTakesCoupons([tebex, stripeTakes])).toBe(true);
    expect(checkoutTakesCoupons([external])).toBe(true);
    expect(couponsPageDescription(true, false)).not.toMatch(/enters at checkout/);
    expect(couponsPageDescription(true, false)).toMatch(/refused at checkout/);
  });
});
