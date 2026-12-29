/** How a customer changes the card a subscription is paid with, by provider. */

/** Providers whose own page for it Rekey can open. */
const OPENS_A_PAGE = new Set(['stripe', 'paypal']);

const NAMES: Record<string, string> = { razorpay: 'Razorpay', dodo: 'Dodo Payments', tebex: 'Tebex' };

export type CardUpdate = { kind: 'page' } | { kind: 'told'; text: string } | null;

/**
 * Null when Rekey bills nothing here: a free or granted plan, or one the
 * seller bills in a system of their own.
 *
 * @example
 * cardUpdateFor({ provider: 'razorpay', providerSubId: 'sub_1' });
 * // { kind: 'told', text: 'Your payment method is kept by Razorpay. …' }
 */
export function cardUpdateFor(subscription: { provider: string | null; providerSubId: string | null }): CardUpdate {
  const { provider, providerSubId } = subscription;
  if (provider === null || providerSubId === null) return null;
  if (OPENS_A_PAGE.has(provider)) return { kind: 'page' };
  const name = NAMES[provider];
  if (name === undefined) return null;
  return {
    kind: 'told',
    text: `Your payment method is kept by ${name}. To change it, use the link in the emails ${name} sends you about this subscription.`,
  };
}
