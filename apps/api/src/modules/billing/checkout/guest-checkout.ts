/**
 * Opens a checkout for a buyer with no account.
 *
 * Nobody is identified until the money arrives. This writes one
 * `GuestCheckout` row, reads and writes no end user, subscription or payment,
 * and answers every caller alike. The verified completion webhook attaches the
 * purchase to the payer (webhooks/attach-guest-checkout.ts).
 */

import type { Application, GuestCheckout, Plan, Prisma } from '@prisma/client';
import { BillingConfigSchema } from '@rekey.dev/shared-types';
import { prisma } from '../../../lib/prisma.js';
import { RekeyError } from '../../../lib/error.js';
import { providerError } from '../../../lib/provider-errors.js';
import { assertCeilingAllowsOneMore } from '../../coupons/coupon-limits.js';
import { couponsService } from '../../coupons/coupons.service.js';
import { plansService } from '../../plans/plans.service.js';
import type { PlanWithDefaultPrice } from '../../plans/default-price.js';
import type { BuyerCountrySource } from '../buyer-country.js';
import { planInactive } from '../checkout-create.js';
import { couponToApply, decideCheckoutDiscount, type CouponToApply } from '../checkout-discount.js';
import type { CheckoutPrice } from '../checkout-price.js';
import { additionalPricesWhere, resolveCheckoutPrice, unavailableCurrencyRule } from '../checkout-price-resolution.js';
import { CHECKOUT_SESSION_LIFETIME_MS } from '../checkout-sessions.js';
import { assertCheckoutSubject } from '../checkout-subject.js';
import { resolveCheckoutTrial } from '../checkout-trial.js';
import { billingCredentialsService, type BillingProviderName, type EnabledProvider } from '../credentials.service.js';
import { isOneTimePlan } from '../plan-kind.js';
import { getProviderForApplication, pickProvider } from '../providers/index.js';
import { getModule } from '../providers/registry.js';
import type { PricedPlan } from '../providers/types.js';
import { reportingCurrency } from '../reporting-currency.js';
import { toPaymentMode } from './sessions.service.js';

/**
 * How long a guest holds a slot of a coupon that has only so many. Anybody can
 * open a guest checkout, so a day would let a stranger take a launch coupon
 * off sale for a day.
 */
const LIMITED_COUPON_LIFETIME_MS = 60 * 60 * 1000;

export interface GuestCheckoutRequest {
  application: Application;
  planSlug: string;
  successUrl: string;
  cancelUrl: string;
  couponCode?: string | undefined;
  provider?: BillingProviderName | undefined;
  country?: string | undefined;
  countrySource?: BuyerCountrySource | undefined;
  currency?: string | undefined;
  onUnavailableCurrency?: 'fallback' | 'refuse' | undefined;
  callerIsSecretKey: boolean;
}

export interface OpenedGuestCheckout {
  url: string;
  provider: BillingProviderName;
  currency: string;
  unitAmount: number;
  discountAmount: number;
  price: CheckoutPrice | null;
  expiresAt: Date;
}

function planUnsupported(plan: Plan, why: string, fix: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'BILLING_GUEST_CHECKOUT_PLAN_UNSUPPORTED',
    message: `Plan "${plan.slug}" cannot be bought without an account: ${why}.`,
    fix,
  });
}

function assertPlanSellsToGuests(plan: PlanWithDefaultPrice): void {
  const signIn = 'Sign the buyer in and use POST /api/v1/billing/checkout.';
  if (plan.kind !== 'LICENSE' || !isOneTimePlan(plan)) {
    throw planUnsupported(plan, 'only a one-time licence plan can', `${signIn} Guest checkout sells LICENSE plans that are paid once.`);
  }
  if (plan.requiresPlanId !== null) {
    throw planUnsupported(plan, 'it needs another plan first, and nobody is signed in to check', signIn);
  }
  if (plan.defaultPrice === null) {
    throw planUnsupported(plan, 'it has no price, so there is no payment to say who bought it', `Give the plan a price. ${signIn}`);
  }
}

