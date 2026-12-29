/**
 * The coupon form's rules: what a typed discount is sent as, which
 * currencies a coupon covers, and which of the plans' currencies it leaves
 * out.
 *
 * A percentage is typed as a percentage (15, 12.5) and sent as basis points
 * (1500, 1250). A fixed coupon carries one amount per currency, each typed
 * the way that currency is written and sent in its smallest unit. Nothing is
 * converted between currencies: a currency with no amount is one the coupon
 * is refused in.
 */

import { formatMoney } from './format';
import { readTypedPrice } from './money-input';
import { notSoldReason } from './price-currencies';

export type DiscountType = 'PERCENT' | 'AMOUNT';

const PLAIN_PERCENT = /^(\d{1,3})(?:\.(\d{1,2}))?$/;

/**
 * A typed percentage as basis points, or null when it is not between 0.01
 * and 100 with at most two decimals. The digits are shifted as text, so 12.5
 * is exactly 1250.
 *
 * @example
 * percentToBasisPoints('15');    // 1500
 * percentToBasisPoints('12.5');  // 1250
 * percentToBasisPoints('0.15');  // 15
 * percentToBasisPoints('1500');  // null: that is basis points, not a percentage
 */
export function percentToBasisPoints(raw: string): number | null {
  const match = PLAIN_PERCENT.exec(raw.trim());
  if (!match) return null;
  const basisPoints = Number((match[1] ?? '') + (match[2] ?? '').padEnd(2, '0'));
  return basisPoints >= 1 && basisPoints <= 10000 ? basisPoints : null;
}

/**
 * Basis points as the percentage an operator would type.
 *
 * @example
 * basisPointsToPercentText(1500); // '15'
 * basisPointsToPercentText(1250); // '12.5'
 */
export function basisPointsToPercentText(basisPoints: number): string {
  const digits = String(basisPoints).padStart(3, '0');
  const fraction = digits.slice(-2).replace(/0+$/, '');
  return fraction === '' ? digits.slice(0, -2) : `${digits.slice(0, -2)}.${fraction}`;
}

/** The parts of a coupon these rules read. Mirrors `CouponRow` in `api.ts`. */
export interface CouponTermsLike {
  discountType: DiscountType;
  basisPoints: number | null;
  amounts: ReadonlyArray<{ currency: string; amountOff: number }>;
  currencies: readonly string[];
  /** Every currency a checkout may use the coupon in. Null means any. */
  coveredCurrencies: readonly string[] | null;
  planSlugs: readonly string[];
}

/**
 * What a coupon takes off, as the coupons table writes it.
 *
 * @example
 * discountText({ discountType: 'PERCENT', basisPoints: 1250, ... }); // '12.5%'
 * discountText({ discountType: 'AMOUNT', amounts: [{ currency: 'USD', amountOff: 500 }], ... }); // '$5.00'
 */
export function discountText(coupon: Pick<CouponTermsLike, 'discountType' | 'basisPoints' | 'amounts'>): string {
  if (coupon.discountType === 'PERCENT') return `${basisPointsToPercentText(coupon.basisPoints ?? 0)}%`;
  if (coupon.amounts.length === 0) return 'no amount';
  return coupon.amounts.map((amount) => formatMoney(amount.amountOff, amount.currency)).join(', ');
}

export interface PlanCurrencies {
  slug: string;
  active: boolean;
  /** Every currency the plan has a price in. Empty for a plan with no flat price. */
  currencies: readonly string[];
}

/**
 * The currencies the plans in a coupon's scope sell in: every active plan
 * when the coupon names none, the named plans otherwise. `first` leads (the
 * Application's reporting currency) when it is among them.
 *
 * @example
 * currenciesInScope(plans, ['pro'], 'USD'); // ['USD', 'INR']
 */
