/**
 * The Stripe Coupon behind a discounted checkout. One is minted per checkout
 * and capped, `max_redemptions: 1` plus a short `redeem_by`, so an abandoned
 * checkout cannot leave a live, reusable discount in the seller's account.
 */

import type Stripe from 'stripe';
import { RekeyError } from '../../../lib/error.js';
import { toProviderAmount } from './stripe-money.js';
import type { CheckoutDiscount } from './types.js';

type SessionDiscounts = Stripe.Checkout.SessionCreateParams.Discount[] | undefined;

/**
 * A Checkout Session expires about 24 hours after it is created. The extra
 * hour is deliberate: at exactly 24 the coupon and its session expire at the
 * same moment, and the loser of that race is a buyer who came back at the
 * last minute.
 */
const CHECKOUT_COUPON_TTL_SECONDS = 25 * 60 * 60;

/**
 * A coupon for the first payment is `amount_off`, never `percent_off`: Rekey
 * has already worked the discount out and shown it to the buyer, and Stripe
 * would work it out again on its own base. One that comes off renewals is the
 * percentage: an amount fixed at this plan's price would be the wrong
 * discount, and could be the whole price, after the customer changes plan.
 */
function sizeAndDuration(
  discount: CheckoutDiscount,
): Pick<Stripe.CouponCreateParams, 'amount_off' | 'currency' | 'percent_off' | 'duration' | 'duration_in_months'> {
  const { renewals } = discount;
  if (renewals === undefined) {
    return {
      amount_off: toProviderAmount(discount.currency, discount.amount),
      currency: discount.currency.toLowerCase(),
      duration: 'once',
    };
  }
  return {
    percent_off: renewals.basisPoints / 100,
    ...(renewals.months === null
      ? { duration: 'forever' as const }
      : { duration: 'repeating' as const, duration_in_months: renewals.months }),
  };
}

async function mint(stripe: Stripe, discount: CheckoutDiscount): Promise<string> {
  try {
    const coupon = await stripe.coupons.create({
      ...sizeAndDuration(discount),
      name: discount.code,
      max_redemptions: 1,
      redeem_by: Math.floor(Date.now() / 1000) + CHECKOUT_COUPON_TTL_SECONDS,
      metadata: { rekeyCouponId: discount.couponId, rekeyCouponCode: discount.code },
    });
    return coupon.id;
  } catch {
    throw new RekeyError({
      statusCode: 502,
      code: 'COUPON_PROVIDER_REJECTED',
      message: `The payment provider would not create a discount for coupon "${discount.code}".`,
      fix: 'Retry the checkout without the coupon, or check the operator Stripe account for restrictions on the currency or amount.',
    });
  }
}

/** Best-effort: the checkout has already failed, and its own error is the one to report. */
async function discard(stripe: Stripe, couponId: string | undefined): Promise<void> {
  if (couponId === undefined) return;
  await stripe.coupons.del(couponId).catch(() => undefined);
}

/**
 * Mint the checkout's coupon, create the session with it, and delete the
 * coupon again when no usable session came back.
 *
 * @example
 * const session = await withStripeDiscount(stripe, input.discount, (discounts) => stripe.checkout.sessions.create({ ...params, discounts }));
 */
export async function withStripeDiscount(
  stripe: Stripe,
  discount: CheckoutDiscount | undefined,
  create: (discounts: SessionDiscounts) => Promise<Stripe.Checkout.Session>,
): Promise<Stripe.Checkout.Session> {
  const couponId = discount === undefined ? undefined : await mint(stripe, discount);
  let session: Stripe.Checkout.Session;
  try {
    session = await create(couponId === undefined ? undefined : [{ coupon: couponId }]);
  } catch (e) {
    await discard(stripe, couponId);
    throw e;
  }
  const usable = session.ui_mode === 'elements' ? session.client_secret : session.url;
  if (!usable) await discard(stripe, couponId);
  return session;
}
