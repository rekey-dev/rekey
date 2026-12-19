/**
 * Tebex amounts are decimal numbers in the store's currency ("a float
 * (decimal describing the price of the package in your account currency)"),
 * so they are major units. Rekey stores the smallest unit. Both directions go
 * through decimal text rather than float arithmetic, so 19.99 becomes 1999
 * and never 1998.9999.
 *
 * Tebex does not say how it writes a zero-decimal or a three-decimal currency.
 * A zero-decimal amount is taken as whole units (ISO 4217 exponent 0). A
 * three-decimal currency cannot be a Rekey price at all, so it is refused.
 */

import { currencySellability, minorUnitExponent } from '@rekey.dev/shared-types';
import { amountNotChargeable, unknownCurrencyScale } from './amount-not-chargeable.js';

const PROVIDER = 'Tebex';

function exponentOf(currency: string): number {
  const code = currency.trim().toUpperCase();
  const exponent = minorUnitExponent(code);
  if (exponent === null) throw unknownCurrencyScale(PROVIDER, code);
  const sellability = currencySellability(code);
  if (!sellability.sellable) {
    throw amountNotChargeable(
      PROVIDER,
      code,
      `${code} cannot be a Rekey price, so there is no amount to send.`,
      'Price the plan in the currency of the Tebex store, which must be one a Rekey price can be in, for example USD, EUR or GBP.',
    );
  }
  return exponent;
}

/**
 * The amount Tebex takes for `amountMinor` of `currency`.
 *
 * @example
 * toTebexAmount('USD', 1999); // 19.99
 * toTebexAmount('JPY', 1500); // 1500
 */
export function toTebexAmount(currency: string, amountMinor: number): number {
  const exponent = exponentOf(currency);
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw amountNotChargeable(
      PROVIDER,
      currency,
      `The amount ${String(amountMinor)} is not a whole number of the smallest unit.`,
      'Use a non-negative integer in the smallest unit of the currency.',
    );
  }
  if (exponent === 0) return amountMinor;
  const digits = String(amountMinor).padStart(exponent + 1, '0');
  return Number(`${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`);
}

/**
 * The smallest-unit amount for a decimal Tebex reported, or `NaN` when it is
 * not a whole number of that unit or the currency has no known scale. `NaN`
 * is what the webhook appliers' amount gate refuses to record, so a bad
 * figure is logged and never stored.
 *
 * @example
 * tebexAmountToMinor('GBP', 13.2); // 1320
 * tebexAmountToMinor('JPY', 1500); // 1500
 * tebexAmountToMinor('USD', 1.005); // NaN
 */
export function tebexAmountToMinor(currency: string | null | undefined, amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return Number.NaN;
  const exponent = minorUnitExponent((currency ?? '').trim().toUpperCase());
  if (exponent === null) return Number.NaN;
  const text = String(amount);
  if (!/^\d+(\.\d+)?$/.test(text)) return Number.NaN;
  const [whole = '0', fraction = ''] = text.split('.');
  if (fraction.length > exponent) return Number.NaN;
  return Number(whole + fraction.padEnd(exponent, '0'));
}