export function currenciesInScope(plans: readonly PlanCurrencies[], planSlugs: readonly string[], first?: string): string[] {
  const named = new Set(planSlugs.map((slug) => slug.toLowerCase()));
  const scoped = named.size === 0 ? plans.filter((plan) => plan.active) : plans.filter((plan) => named.has(plan.slug));
  const codes = [...new Set(scoped.flatMap((plan) => plan.currencies.map((code) => code.toUpperCase())))];
  const lead = first?.toUpperCase();
  return codes.sort((a, b) => Number(b === lead) - Number(a === lead) || a.localeCompare(b));
}

/**
 * The currencies in scope that a coupon does not cover: a buyer charged in
 * one of them is refused where they enter the code.
 *
 * @example
 * uncoveredCurrencies(['USD'], ['USD', 'INR']); // ['INR']
 * uncoveredCurrencies(null, ['USD', 'INR']);    // []: a null cover is any currency
 */
export function uncoveredCurrencies(covered: readonly string[] | null, inScope: readonly string[]): string[] {
  if (covered === null) return [];
  const set = new Set(covered.map((code) => code.toUpperCase()));
  return inScope.filter((code) => !set.has(code.toUpperCase()));
}

export interface Coverage {
  /** 'Any currency', or the covered codes. */
  label: string;
  /** Plan currencies the coupon is refused in. */
  refusedIn: string[];
}

/**
 * The Coverage cell of the coupons table.
 *
 * @example
 * coverageOf(coupon, plans, 'USD'); // { label: 'USD', refusedIn: ['INR'] }
 */
export function coverageOf(
  coupon: Pick<CouponTermsLike, 'coveredCurrencies' | 'planSlugs'>,
  plans: readonly PlanCurrencies[],
  first?: string,
): Coverage {
  const covered = coupon.coveredCurrencies;
  return {
    label: covered === null ? 'Any currency' : covered.length === 0 ? 'No currency' : covered.join(', '),
    refusedIn: uncoveredCurrencies(covered, currenciesInScope(plans, coupon.planSlugs, first)),
  };
}

export type CouponTermsBody =
  | { basisPoints: number; currencies: string[] }
  | { amounts: Array<{ currency: string; amountOff: number }> };

export type CouponTermsRead = { ok: true; terms: CouponTermsBody } | { ok: false; code: string };

function formStrings(formData: FormData, name: string): string[] {
  return formData.getAll(name).filter((value): value is string => typeof value === 'string');
}

/**
 * The discount fields of a submitted coupon form, as the API takes them.
 *
 * PERCENT reads `percent` and every ticked `currencies` box. AMOUNT reads one
 * `amount.<CUR>` field per currency offered and any `extraCurrency` /
 * `extraAmount` pair the operator added; an empty amount means the coupon
 * does not cover that currency.
 *
 * @example
 * readCouponTerms('AMOUNT', form({ 'amount.USD': '5', 'amount.JPY': '500' }));
 * // { ok: true, terms: { amounts: [{ currency: 'JPY', amountOff: 500 }, { currency: 'USD', amountOff: 500 }] } }
 */
