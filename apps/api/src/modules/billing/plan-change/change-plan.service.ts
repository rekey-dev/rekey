/**
 * A customer moving their running subscription to another plan.
 *
 * The provider is asked while the subscription's row is locked, and the new
 * plan is written in the same transaction. The invoice for the change can
 * reach the webhook before that commits, and it waits for the lock before it is
 * judged (`followProviderPlan`). If the process stops after the provider has
 * changed the price, that same webhook finds it and moves the plan here.
 */

import type { FastifyBaseLogger } from 'fastify';
import type { Application, EndUser, Plan, Subscription } from '@prisma/client';
import { BillingConfigSchema, isEntitlingStatus, type PlanChangePreviewDto } from '@rekey.dev/shared-types';
import { prisma } from '../../../lib/prisma.js';
import { RekeyError } from '../../../lib/error.js';
import { withProviderErrors } from '../../../lib/provider-errors.js';
import type { PlanWithDefaultPrice } from '../../plans/default-price.js';
import { plansService } from '../../plans/plans.service.js';
import { kickDeliveries } from '../../webhooks/webhook.service.js';
import { hasEverRepeated } from '../../coupons/coupon-duration.js';
import { billingService } from '../billing.service.js';
import { planInactive } from '../checkout-create.js';
import { assertHoldsRequiredPlan } from '../checkout-required-plan.js';
import { assertCheckoutSubject } from '../checkout-subject.js';
import type { BillingProviderName } from '../credentials.service.js';
import { ensurePlanPriceRegistered } from '../plan-price-registration.js';
import { pricedPlan, providerRegistration } from '../priced-plan.js';
import { getProviderForApplication } from '../providers/index.js';
import type { BillingProvider, PricedPlan } from '../providers/types.js';
import { planPriceIn } from '../unpriced-subscription.js';
import { lockedSubscription } from '../webhooks/apply-shared.js';
import { planChangeRecord, writePlanChangeRecord } from './change-record.js';
import { otherSubscriptionOn } from './ended-subscription.js';
import { creditsPerPeriod, handOverPlanChange, moveSubscriptionToPlan } from './move-subscription.js';
import { planChangeRefused } from './refusals.js';

/** Two provider calls of at most ten seconds each run inside the transaction. */
const HOLD_FOR_PROVIDER = { maxWait: 10_000, timeout: 40_000 } as const;

export interface PlanChangeRequest {
  planSlug: string;
  subscriptionId?: string | undefined;
  organizationId?: string | undefined;
}

type PlanChanger = BillingProvider & Required<Pick<BillingProvider, 'changeSubscriptionPlan' | 'previewSubscriptionPlanChange'>>;

interface AllowedChange {
  subscription: Subscription & { providerSubId: string };
  providerName: BillingProviderName;
  provider: PlanChanger;
  from: PlanWithDefaultPrice;
  to: PlanWithDefaultPrice;
  target: PricedPlan & { planPriceId: string };
  creditUnusedTime: boolean;
  endDiscount: boolean;
}

async function ownSubscription(application: Application, endUser: EndUser, request: PlanChangeRequest): Promise<Subscription> {
  const found = request.subscriptionId
    ? await billingService.findOwnSubscription(application, endUser, request.subscriptionId, request.organizationId)
    : await billingService.getCurrentSubscription(
        application,
        endUser,
        request.organizationId ? { organizationId: request.organizationId } : undefined,
      );
  if (found && isEntitlingStatus(found.status)) return found;
  throw new RekeyError({
    statusCode: 404,
    code: 'SUBSCRIPTION_NOT_FOUND',
    message: request.subscriptionId
      ? `No live subscription "${request.subscriptionId}" belongs to this billing subject.`
      : 'You have no live subscription to change.',
    fix: 'Buy the plan with POST /api/v1/billing/checkout. GET /api/v1/billing/subscriptions lists the live subscriptions.',
  });
}

function assertRunning(subscription: Subscription): void {
  if (subscription.cancelAt !== null) throw planChangeRefused.cancelling(subscription.cancelAt);
  if (subscription.status === 'TRIALING') throw planChangeRefused.trialing();
  if (subscription.status === 'PAST_DUE') throw planChangeRefused.pastDue();
}

function hasAgreedTerms(subscription: Subscription): boolean {
  const overrides = subscription.entitlementOverrides;
  return typeof overrides === 'object' && overrides !== null && Object.keys(overrides).length > 0;
}

/** Whether another subscription than the one being left meets the target's `requiresPlan`. */
async function assertRequirementStays(application: Application, subscription: Subscription, target: Plan): Promise<void> {
  await assertHoldsRequiredPlan({
    applicationId: application.id,
    plan: target,
    endUserId: subscription.endUserId,
    beneficiaryOrgId: subscription.beneficiaryOrgId ?? undefined,
    leavingSubscriptionId: subscription.id,
  });
}

