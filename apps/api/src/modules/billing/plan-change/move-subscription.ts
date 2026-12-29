/**
 * Puts a running subscription on another plan: the row, its licences, the
 * billing log and the webhooks, in the caller's transaction. Used by the
 * customer's own change and by a price changed at the provider.
 */

import type { FastifyBaseLogger } from 'fastify';
import type { Plan, PlanPrice, Prisma, Subscription } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { creditsService } from '../../credits/credits.service.js';
import { entitlementsService } from '../entitlements.service.js';
import { logCreditsGranted, logSubscriptionPlanChanged, type Origin } from '../money-events.js';
import type { SubscriptionPlanSnapshot } from '../providers/types.js';
import { snapshotPlanMove } from '../subscription-snapshot.js';
import { enqueueSubscriptionEvent } from '../webhooks/billing-events.js';
import { planChangeRecord, withEarlierPrice, writePlanChangeRecord, type PlanChangeRecord } from './change-record.js';
import { foldInEndedSubscription } from './ended-subscription.js';
import { moveLicences } from './move-licences.js';

/**
 * How many credits a plan hands out for one period.
 *
 * @example
 * await creditsPerPeriod(pro, tx); // 500
 */
export async function creditsPerPeriod(plan: Plan, tx: Prisma.TransactionClient): Promise<number> {
  const entitlements = await entitlementsService.resolveForPlan(plan, tx);
  return entitlements.reduce((sum, e) => sum + (e.kind === 'CREDIT' ? (e.quantity ?? 0) : 0), 0);
}

/** The part of a period still to come, from 0 to 1. */
function remaining(period: SubscriptionPlanSnapshot, now: Date): number {
  if (period.currentPeriodStart === null || period.currentPeriodEnd === null) return 0;
  const length = period.currentPeriodEnd.getTime() - period.currentPeriodStart.getTime();
  if (length <= 0) return 0;
  return Math.min(1, Math.max(0, (period.currentPeriodEnd.getTime() - now.getTime()) / length));
}

/**
 * A new billing period comes with the new plan's credits in full. A dearer
 * plan inside the same period brings the difference for the time left, as the
 * payment does. A cheaper one brings its credits at the next renewal.
 */
function creditsDue(args: {
  record: PlanChangeRecord;
  attempt: number;
  from: { plan: Plan; amount: number; credits: number };
  to: { plan: Plan; amount: number; credits: number };
  period: SubscriptionPlanSnapshot;
}): Pick<PlanChangeRecord, 'creditLevel' | 'creditPeriodEnd' | 'due'> {
  const { record, from, to, period } = args;
  const periodEnd = period.currentPeriodEnd?.toISOString() ?? null;
  if (from.plan.interval !== to.plan.interval) {
    return { creditLevel: to.credits, creditPeriodEnd: periodEnd, due: periodEnd === null ? null : { periodEnd } };
  }
  const level = Math.max(from.credits, record.creditPeriodEnd === periodEnd ? record.creditLevel : 0);
  if (to.amount < from.amount || to.credits <= level) return { creditLevel: level, creditPeriodEnd: periodEnd, due: null };
  const credits = Math.floor((to.credits - level) * remaining(period, new Date()));
  return {
    creditLevel: to.credits,
    creditPeriodEnd: periodEnd,
    due: credits > 0 ? { ref: `change-${args.attempt}`, credits } : null,
  };
}

/**
 * `row` is read under its lock. Returns the delivery ids to kick after the
 * commit; then call `handOverPlanChange`.
 *
 * @example
 * const { deliveryIds } = await moveSubscriptionToPlan(tx, { row, from, to, price, period, replaces: null, cause: 'end_user', origin });
 */
export async function moveSubscriptionToPlan(
  tx: Prisma.TransactionClient,
  move: {
    row: Subscription;
    from: Plan;
    to: Plan;
    price: PlanPrice;
    /** What the provider says the subscription is on now. */
    period: SubscriptionPlanSnapshot;
    /** An ended subscription already on `to`, from `otherSubscriptionOn`. */
    replaces: Subscription | null;
    cause: 'end_user' | 'provider';
    origin: Origin;
  },
): Promise<{ subscription: Subscription; deliveryIds: string[] }> {
  const { row, from, to, price, period } = move;
  if (move.replaces !== null) await foldInEndedSubscription(tx, move.replaces, row);
  await snapshotPlanMove(tx, { subscriptionId: row.id, planId: to.id, price });
  if (period.currentPeriodEnd !== null) {
    await tx.subscription.update({ where: { id: row.id }, data: { currentPeriodEnd: period.currentPeriodEnd } });
  }

  const record = planChangeRecord(row.metadata);
  const attempt = record.attempt + 1;
  await writePlanChangeRecord(tx, row.id, {
    attempt,
    earlierPriceIds: withEarlierPrice(record.earlierPriceIds, row.planPriceId).filter((id) => id !== price.id),
    ...creditsDue({
      record,
      attempt,
      from: { plan: from, amount: row.unitAmount ?? 0, credits: await creditsPerPeriod(from, tx) },
      to: { plan: to, amount: price.amount, credits: await creditsPerPeriod(to, tx) },
      period,
    }),
  });

  const subscription = await tx.subscription.findUniqueOrThrow({ where: { id: row.id } });
  await moveLicences(tx, { subscription, from, to, newPeriod: from.interval !== to.interval });

  const before =
    row.currency === null || row.unitAmount === null
      ? null
      : { planPriceId: row.planPriceId, currency: row.currency, amount: row.unitAmount };
  await logSubscriptionPlanChanged(tx, row.id, { fromPlanSlug: from.slug, before, cause: move.cause }, move.origin);
  return {
    subscription,
    deliveryIds: [
      ...(await enqueueSubscriptionEvent(tx, 'subscription.plan_changed', row.id, { previousPlanSlug: from.slug })),
      ...(await enqueueSubscriptionEvent(tx, 'subscription.entitlements_updated', row.id)),
    ],
  };
}

/**
 * Issue the licences and credits the last plan change brought. Safe to repeat:
 * each is granted once, so the change's own invoice calls it again in case the
 * process stopped between the commit and here.
 *
 * @example
 * await handOverPlanChange(subscription.id, req.log);
 */
export async function handOverPlanChange(subscriptionId: string, log?: FastifyBaseLogger): Promise<void> {
  const subscription = await prisma.subscription.findUnique({ where: { id: subscriptionId } });
  if (subscription === null) return;
  const { due } = planChangeRecord(subscription.metadata);
  const common = { subscription, ...(log !== undefined && { log }) };
  if (due !== null && 'periodEnd' in due) {
    await entitlementsService.provision({ ...common, periodRef: due.periodEnd });
    return;
  }
  await entitlementsService.provision({ ...common, licencesOnly: true });
  if (due === null) return;
  await creditsService.grantFromPurchase({
    applicationId: subscription.applicationId,
    ...(subscription.beneficiaryOrgId !== null
      ? { organizationId: subscription.beneficiaryOrgId }
      : { endUserId: subscription.endUserId }),
    amount: due.credits,
    paymentRef: `ent:${subscription.id}:CREDIT:${due.ref}`,
    description: 'Plan change credits',
    metadata: { source: 'plan_change', planId: subscription.planId, subscriptionId: subscription.id },
    ...(subscription.planPriceId !== null && { planPriceId: subscription.planPriceId }),
    afterEntry: (tx, entry) =>
      logCreditsGranted(tx, entry, {
        source: 'plan',
        subscriptionId: subscription.id,
        planId: subscription.planId,
        ownerEndUserId: subscription.endUserId,
        provider: subscription.provider,
      }),
  });
}
