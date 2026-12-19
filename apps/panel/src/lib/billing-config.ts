/**
 * The words for an Application's billing settings. The settings themselves
 * are read straight off `billingConfig`, which the API always answers
 * complete.
 */

/** What a checkout does when the server names a currency no provider can charge. */
export type UnavailableCurrencyRule = 'fallback' | 'refuse';

/** Each choice with its consequence, as the settings page and the preview form say it. */
export const UNAVAILABLE_CURRENCY: Record<UnavailableCurrencyRule, { label: string; consequence: string }> = {
  fallback: {
    label: 'Charge the default price',
    consequence:
      'The buyer is charged the plan’s default price instead. The checkout page tells them before they pay, and the billing log records it.',
  },
  refuse: {
    label: 'Refuse the checkout',
    consequence:
      'The checkout answers BILLING_NO_PROVIDER_FOR_CURRENCY and nobody is charged. Your server decides what the buyer sees next.',
  },
};

/** Providers whose keys say which mode they are for (`sk_test_…`, `rzp_live_…`), so the form picks it from the pasted key. */
const MODE_IN_KEY = new Set(['stripe', 'razorpay']);

/**
 * The hint under a provider's Mode field. Only some providers' keys reveal
 * their mode, and Tebex has no separate test account at all.
 *
 * @example
 * providerModeHint('tebex', false); // 'A label for Rekey only. …'
 */
export function providerModeHint(provider: string, inboundOnly: boolean): string {
  if (inboundOnly) return 'Live means the events describe real sales. Test means they come from a test copy of your billing system. Revenue views use it.';
  if (provider === 'tebex')
    return 'A label for Rekey only. Tebex has no separate test account: Test Mode is a switch on your real store, and Tebex cannot confirm which you picked.';
  if (provider === 'paypal')
    return 'Live takes real money. Test uses your PayPal sandbox app, a practice account where no real money moves. PayPal keys do not say which they are, so pick it yourself.';
  if (MODE_IN_KEY.has(provider))
    return "Live takes real money. Test takes none. Stay in test until you're ready. Picked for you from the key you paste, which says _test_ or _live_.";
  return 'Live takes real money. Test takes none. Pick the one that matches the keys you paste.';
}