function sellsToGuests(provider: string): boolean {
  return getModule(provider)?.capabilities.guestCheckout === true;
}

function providerUnsupported(application: Application, named: string | undefined): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'BILLING_GUEST_CHECKOUT_UNSUPPORTED',
    message:
      named !== undefined
        ? `"${named}" cannot sell to a buyer without an account.`
        : 'No payment provider set up here can sell to a buyer without an account.',
    fix:
      `${named !== undefined ? 'Omit `provider`, or sign' : 'Sign'} the buyer in and use POST /api/v1/billing/checkout. Guest checkout works with Stripe, ` +
      `which the operator can connect in Panel → your product → Settings → Billing setup → Providers (/applications/${application.id}/billing/providers).`,
  });
}

/**
 * The providers a guest can be sent to. An Application with nothing connected
 * gets the ordinary "not configured" refusal from `pickProvider` instead.
 */
async function guestProviders(input: GuestCheckoutRequest): Promise<EnabledProvider[]> {
  const configured = await billingCredentialsService.listCheckoutEnabled(input.application.id, input.country);
  if (input.provider !== undefined && !sellsToGuests(input.provider)) throw providerUnsupported(input.application, input.provider);
  const able = configured.filter((p) => sellsToGuests(p.provider));
  if (configured.length > 0 && able.length === 0) throw providerUnsupported(input.application, undefined);
  return able;
}

async function guestCoupon(input: GuestCheckoutRequest, priced: PricedPlan, price: CheckoutPrice | null) {
  if (input.couponCode === undefined) return null;
  const quoted = await couponsService.quote({
    applicationId: input.application.id,
    code: input.couponCode,
    planSlug: priced.slug,
    amount: priced.amount,
    currency: priced.currency,
    fallbackFrom: price?.fallback?.requested.currency,
  });
  if (quoted.coupon.maxRedemptionsPerUser !== null) {
    throw new RekeyError({
      statusCode: 400,
      code: 'COUPON_NOT_FOR_GUESTS',
      message: `Coupon "${input.couponCode}" can only be used so many times by each buyer, so it needs an account.`,
      fix: 'Sign the buyer in and use POST /api/v1/billing/checkout, or check out without `couponCode`.',
    });
  }
  return { limited: quoted.coupon.maxRedemptions !== null, applied: couponToApply(quoted) };
}

/**
 * Write the row before the provider is asked for anything, so a limited
 * coupon's slot is held while the discount is minted. The coupon row is
 * locked, as every other reservation locks it.
 */
async function openRow(
  data: Omit<Prisma.GuestCheckoutUncheckedCreateInput, 'couponId'>,
  coupon: CouponToApply | null,
): Promise<GuestCheckout> {
  return prisma.$transaction(async (tx) => {
    if (coupon !== null) {
      await tx.$queryRaw`SELECT id FROM coupons WHERE id = ${coupon.couponId} FOR UPDATE`;
      await assertCeilingAllowsOneMore(tx, await tx.coupon.findUniqueOrThrow({ where: { id: coupon.couponId } }), coupon.code);
    }
    return tx.guestCheckout.create({ data: { ...data, couponId: coupon?.couponId ?? null } });
  });
}

/**
 * Open a guest checkout and return where to send the buyer.
 *
 * @example
 * const { url } = await createGuestCheckout({ application, planSlug: 'pro', successUrl, cancelUrl, callerIsSecretKey: false });
 */
