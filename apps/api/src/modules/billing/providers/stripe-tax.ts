/**
 * Stripe Tax on prices that already include it: the buyer pays the listed
 * price, and Stripe works out how much of it is tax.
 */

import type Stripe from 'stripe';
import { RekeyError } from '../../../lib/error.js';
import type { CheckoutSessionInput } from './types.js';

type SessionParams = Stripe.Checkout.SessionCreateParams;

/**
 * What a Checkout Session needs for Stripe Tax. The address is asked for
 * because where the buyer is decides the tax.
 *
 * @example
 * await stripe.checkout.sessions.create({ ...purchase, ...automaticTax(input) });
 */
export function automaticTax(input: Pick<CheckoutSessionInput, 'tax'>): Pick<SessionParams, 'automatic_tax' | 'billing_address_collection'> {
  return input.tax === 'inclusive' ? { automatic_tax: { enabled: true }, billing_address_collection: 'required' } : {};
}

/**
 * Make a registered price one that includes its tax. Stripe fixes the choice
 * the first time it is made, so a price somebody set to add tax on top cannot
 * be used: the buyer would pay more than the listed price.
 *
 * @example
 * await includeTaxInPrice(stripe, 'price_1');
 */
export async function includeTaxInPrice(stripe: Stripe, priceId: string): Promise<void> {
  const price = await stripe.prices.retrieve(priceId);
  if (price.tax_behavior === 'inclusive') return;
  if (price.tax_behavior === 'exclusive') {
    throw new RekeyError({
      statusCode: 409,
      code: 'BILLING_STRIPE_PRICE_TAX_EXCLUSIVE',
      message: 'This plan cannot be bought right now, because the seller has to finish setting up tax at Stripe.',
      fix: `Seller: the Stripe price ${priceId} is set to add tax on top, and Stripe does not let that be changed. Give the plan a new price, or turn Stripe Tax off under Billing → Settings.`,
    });
  }
  await stripe.prices.update(priceId, { tax_behavior: 'inclusive' });
}

function refusedForTax(error: unknown): string | null {
  const { type, param, message } = (error ?? {}) as { type?: unknown; param?: unknown; message?: unknown };
  if (type !== 'StripeInvalidRequestError' || typeof message !== 'string') return null;
  const aboutTax = (typeof param === 'string' && param.startsWith('automatic_tax')) || /\btax\b|head office|origin address/i.test(message);
  return aboutTax ? message.replace(/\s+/g, ' ').trim().slice(0, 300) : null;
}

/**
 * Run a call that opens a checkout with Stripe Tax on, and say so when tax is
 * what Stripe refused: an account with no origin address or registration is
 * the seller's to finish, and the reason names what is missing.
 *
 * @example
 * const session = await namingTaxRefusals(input, () => stripe.checkout.sessions.create(params));
 */
export async function namingTaxRefusals<T>(input: Pick<CheckoutSessionInput, 'tax'>, open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (error) {
    const reason = input.tax === undefined ? null : refusedForTax(error);
    if (reason === null) throw error;
    throw new RekeyError({
      statusCode: 502,
      code: 'BILLING_STRIPE_TAX_REFUSED',
      message: 'This checkout cannot be opened right now, because the seller has to finish setting up tax at Stripe.',
      fix: `Seller: Stripe refused to work out tax: "${reason}" Finish Stripe Tax in the Stripe Dashboard, or turn it off under Billing → Settings. Nothing was charged.`,
      cause: error,
    });
  }
}
