/**
 * How many payments of a subscription a coupon comes off: the first, those of
 * a number of months, or all of them.
 *
 * Kept in `Coupon.metadata` under a key of its own that no reader is shown. A
 * coupon without it comes off one payment. The key stays once it was set,
 * which is how the totals know to look at renewals (coupon-stats.ts).
 */

import type { Coupon, CouponDiscountType } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';
import { billingCredentialsService } from '../billing/credentials.service.js';
import { getModule } from '../billing/providers/registry.js';

export type CouponDuration = 'once' | 'repeating' | 'forever';

export interface CouponDurationTerms {
  duration: CouponDuration;
  /** Months from the start of the subscription. Null unless `repeating`. */
  durationMonths: number | null;
}

export interface CouponDurationInput {
  duration?: CouponDuration | undefined;
  durationMonths?: number | null | undefined;
}

const KEY = 'rekeyDuration';
export const MAX_DURATION_MONTHS = 36;
const ONCE: CouponDurationTerms = { duration: 'once', durationMonths: null };

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function isMonths(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_DURATION_MONTHS;
}

/**
 * @example
 * durationOf(coupon); // { duration: 'repeating', durationMonths: 6 }
 */
export function durationOf(coupon: Pick<Coupon, 'metadata'>): CouponDurationTerms {
  const stored = record(record(coupon.metadata)[KEY]);
  if (stored.duration === 'forever') return { duration: 'forever', durationMonths: null };
  if (stored.duration === 'repeating' && isMonths(stored.durationMonths)) {
    return { duration: 'repeating', durationMonths: stored.durationMonths };
  }
  return ONCE;
}

/** Whether the coupon comes, or once came, off more than one payment. */
export function hasEverRepeated(coupon: Pick<Coupon, 'metadata'>): boolean {
  return KEY in record(coupon.metadata);
}

/** The operator's own metadata, without Rekey's key. */
export function operatorMetadata(metadata: unknown): Record<string, unknown> {
  const { [KEY]: _own, ...theirs } = record(metadata);
  return theirs;
}

/** The metadata to store: the operator's, and the duration when it is, or was, more than one payment. */
export function metadataWithDuration(metadata: unknown, terms: CouponDurationTerms, hadOne = false): Record<string, unknown> {
  return { ...operatorMetadata(metadata), ...((hadOne || terms.duration !== 'once') && { [KEY]: terms }) };
}

function invalid(message: string, fix: string): RekeyError {
  return new RekeyError({ statusCode: 400, code: 'COUPON_DURATION_INVALID', message, fix });
}

/**
 * The duration after a create or an update, or null when the body names none.
 *
 * Percentages only: a fixed amount that suits a large plan can be the whole
 * price of a smaller one the customer switches to later, which would make that
 * plan free for good.
 *
 * @example
 * couponDurationAfter('PERCENT', { duration: 'repeating', durationMonths: 6 }); // { duration: 'repeating', durationMonths: 6 }
 */
export function couponDurationAfter(
  discountType: CouponDiscountType,
  input: CouponDurationInput,
  stored: CouponDurationTerms = ONCE,
): CouponDurationTerms | null {
  if (input.duration === undefined && input.durationMonths === undefined) return null;
  const duration = input.duration ?? stored.duration;
  if (duration !== 'once' && discountType !== 'PERCENT') {
    throw invalid(
      'Only a percentage coupon can come off more than one payment.',
      'Leave `duration` out for a fixed amount, which comes off the first payment, or create a PERCENT coupon.',
    );
  }
  if (duration !== 'repeating') {
    if (input.durationMonths !== undefined && input.durationMonths !== null) {
      throw invalid(
        `\`durationMonths\` does not go with \`duration\` "${duration}".`,
        'Send `durationMonths` only with `duration` "repeating".',
      );
    }
    return { duration, durationMonths: null };
  }
  const durationMonths = input.durationMonths ?? stored.durationMonths;
  if (!isMonths(durationMonths)) {
    throw invalid(
      `A repeating coupon needs \`durationMonths\`, from 1 to ${MAX_DURATION_MONTHS}.`,
      'Send `durationMonths` as a whole number of months, for example { "duration": "repeating", "durationMonths": 6 }.',
    );
  }
  return { duration, durationMonths };
}

/**
 * Refuse a coupon for more than one payment on a product where every payment
 * provider that is switched on would turn it away. A product with none
 * switched on yet may prepare its coupons.
 *
 * @example
 * await assertAProviderRepeats(applicationId, { duration: 'forever', durationMonths: null });
 */
export async function assertAProviderRepeats(applicationId: string, terms: CouponDurationTerms): Promise<void> {
  if (terms.duration === 'once') return;
  const enabled = await billingCredentialsService.listCheckoutEnabled(applicationId);
  if (enabled.length === 0) return;
  if (enabled.some(({ provider }) => getModule(provider)?.capabilities.discounts?.multiplePayments === true)) return;
  throw new RekeyError({
    statusCode: 409,
    code: 'COUPON_DURATION_UNSUPPORTED',
    message: 'No payment provider this product sells through can take a discount off more than the first payment.',
    fix: 'Connect Stripe (Panel → your product → Settings → Billing setup), or leave `duration` as "once".',
  });
}