export function readCouponTerms(discountType: DiscountType, formData: FormData): CouponTermsRead {
  if (discountType === 'PERCENT') {
    const basisPoints = percentToBasisPoints(String(formData.get('percent') ?? ''));
    if (basisPoints === null) return { ok: false, code: 'percent' };
    const currencies = [...new Set(formStrings(formData, 'currencies').map((code) => code.trim().toUpperCase()).filter(Boolean))];
    if (currencies.some((code) => notSoldReason(code) !== null)) return { ok: false, code: 'currency' };
    return { ok: true, terms: { basisPoints, currencies: currencies.sort() } };
  }

  const typed = new Map<string, string>();
  for (const [name, value] of formData.entries()) {
    if (typeof value !== 'string' || !name.startsWith('amount.')) continue;
    if (value.trim() !== '') typed.set(name.slice('amount.'.length).toUpperCase(), value);
  }
  const extraCurrencies = formStrings(formData, 'extraCurrency');
  const extraAmounts = formStrings(formData, 'extraAmount');
  for (const [index, rawCurrency] of extraCurrencies.entries()) {
    const currency = rawCurrency.trim().toUpperCase();
    const amount = (extraAmounts[index] ?? '').trim();
    if (currency === '' && amount === '') continue;
    if (currency === '' || amount === '') return { ok: false, code: 'amount' };
    if (typed.has(currency)) return { ok: false, code: 'duplicate' };
    typed.set(currency, amount);
  }
  if (typed.size === 0) return { ok: false, code: 'COUPON_AMOUNTS_REQUIRED' };

  const amounts: Array<{ currency: string; amountOff: number }> = [];
  for (const [currency, raw] of typed) {
    if (notSoldReason(currency) !== null) return { ok: false, code: 'currency' };
    const amount = readTypedPrice(raw, currency);
    if (!amount.ok) return { ok: false, code: 'amount' };
    amounts.push({ currency, amountOff: amount.minor });
  }
  return { ok: true, terms: { amounts: amounts.sort((a, b) => a.currency.localeCompare(b.currency)) } };
}

export type CouponDuration = 'once' | 'repeating' | 'forever';

/** What the duration choice of the coupon form offers, in the words of the form. */
export const COUPON_DURATION_CHOICES: ReadonlyArray<{ value: CouponDuration; label: string }> = [
  { value: 'once', label: 'The first payment' },
  { value: 'repeating', label: 'Every payment for a number of months' },
  { value: 'forever', label: 'Every payment' },
];

export type CouponDurationRead =
  | { ok: true; duration: { duration?: CouponDuration; durationMonths?: number } }
  | { ok: false; code: 'durationMonths' };

/**
 * How many payments a submitted coupon form takes the discount off. Empty
 * when the form did not offer the choice.
 *
 * @example
 * readCouponDuration(form({ duration: 'repeating', durationMonths: '6' }));
 * // { ok: true, duration: { duration: 'repeating', durationMonths: 6 } }
 */
export function readCouponDuration(formData: FormData): CouponDurationRead {
  const chosen = COUPON_DURATION_CHOICES.find((choice) => choice.value === formData.get('duration'))?.value;
  if (chosen === undefined) return { ok: true, duration: {} };
  if (chosen !== 'repeating') return { ok: true, duration: { duration: chosen } };
  const raw = String(formData.get('durationMonths') ?? '').trim();
  const durationMonths = /^\d{1,2}$/.test(raw) ? Number(raw) : 0;
  if (durationMonths < 1 || durationMonths > 36) return { ok: false, code: 'durationMonths' };
  return { ok: true, duration: { duration: chosen, durationMonths } };
}

/**
 * How long a coupon lasts, for the coupons table. Null for the first payment
 * only, which is what a coupon does unless it says otherwise.
 *
 * @example
 * durationText({ duration: 'repeating', durationMonths: 6 }); // 'for 6 months'
 */
export function durationText(coupon: { duration: CouponDuration; durationMonths: number | null }): string | null {
  if (coupon.duration === 'forever') return 'every payment';
  if (coupon.duration === 'once') return null;
  return coupon.durationMonths === 1 ? 'for 1 month' : `for ${coupon.durationMonths ?? 0} months`;
}

/** The plans a submitted coupon form is limited to: every ticked `planSlugs` box. */
export function readCouponPlans(formData: FormData): string[] {
  return [...new Set(formStrings(formData, 'planSlugs').map((slug) => slug.trim().toLowerCase()).filter(Boolean))];
}

/** A coupon's end date and caps, as the API's PATCH takes them: null removes one. */
export interface CouponLimitsBody {
  endsAt: string | null;
  maxRedemptions: number | null;
  maxRedemptionsPerUser: number | null;
}