export async function createGuestCheckout(input: GuestCheckoutRequest): Promise<OpenedGuestCheckout> {
  const { application } = input;
  const config = BillingConfigSchema.parse(application.billingConfig);
  if (!config.guestCheckout) {
    throw new RekeyError({
      statusCode: 403,
      code: 'BILLING_GUEST_CHECKOUT_DISABLED',
      message: 'This product does not sell without an account.',
      fix: 'Sign the buyer in and use POST /api/v1/billing/checkout. The operator can turn guest checkout on in Panel → your product → Settings → Billing setup → Defaults.',
    });
  }
  assertCheckoutSubject(config.billingSubject, undefined);

  const plan = await plansService.getBySlug(application.id, input.planSlug);
  if (!plan.active) throw planInactive(application.id, plan);
  assertPlanSellsToGuests(plan);

  const providers = await guestProviders(input);
  const { priced, price, provider: named } = await resolveCheckoutPrice({
    applicationId: application.id,
    plan,
    localPrices: config.localPrices,
    unpricedCurrency: reportingCurrency(application),
    callerIsSecretKey: input.callerIsSecretKey,
    requestedCurrency: input.currency,
    onUnavailableCurrency: unavailableCurrencyRule(input.onUnavailableCurrency, config),
    country: input.country,
    countrySource: input.countrySource,
    bound: null,
    namedProvider: input.provider,
    loaded: { prices: await prisma.planPrice.findMany({ where: additionalPricesWhere([plan]) }), providers },
  });
  if (priced.amount <= 0) {
    throw planUnsupported(plan, 'it costs nothing, so there is no payment to say who bought it', 'Sign the buyer in and give them the plan.');
  }

  const coupon = await guestCoupon(input, priced, price);
  const providerName = await pickProvider({
    application,
    currency: priced.currency,
    country: input.country,
    preferred: named,
    configured: providers,
  });
  const discount =
    coupon === null ? null : decideCheckoutDiscount({ plan: priced, provider: providerName, isOneTime: true, coupon: coupon.applied });
  resolveCheckoutTrial({ plan: priced, provider: providerName, isOneTime: true });

  const provider = await getProviderForApplication(application, providerName);
  if (provider.createGuestCheckout === undefined) throw providerUnsupported(application, providerName);
  const credentials = await prisma.billingCredentials.findUnique({
    where: { applicationId_provider: { applicationId: application.id, provider: providerName } },
    select: { mode: true },
  });

  const discountAmount = discount?.amount ?? 0;
  const shortLived = coupon?.limited === true;
  const expiresAt = new Date(Date.now() + (shortLived ? LIMITED_COUPON_LIFETIME_MS : CHECKOUT_SESSION_LIFETIME_MS));
  const row = await openRow(
    {
      applicationId: application.id,
      planId: plan.id,
      planPriceId: priced.planPriceId,
      provider: providerName,
      paymentMode: toPaymentMode(credentials?.mode === 'live' ? 'live' : 'test'),
      currency: priced.currency.toUpperCase(),
      unitAmount: priced.amount,
      discountAmount,
      chargeAmount: priced.amount - discountAmount,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
      buyerCountry: input.country?.toUpperCase() ?? null,
      buyerCountrySource: input.country === undefined ? null : (input.countrySource ?? null),
      expiresAt,
    },
    coupon?.applied ?? null,
  );

  let session: { url: string; sessionId: string };
  try {
    session = await provider.createGuestCheckout({
      application: { id: application.id, slug: application.slug },
      plan: priced,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
      ...(discount !== null && { discount }),
      ...(shortLived && { expiresAt }),
      ...(providerName === 'stripe' && config.stripeTax === 'inclusive' && { tax: 'inclusive' as const }),
    });
  } catch (error) {
    await prisma.guestCheckout.deleteMany({ where: { id: row.id } });
    throw providerError({ provider: providerName, operation: 'checkout', audience: 'end-user', error });
  }
  await prisma.guestCheckout.update({ where: { id: row.id }, data: { providerSessionId: session.sessionId } });

  return { url: session.url, provider: providerName, currency: row.currency, unitAmount: row.unitAmount, discountAmount, price, expiresAt };
}
