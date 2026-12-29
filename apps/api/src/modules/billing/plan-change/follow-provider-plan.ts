/**
 * Keeps the local plan in step with the price the provider bills. It reads the
 * subscription from the provider instead of trusting the event, so an event
 * redelivered after a later change moves nothing.
 */

import type { Prisma, Subscription } from '@prisma/client';
import { isEntitlingStatus } from '@rekey.dev/shared-types';
import { prisma } from '../../../lib/prisma.js';
import { kickDeliveries } from '../../webhooks/webhook.service.js';
import type { BillingProviderName } from '../credentials.service.js';
import type { SubscriptionPlanSnapshot } from '../providers/types.js';
import { lockedSubscription, type ApplyContext } from '../webhooks/apply-shared.js';
import { otherSubscriptionOn } from './ended-subscription.js';
import { handOverPlanChange, moveSubscriptionToPlan } from './move-subscription.js';

/** A customer's change holds the row while the provider answers. Longer than that. */
const WAIT_FOR_CHANGE = { maxWait: 10_000, timeout: 45_000 } as const;

function priceRegisteredAs(db: Prisma.TransactionClient, applicationId: string, provider: string, providerPriceId: string) {
  return db.planPrice.findFirst({
    where: { applicationId, metadata: { path: [provider, 'priceId'], equals: providerPriceId } },
    include: { plan: true },
  });
}

/**
 * Wait for a change in progress, then move the subscription if the provider
 * bills the price of another plan. Returns what the provider holds, or null
 * when it could not be read.
 *
 * @example
 * const live = await followProviderPlan(subscription, { providerEventId: ev.providerEventId }, ctx);
 */
export async function followProviderPlan(
  subscription: Pick<Subscription, 'id' | 'applicationId' | 'provider' | 'providerSubId'>,
  event: { providerEventId: string; providerPriceId?: string | undefined },
  ctx: ApplyContext,
): Promise<SubscriptionPlanSnapshot | null> {
  const { provider: providerName, providerSubId } = subscription;
  if (providerName === null || providerSubId === null) return null;
  await prisma.$transaction((tx) => lockedSubscription(tx, subscription.id), WAIT_FOR_CHANGE);

  let live: SubscriptionPlanSnapshot | null;
  try {
    const application = await prisma.application.findUniqueOrThrow({ where: { id: subscription.applicationId } });
    // Dynamic import breaks the webhooks ↔ providers/index cycle.
    const { getProviderForApplication } = await import('../providers/index.js');
    const provider = await getProviderForApplication(application, providerName as BillingProviderName);
    live = (await provider.readSubscriptionPlan?.({ providerSubId })) ?? null;
  } catch (err) {
    ctx.log.warn({ err, subscriptionId: subscription.id }, 'could not read which price the subscription is on at the provider');
    return null;
  }
  if (live === null) return null;
  if (event.providerPriceId !== undefined && event.providerPriceId !== live.providerPriceId) return live;

  const billed = live;
  const moved = await prisma.$transaction(async (tx) => {
    const row = await lockedSubscription(tx, subscription.id);
    const price = await priceRegisteredAs(tx, subscription.applicationId, providerName, billed.providerPriceId);
    if (row === null || price === null || price.planId === row.planId || !isEntitlingStatus(row.status)) return null;
    const from = await tx.plan.findUniqueOrThrow({ where: { id: row.planId } });
    const replaces = await otherSubscriptionOn(tx, row, price.planId);
    if (from.kind !== 'SUBSCRIPTION' || price.plan.kind !== 'SUBSCRIPTION' || replaces === 'held') {
      ctx.log.warn(
        { subscriptionId: row.id, planSlug: from.slug, providerPlanSlug: price.plan.slug },
        'the provider bills the price of a plan this subscription cannot move to; the plan here is unchanged',
      );
      return null;
    }
    return moveSubscriptionToPlan(tx, {
      row,
      from,
      to: price.plan,
      price,
      period: billed,
      replaces,
      cause: 'provider',
      origin: { actor: { type: 'provider', id: providerName }, provider: providerName, providerEventId: event.providerEventId, log: ctx.log },
    });
  }, WAIT_FOR_CHANGE);
  if (moved !== null) {
    kickDeliveries(moved.deliveryIds);
    await handOverPlanChange(moved.subscription.id, ctx.log);
  }
  return live;
}

/**
 * The same for a status event that names a price, only when that price belongs
 * to another plan than the subscription's.
 *
 * @example
 * await followPriceNamedBy(subscription, { providerEventId: ev.providerEventId, providerPriceId: 'price_2' }, ctx);
 */
export async function followPriceNamedBy(
  subscription: Pick<Subscription, 'id' | 'applicationId' | 'provider' | 'providerSubId'>,
  event: { providerEventId: string; providerPriceId: string },
  ctx: ApplyContext,
): Promise<void> {
  if (subscription.provider === null) return;
  const price = await priceRegisteredAs(prisma, subscription.applicationId, subscription.provider, event.providerPriceId);
  if (price === null) return;
  const row = await prisma.subscription.findUnique({ where: { id: subscription.id }, select: { planId: true } });
  if (row !== null && row.planId !== price.planId) await followProviderPlan(subscription, event, ctx);
}