export type CouponLimitsRead = { ok: true; limits: CouponLimitsBody } | { ok: false; code: 'endsAt' | 'limit' };

const INT4_MAX = 2_147_483_647;

function readCap(raw: string): number | null | undefined {
  if (raw === '') return null;
  if (!/^\d+$/.test(raw)) return undefined;
  const cap = Number(raw);
  return cap >= 1 && cap <= INT4_MAX ? cap : undefined;
}

/**
 * The end date and redemption caps of a submitted coupon form. An empty
 * field is null: no end, no cap. `endsAt` arrives as the instant the browser
 * worked out from what the operator typed in their own time zone.
 *
 * @example
 * readCouponLimits(form({ endsAt: '2026-12-31T23:59:00.000Z', maxRedemptions: '500', maxRedemptionsPerUser: '' }));
 * // { ok: true, limits: { endsAt: '2026-12-31T23:59:00.000Z', maxRedemptions: 500, maxRedemptionsPerUser: null } }
 */
export function readCouponLimits(formData: FormData): CouponLimitsRead {
  const field = (name: string): string => String(formData.get(name) ?? '').trim();
  const rawEnd = field('endsAt');
  const end = rawEnd === '' ? null : new Date(rawEnd);
  if (end !== null && Number.isNaN(end.getTime())) return { ok: false, code: 'endsAt' };
  const maxRedemptions = readCap(field('maxRedemptions'));
  const maxRedemptionsPerUser = readCap(field('maxRedemptionsPerUser'));
  if (maxRedemptions === undefined || maxRedemptionsPerUser === undefined) return { ok: false, code: 'limit' };
  return { ok: true, limits: { endsAt: end === null ? null : end.toISOString(), maxRedemptions, maxRedemptionsPerUser } };
}

/** The end-date shortcuts the coupon form offers, besides a date of the owner's choosing. */
export const COUPON_END_CHOICES = [
  { value: 'never', label: 'Never' },
  { value: 'week', label: 'In 1 week' },
  { value: 'month', label: 'In 1 month' },
  { value: 'quarter', label: 'In 3 months' },
  { value: 'custom', label: 'On a date' },
] as const;

export type CouponEndChoice = (typeof COUPON_END_CHOICES)[number]['value'];

/**
 * The instant a shortcut ends a coupon, counted from `now` in the browser's
 * own calendar, so "in 1 month" from 31 January is the last day of February.
 * Null for "never" and for a date the owner picks.
 *
 * @example
 * couponEndFor('week', new Date('2026-03-01T10:00:00Z')); // '2026-03-08T10:00:00.000Z'
 * couponEndFor('never', new Date());                       // null
 */
export function couponEndFor(choice: CouponEndChoice, now: Date): string | null {
  if (choice === 'never' || choice === 'custom') return null;
  const at = new Date(now.getTime());
  if (choice === 'week') {
    at.setDate(at.getDate() + 7);
    return at.toISOString();
  }
  const day = at.getDate();
  at.setDate(1);
  at.setMonth(at.getMonth() + (choice === 'month' ? 1 : 3));
  const lastDay = new Date(at.getFullYear(), at.getMonth() + 1, 0).getDate();
  at.setDate(Math.min(day, lastDay));
  return at.toISOString();
}

/**
 * The key of the new-coupon form. It changes when a coupon is added, which
 * empties the form, and stays the same through a refused save, so what was
 * typed survives. Keying on the success flag wiped the form when a refusal
 * followed an earlier create, because the refusal's URL drops that flag.
 *
 * @example
 * couponCreateFormKey(2, ['c_1', 'c_2']); // '[2,["c_1","c_2"]]'
 */
export function couponCreateFormKey(total: number, couponIds: readonly string[]): string {
  return JSON.stringify([total, couponIds]);
}

/** How a coupon applies over a subscription's life, unless it says it lasts longer. */
export const COUPON_FIRST_PAYMENT_NOTE = 'This coupon comes off the first payment only. Renewals are charged the full price.';