async function registeredTarget(
  application: Application,
  providerName: BillingProviderName,
  provider: BillingProvider,
  to: PlanWithDefaultPrice,
  currency: string,
): Promise<PricedPlan & { planPriceId: string }> {
  const { price } = await planPriceIn(to, currency);
  if (price === null) throw planChangeRefused.currency(to, currency);
  const row = await prisma.planPrice.findUniqueOrThrow({ where: { id: price.planPriceId } });
  const target = await withProviderErrors({ provider: providerName, operation: 'registering the price', audience: 'end-user' }, () =>
    ensurePlanPriceRegistered({ provider, providerName, plan: pricedPlan(to, row, currency) }),
  );
  const { priceId, mode } = providerRegistration(target, providerName);
  const credentials = await prisma.billingCredentials.findUnique({
    where: { applicationId_provider: { applicationId: application.id, provider: providerName } },
    select: { mode: true },
  });
  if (priceId === undefined || (mode !== undefined && credentials !== null && mode !== credentials.mode)) {
    throw planChangeRefused.notReady(to);
  }
  return { ...target, planPriceId: row.id };
}

async function allowedChange(application: Application, endUser: EndUser, request: PlanChangeRequest): Promise<AllowedChange> {
  const subscription = await ownSubscription(application, endUser, request);
  const { provider: providerColumn, providerSubId } = subscription;
  if (providerColumn === null || providerSubId === null) throw planChangeRefused.provider(null);
  const providerName = providerColumn as BillingProviderName;
  const provider = await getProviderForApplication(application, providerName);
  if (!canChangePlan(provider)) throw planChangeRefused.provider(providerName);
  assertRunning(subscription);
  if (hasAgreedTerms(subscription)) throw planChangeRefused.customTerms();

  const to = await plansService.getBySlug(application.id, request.planSlug);
  if (to.id === subscription.planId) throw planChangeRefused.samePlan(to);
  if (!to.active) throw planInactive(application.id, to);
  const from = await prisma.plan.findUniqueOrThrow({ where: { id: subscription.planId }, include: { defaultPrice: true } });
  for (const plan of [from, to]) if (plan.kind !== 'SUBSCRIPTION') throw planChangeRefused.notRecurring(plan);
  assertCheckoutSubject(BillingConfigSchema.parse(application.billingConfig).billingSubject, subscription.beneficiaryOrgId ?? undefined);
  await assertRequirementStays(application, subscription, to);
  if ((await otherSubscriptionOn(prisma, subscription, to.id)) === 'held') throw planChangeRefused.targetHeld(to);

  const currency = (subscription.currency ?? from.defaultPrice?.currency)?.toUpperCase();
  if (currency === undefined) throw planChangeRefused.notRecurring(from);
  const creditUnusedTime = await unusedTimeIsWorthMoney(subscription, from, to, currency);
  const target = await registeredTarget(application, providerName, provider, to, currency);
  const endDiscount = await discountStaysBehind(subscription, from, to);
  return { subscription: { ...subscription, providerSubId }, providerName, provider, from, to, target, creditUnusedTime, endDiscount };
}

/**
 * A coupon that comes off renewals and is limited to plans that include this
 * one and not the next was never for the next. One for the first payment has
 * nothing left to end, and ending it would take the seller's own discounts.
 */
async function discountStaysBehind(subscription: Subscription, from: Plan, to: Plan): Promise<boolean> {
  const redemptions = await prisma.couponRedemption.findMany({
    where: { subscriptionId: subscription.id, status: 'CONFIRMED' },
    select: { coupon: { select: { planSlugs: true, metadata: true } } },
  });
  return redemptions.some(
    ({ coupon }) => hasEverRepeated(coupon) && coupon.planSlugs.includes(from.slug) && !coupon.planSlugs.includes(to.slug),
  );
}

function canChangePlan(provider: BillingProvider): provider is PlanChanger {
  return provider.changeSubscriptionPlan !== undefined && provider.previewSubscriptionPlanChange !== undefined;
}

/**
 * Credits are handed out for the whole period up front. Refunding the rest of
 * a period whose credits the customer keeps would make them free, so its time
 * is refunded only against a dearer plan of the same length.
 */
async function unusedTimeIsWorthMoney(
  subscription: Subscription,
  from: PlanWithDefaultPrice,
  to: PlanWithDefaultPrice,
  currency: string,
): Promise<boolean> {
  if ((await creditsPerPeriod(from, prisma)) === 0) return true;
  if (from.interval !== to.interval) {
    if (from.interval === 'YEAR') throw planChangeRefused.creditsUsed(from);
    return false;
  }
  const { price } = await planPriceIn(to, currency);
  return price !== null && price.unitAmount >= (subscription.unitAmount ?? 0);
}

/**
 * What a change would charge, as the payment provider works it out.
 *
 * @example
 * const preview = await previewPlanChange(application, endUser, { planSlug: 'team' });
 * preview.amountDueNow; // 1000
 */
