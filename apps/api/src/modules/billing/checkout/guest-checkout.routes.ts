/** The route a "Buy" button calls when nobody is signed in. */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { errs, ok, ref } from '../../../lib/openapi.js';
import { getRedis } from '../../../lib/redis.js';
import { requirePublishableOrSecretKey, requireScope } from '../../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../../middleware/billing-enabled.js';
import { toPriceFallbackDto, toResolvedPriceDto } from '../../plans/plan-dto.js';
import { COUNTRY_INPUT, resolveBuyerCountry } from '../buyer-country.js';
import { checkReturnUrls } from '../checkout-return-url.js';
import type { BillingProviderName } from '../credentials.service.js';
import { providerNameSchema } from '../providers/registry.js';
import { admitGuestCheckout, releaseCheckout } from './creation-limit.js';
import { createGuestCheckout } from './guest-checkout.js';
import { reportUnregisteredReturnUrls } from './return-url-report.js';

const GuestCheckoutBody = z.object({
  planSlug: z.string().min(1).max(40),
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  couponCode: z.string().min(1).max(40).optional(),
  provider: providerNameSchema.optional(),
  country: z.string().regex(COUNTRY_INPUT).optional(),
  currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  onUnavailableCurrency: z.enum(['fallback', 'refuse']).optional(),
});

export async function guestCheckoutRoutes(app: FastifyInstance, gateErrors: Record<number, string>): Promise<void> {
  app.post(
    '/checkout/guest',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write')],
      schema: {
        tags: ['Public · Billing'],
        summary: 'Start a checkout for a buyer who is not signed in',
        description:
          'Sells a one-time licence plan to someone with no account. Returns the payment provider\'s own checkout ' +
          'page, which asks the buyer for their email address. When the payment is confirmed, the account with that ' +
          'address is found or created, the licence is issued to it, and the key is emailed there.\n\n' +
          'Off unless the Application sets `billingConfig.guestCheckout`. Works with Stripe. There is no field for ' +
          'an email address, and nothing in the answer depends on whether anybody has an account.\n\n' +
          '`successUrl` and `cancelUrl` follow the same rules as on `POST /billing/checkout`.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        body: {
          type: 'object',
          required: ['planSlug', 'successUrl', 'cancelUrl'],
          properties: {
            planSlug: { type: 'string', minLength: 1, maxLength: 40, description: 'The slug of a licence plan that is paid once.' },
            successUrl: { type: 'string', format: 'uri', description: 'Where the buyer is sent after paying. An http(s) URL.' },
            cancelUrl: { type: 'string', format: 'uri', description: 'Where the buyer is sent when they leave without paying. An http(s) URL.' },
            couponCode: {
              type: 'string',
              minLength: 1,
              maxLength: 40,
              description: 'Optional coupon to apply. One that limits uses per buyer is refused with COUPON_NOT_FOR_GUESTS.',
            },
            provider: {
              type: 'string',
              description: 'Optional. The payment provider to use. Only `stripe` sells without an account; any other is refused with BILLING_GUEST_CHECKOUT_UNSUPPORTED.',
            },
            country: {
              type: 'string',
              pattern: COUNTRY_INPUT.source,
              description: "The buyer's country, ISO 3166-1 alpha-2. A hint from a publishable key, taken as fact from a secret key.",
            },
            currency: {
              type: 'string',
              pattern: '^[A-Za-z]{3}$',
              description: "Secret key only. Charge the plan's price in this ISO 4217 currency.",
            },
            onUnavailableCurrency: {
              type: 'string',
              enum: ['fallback', 'refuse'],
              description: 'What to do when no provider can charge `currency`. Left out, the Application decides.',
            },
          },
        },
        response: {
          200: ok(ref('GuestCheckoutResult'), 'Where to send the buyer.'),
          ...errs({
            400:
              'BILLING_GUEST_CHECKOUT_PLAN_UNSUPPORTED: the plan is not a one-time licence with a price, or it requires ' +
              'another plan; or BILLING_GUEST_CHECKOUT_UNSUPPORTED: no provider set up here, or not the one named, can ' +
              'sell to a buyer without an account; or COUPON_NOT_FOR_GUESTS: the coupon limits uses per buyer; or ' +
              'COUPON_INACTIVE / COUPON_NOT_YET_STARTED / COUPON_EXPIRED / COUPON_NOT_APPLICABLE / ' +
              'COUPON_CURRENCY_NOT_COVERED / COUPON_REDEMPTION_LIMIT_REACHED / COUPON_NO_DISCOUNT / ' +
              'COUPON_FULL_DISCOUNT_UNSUPPORTED: the coupon does not work here; or PLAN_INACTIVE; or ' +
              'BILLING_ORGANIZATION_REQUIRED: the Application bills organizations; or BILLING_CURRENCY_NOT_ALLOWED: ' +
              '`currency` was sent with a publishable key; or BILLING_PLAN_CURRENCY_UNAVAILABLE; or ' +
              'BILLING_NO_PROVIDER_FOR_CURRENCY; or BILLING_CREDENTIALS_NOT_CONFIGURED; or ' +
              'CHECKOUT_RETURN_URL_INVALID; or VALIDATION_ERROR.',
            ...gateErrors,
            403: `BILLING_GUEST_CHECKOUT_DISABLED: the Application has not turned guest checkout on; or ${gateErrors[403]}`,
            404: 'PLAN_NOT_FOUND: no plan with that slug; or COUPON_NOT_FOUND: no coupon matching the code.',
            429:
              'RATE_LIMITED: too many requests; honour Retry-After. Or CHECKOUT_RATE_LIMITED: too many checkouts were ' +
              'started from this network address or for this Application; `fix` says when to retry.',
          }),
        },
      },
    },
    async (req) => {
      const body = GuestCheckoutBody.parse(req.body);
      const application = req.application!;
      const warnings = checkReturnUrls(application, { successUrl: body.successUrl, cancelUrl: body.cancelUrl });
      const buyer = resolveBuyerCountry(req, body.country);
      const slot = await admitGuestCheckout(
        getRedis(),
        { applicationId: application.id, clientIp: req.clientIpVouched ? req.ip : null },
        req.log,
      );
      let opened: Awaited<ReturnType<typeof createGuestCheckout>>;
      try {
        opened = await createGuestCheckout({
          application,
          planSlug: body.planSlug,
          successUrl: body.successUrl,
          cancelUrl: body.cancelUrl,
          couponCode: body.couponCode,
          provider: body.provider as BillingProviderName | undefined,
          country: buyer?.country,
          countrySource: buyer?.source,
          currency: body.currency,
          onUnavailableCurrency: body.onUnavailableCurrency,
          callerIsSecretKey: req.authKind === 'secret',
        });
      } catch (e) {
        // A refused coupon keeps its slot: with no account behind the request,
        // giving it back would make guessing codes free.
        if (body.couponCode === undefined) await releaseCheckout(getRedis(), slot);
        throw e;
      }
      if (warnings.length > 0) reportUnregisteredReturnUrls(req, warnings);
      return {
        success: true,
        data: {
          url: opened.url,
          provider: opened.provider,
          currency: opened.currency,
          unitAmount: opened.unitAmount,
          discountAmount: opened.discountAmount,
          price: toResolvedPriceDto(opened.price),
          priceFallback: toPriceFallbackDto(opened.price),
          expiresAt: opened.expiresAt.toISOString(),
          warnings,
        },
      };
    },
  );
}