/** The same line for a product with no Rekey checkout that takes coupons, where a saved coupon takes nothing off. */
export const COUPON_NO_CHECKOUT_NOTE = 'Rekey takes nothing off for this coupon: set the same discount up where the buyer pays.';

/**
 * Whether a buyer can meet these coupons at a checkout Rekey runs. False when
 * every enabled provider is inbound only (the owner's own billing system), so
 * no screen should say a buyer "enters it at checkout".
 *
 * @example
 * rekeyRunsCheckout([{ capabilities: { checkout: false }, status: { enabled: true } }]); // false
 */
export function rekeyRunsCheckout(
  providers: readonly { capabilities: { checkout: boolean }; status: { enabled: boolean } | null }[],
): boolean {
  const enabled = providers.filter((p) => p.status?.enabled === true);
  return enabled.length === 0 || enabled.some((p) => p.capabilities.checkout);
}

/**
 * Whether a checkout Rekey runs for this product can take a Rekey coupon. False
 * when every enabled checkout provider declares no discounts (Tebex): the
 * checkout then refuses every code.
 *
 * @example
 * checkoutTakesCoupons([{ capabilities: { checkout: true }, status: { enabled: true } }]); // false
 */
export function checkoutTakesCoupons(
  providers: readonly { capabilities: { checkout: boolean; discounts?: { oneTime: boolean; recurring: boolean } }; status: { enabled: boolean } | null }[],
): boolean {
  const checkout = providers.filter((p) => p.status?.enabled === true && p.capabilities.checkout);
  return checkout.length === 0 || checkout.some((p) => p.capabilities.discounts?.oneTime === true || p.capabilities.discounts?.recurring === true);
}

/**
 * Whether a provider switched on for the product can take a coupon off more
 * than the first payment, or none is switched on yet.
 *
 * @example
 * couponsCanRepeat([{ capabilities: { checkout: true, discounts: { multiplePayments: true } }, status: { enabled: true } }]); // true
 */
export function couponsCanRepeat(
  providers: readonly { capabilities: { checkout: boolean; discounts?: { multiplePayments?: boolean } }; status: { enabled: boolean } | null }[],
): boolean {
  const checkout = providers.filter((p) => p.status?.enabled === true && p.capabilities.checkout);
  return checkout.length === 0 || checkout.some((p) => p.capabilities.discounts?.multiplePayments === true);
}

/** What the coupons page says a coupon is for, by whether Rekey runs a checkout for the product and that checkout takes coupons. */
export function couponsPageDescription(hasCheckout: boolean, takesCoupons = true): string {
  if (hasCheckout && !takesCoupons) {
    return 'The payment providers this product sells through do not take Rekey coupons, so a buyer who enters one of these codes is refused at checkout. To let buyers use them, connect a provider that takes coupons, such as Stripe, under Billing setup.';
  }
  return hasCheckout
    ? 'Discount codes a buyer enters at checkout. A coupon comes off the first payment, or with Stripe off later ones too if you say so. A percentage works in any currency unless you limit it. A fixed amount is set per currency and is refused in a currency it has no amount for. Totals are kept per currency and never added together.'
    : 'This product sells only through your own billing system, so Rekey runs no checkout for it and a buyer has nowhere to enter these codes. A coupon saved here takes nothing off on its own: set the discount up in your billing system too. To let buyers type a code at a checkout Rekey runs, connect a payment provider under Billing setup.';
}

/** A refusal about a cap, which lives under More options. */
export const COUPON_CAP_ERRORS: ReadonlySet<string> = new Set(['limit']);

/** Whether a coupon has a use cap, so its edit form opens More options. */
export function hasCouponCaps(initial: { maxRedemptions: number | null; maxRedemptionsPerUser: number | null }): boolean {
  return initial.maxRedemptions !== null || initial.maxRedemptionsPerUser !== null;
}