export async function previewPlanChange(
  application: Application,
  endUser: EndUser,
  request: PlanChangeRequest,
): Promise<PlanChangePreviewDto> {
  const change = await allowedChange(application, endUser, request);
  const { currency, amountDueNow, credit, renewalAmount, renewsAt } = await withProviderErrors(
    { provider: change.providerName, operation: 'previewing the plan change', audience: 'end-user' },
    () =>
      change.provider.previewSubscriptionPlanChange({
        providerSubId: change.subscription.providerSubId,
        target: change.target,
        creditUnusedTime: change.creditUnusedTime,
        endDiscount: change.endDiscount,
      }),
  );
  return {
    subscriptionId: change.subscription.id,
    currentPlan: { slug: change.from.slug, name: change.from.name },
    newPlan: { slug: change.to.slug, name: change.to.name, interval: change.to.interval },
    currency,
    amountDueNow,
    credit,
    renewalAmount,
    renewsAt: renewsAt?.toISOString() ?? null,
    unusedTimeCredited: change.creditUnusedTime,
  };
}

/** The provider answered and refused, so the same idempotency key would only repeat its answer. */
function providerRefused(err: unknown): boolean {
  if (!(err instanceof RekeyError)) return false;
  if (err.code === 'SUBSCRIPTION_CHANGE_PAYMENT_FAILED') return true;
  const status = (err.cause as { statusCode?: unknown } | undefined)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 409 && status !== 429;
}

async function countAttempt(subscriptionId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const row = await lockedSubscription(tx, subscriptionId);
    if (row === null) return;
    const record = planChangeRecord(row.metadata);
    await writePlanChangeRecord(tx, row.id, { ...record, attempt: record.attempt + 1 });
  });
}

/**
 * @example
 * const subscription = await changePlan(application, endUser, { planSlug: 'team' }, req.log);
 */
export async function changePlan(
  application: Application,
  endUser: EndUser,
  request: PlanChangeRequest,
  log: FastifyBaseLogger,
): Promise<Subscription> {
  const change = await allowedChange(application, endUser, request);
  const { providerSubId } = change.subscription;

  const moving = prisma.$transaction(async (tx) => {
    const row = await lockedSubscription(tx, change.subscription.id);
    if (row === null) throw planChangeRefused.changedMeanwhile(change.subscription);
    // The same request twice: the first one has already moved it.
    if (row.planId === change.to.id) return { subscription: row, deliveryIds: [], sessionsLeftOpen: [] };
    if (row.planId !== change.from.id || row.planPriceId !== change.subscription.planPriceId || row.status !== 'ACTIVE' || row.cancelAt !== null) {
      throw planChangeRefused.changedMeanwhile(row);
    }
    const replaces = await otherSubscriptionOn(tx, row, change.to.id);
    if (replaces === 'held') throw planChangeRefused.targetHeld(change.to);
    const sessionsLeftOpen = replaces === null ? [] : await openSessionsOf(replaces);

    const { priceId } = providerRegistration(change.target, change.providerName);
    const period = await withProviderErrors(
      { provider: change.providerName, operation: 'changing the plan', audience: 'end-user' },
      () =>
        change.provider.changeSubscriptionPlan({
          providerSubId,
          target: change.target,
          creditUnusedTime: change.creditUnusedTime,
          endDiscount: change.endDiscount,
          idempotencyKey: `rekey-plan-change:${row.id}:${priceId}:${row.planPriceId ?? 'unpriced'}:${planChangeRecord(row.metadata).attempt}`,
        }),
    );
    const price = await tx.planPrice.findUniqueOrThrow({ where: { id: change.target.planPriceId } });
    const moved = await moveSubscriptionToPlan(tx, {
      row,
      from: change.from,
      to: change.to,
      price,
      period,
      replaces,
      cause: 'end_user',
      origin: { actor: { type: 'end_user', id: endUser.id }, provider: change.providerName },
    });
    return { ...moved, sessionsLeftOpen };
  }, HOLD_FOR_PROVIDER);

  const moved = await moving.catch(async (err: unknown) => {
    if (providerRefused(err)) await countAttempt(change.subscription.id);
    throw err;
  });
  if (moved.deliveryIds.length > 0) {
    kickDeliveries(moved.deliveryIds);
    // The plan has changed and may be paid for, so nothing after this fails the request.
    await handOverPlanChange(moved.subscription.id, log).catch((err: unknown) =>
      log.error({ err, subscriptionId: moved.subscription.id }, 'the plan changed, but its licences or credits could not be handed over yet'),
    );
    for (const sessionId of moved.sessionsLeftOpen) {
      await change.provider.expireCheckoutSession?.(sessionId).catch((err: unknown) =>
        log.warn({ err, sessionId }, 'could not close a checkout for the plan just moved to'),
      );
    }
  }
  return moved.subscription;
}

/** Provider checkouts still payable for the plan just moved to, which would sell it a second time. */
async function openSessionsOf(ended: Subscription): Promise<string[]> {
  const open = await prisma.checkoutSession.findMany({
    where: { subscriptionId: ended.id, provider: 'stripe', status: { in: ['OPEN', 'CONFIRMING'] } },
    select: { providerSessionId: true },
  });
  return open.map((session) => session.providerSessionId);
}
