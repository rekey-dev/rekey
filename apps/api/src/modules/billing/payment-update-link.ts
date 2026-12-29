/**
 * Where a payer goes to replace the card a subscription charges.
 *
 * A renewal fails, the failed-payment email goes out, and until this existed
 * its button led to a portal with nothing to press. The link is the
 * provider's own page (Stripe's customer portal, PayPal's automatic payments), so no card detail passes
 * through Rekey.
 */

import type { Application, EndUser, Subscription } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';
import { registeredOrigins } from '../../lib/app-url.js';
import { hostedPortalUrl, portalOriginsForApp } from '../../lib/portal-origins.js';
import { withProviderErrors } from '../../lib/provider-errors.js';
import { getProviderForApplication } from './providers/index.js';
import { type BillingProviderName } from './credentials.service.js';
import { billingService } from './billing.service.js';

/** Statuses whose next charge a new card changes. */
const UPDATABLE: ReadonlySet<Subscription['status']> = new Set(['ACTIVE', 'TRIALING', 'PAST_DUE']);

/**
 * The page the provider sends the payer back to. Unlike checkout's return
 * URLs this is refused, not warned about, when its origin is not registered:
 * the route is new, so nobody relies on the lenient behaviour.
 */
function returnUrlFor(application: Application, asked: string | undefined): string {
  if (asked === undefined) {
    const portal = hostedPortalUrl(application);
    if (portal) return portal;
    throw new RekeyError({
      statusCode: 400,
      code: 'PAYMENT_UPDATE_RETURN_URL_REQUIRED',
      message: 'This Application has no hosted portal to come back to, so `returnUrl` is required.',
      fix: 'Send `returnUrl`: the page in your app the payer returns to after updating their card.',
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(asked);
  } catch {
    parsed = new URL('invalid:');
  }
  const allowed = new Set([...registeredOrigins(application), ...portalOriginsForApp(application)]);
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !allowed.has(parsed.origin)) {
    throw new RekeyError({
      statusCode: 400,
      code: 'PAYMENT_UPDATE_RETURN_URL_INVALID',
      message: '`returnUrl` must be an http(s) URL on an origin this Application has registered.',
      fix: "Use a page on the Product URL or one of the redirect URLs (Panel → your product → Settings → Sign-in methods), or leave `returnUrl` out to return to the hosted portal.",
    });
  }
  return parsed.toString();
}

/**
 * @example
 * const { url } = await paymentUpdateLink(application, endUser, {});
 * // 'https://billing.stripe.com/p/session/…'
 */
export async function paymentUpdateLink(
  application: Application,
  endUser: EndUser,
  opts: { subscriptionId?: string; organizationId?: string; returnUrl?: string },
): Promise<{ url: string; subscriptionId: string }> {
  const sub = opts.subscriptionId
    ? await billingService.findOwnSubscription(application, endUser, opts.subscriptionId, opts.organizationId)
    : await billingService.getCurrentSubscription(
        application,
        endUser,
        opts.organizationId ? { organizationId: opts.organizationId } : undefined,
      );
  if (!sub || !UPDATABLE.has(sub.status)) {
    throw new RekeyError({
      statusCode: 404,
      code: 'SUBSCRIPTION_NOT_FOUND',
      message: opts.subscriptionId
        ? `No live subscription "${opts.subscriptionId}" belongs to this billing subject.`
        : 'You have no live subscription whose payment method could be updated.',
      fix: 'List the live subscriptions with GET /api/v1/billing/subscriptions and send one of their ids.',
    });
  }
  const returnUrl = returnUrlFor(application, opts.returnUrl);
  const provider =
    sub.provider && sub.providerSubId
      ? await getProviderForApplication(application, sub.provider as BillingProviderName)
      : null;
  if (!provider?.createPaymentUpdateLink || !sub.providerSubId) {
    throw new RekeyError({
      statusCode: 409,
      code: 'PAYMENT_UPDATE_NOT_AVAILABLE',
      message: sub.provider
        ? `Subscriptions paid through ${sub.provider} cannot have their payment method changed from here.`
        : 'This subscription is not billed through a payment provider, so it has no payment method to change.',
      fix: sub.provider
        ? `Use the link in the emails ${sub.provider} sends about this subscription, or cancel this subscription and subscribe again with the new payment method.`
        : 'Nothing to update.',
    });
  }
  const link = await withProviderErrors(
    { provider: sub.provider as string, operation: 'the payment method update page', audience: 'end-user' },
    () => provider.createPaymentUpdateLink!({ providerSubId: sub.providerSubId!, returnUrl }),
  );
  return { url: link.url, subscriptionId: sub.id };
}
