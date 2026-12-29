/**
 * What a refund ends of what its payment bought.
 *
 * A settled full refund of a one-time purchase (a credit pack, a perpetual or
 * seat licence) ends that purchase in the transaction that records the
 * refund: the subscription it provisioned is canceled, the licences it issued
 * are revoked, and the credits it granted are taken back, below zero if they
 * were spent. Everything else ends nothing and says why in the billing log: a
 * partial refund, a chargeback, a refund of a recurring subscription's
 * payment, and any payment Rekey cannot trace to what it bought.
 *
 * Only what this payment provisioned is touched. Credits are traced by the
 * payment id on their ledger entry. The subscription and its licences belong
 * to the payment only when nothing else pays for them: no other live payment
 * on the subscription, no grant or import behind it, and for a licence pooled
 * to an organization, no other member's subscription to the same plan.
 */

import type { Prisma, Subscription } from '@prisma/client';
import { isEntitlingStatus, type FullRefundEnds, type RefundOutcomeReason } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { recordMoneyPathBillingEvent, type BillingLogLogger } from '../billing-log/index.js';
import { creditsService } from '../credits/credits.service.js';
import { licensesService } from '../licenses/licenses.service.js';
import { entitlementsService, stillEntitling } from './entitlements.service.js';
import { logSubscriptionCanceled, type MoneyActor } from './money-events.js';
import { isOneTimePlan } from './plan-kind.js';
import { enqueueSubscriptionEvent } from './webhooks/billing-events.js';

type Db = Prisma.TransactionClient;

/** The payment a refund is against, as the refund path holds it locked. */
export interface RefundedPayment {
  id: string;
  applicationId: string;
  subscriptionId: string | null;
  planPriceId: string | null;
}

interface CreditTakeBack {
  endUserId: string | null;
  organizationId: string | null;
  amount: number;
}

type KeptReason = Exclude<RefundOutcomeReason, 'full_refund' | 'partial_refund' | 'dispute' | 'refund_failed'>;

type FullRefundVerdict =
  | {
      ends: true;
      plan: { slug: string; name: string };
      subscription: Subscription;
      endsSubscription: boolean;
      licenceIds: string[];
      credits: CreditTakeBack[];
    }
  | { ends: false; reason: KeptReason; plan: { slug: string; name: string } | null };

/** The reasons where Rekey cannot tell what a payment bought. */
const UNTRACED: ReadonlySet<RefundOutcomeReason> = new Set(['no_subscription', 'plan_changed', 'credits_not_traced']);

const LIVE_PAYMENT_STATUSES = ['SUCCEEDED', 'PARTIALLY_REFUNDED'] as const;

/**
 * What a settled full refund of `payment` would end, read through `db`.
 *
 * @example
 * const verdict = await judgeFullRefund(tx, payment);
 * if (verdict.ends) verdict.credits; // [{ endUserId: 'eu_1', organizationId: null, amount: 500 }]
 */
async function judgeFullRefund(db: Db, payment: RefundedPayment): Promise<FullRefundVerdict> {
  if (payment.subscriptionId === null) return { ends: false, reason: 'no_subscription', plan: null };
  const subscription = await db.subscription.findFirst({
    where: { id: payment.subscriptionId, applicationId: payment.applicationId },
    include: { plan: true },
  });
  if (subscription === null) return { ends: false, reason: 'no_subscription', plan: null };
  const plan = { slug: subscription.plan.slug, name: subscription.plan.name };
  if (payment.planPriceId !== null) {
    const price = await db.planPrice.findUnique({ where: { id: payment.planPriceId }, select: { planId: true } });
    if (price?.planId !== subscription.planId) return { ends: false, reason: 'plan_changed', plan };
  }
  if (!isOneTimePlan(subscription.plan)) return { ends: false, reason: 'recurring_plan', plan };

  const entitlements = await entitlementsService.resolveForSubscription(subscription, db);
  const grants = await db.creditLedger.findMany({
    where: { applicationId: payment.applicationId, paymentId: payment.id, reason: 'PURCHASE', delta: { gt: 0 } },
    select: { endUserId: true, organizationId: true, subjectKey: true, delta: true },
  });
  const takenBack = new Set(
    (
      await db.creditLedger.findMany({
        where: { applicationId: payment.applicationId, paymentId: payment.id, reason: 'REFUND', delta: { lt: 0 } },
        select: { subjectKey: true },
      })
    ).map((entry) => entry.subjectKey),
  );
  const boughtCredits = entitlements.some((e) => e.kind === 'CREDIT' && (e.quantity ?? 0) > 0);
  if (boughtCredits && grants.length === 0) return { ends: false, reason: 'credits_not_traced', plan };
  const credits = [...grants.filter((grant) => !takenBack.has(grant.subjectKey)).reduce((bySubject, grant) => {
    const held = bySubject.get(grant.subjectKey);
    bySubject.set(grant.subjectKey, {
      endUserId: grant.endUserId,
      organizationId: grant.organizationId,
      amount: (held?.amount ?? 0) + grant.delta,
    });
    return bySubject;
  }, new Map<string, CreditTakeBack>()).values()];

  const alsoPaidFor =
    (await db.payment.count({
      where: {
        subscriptionId: subscription.id,
        id: { not: payment.id },
        verification: 'VERIFIED',
        status: { in: [...LIVE_PAYMENT_STATUSES] },
      },
    })) > 0 ||
    (await db.billingEvent.count({
      where: {
        applicationId: payment.applicationId,
        subscriptionId: subscription.id,
        type: { in: ['subscription.granted', 'subscription.imported'] },
      },
    })) > 0;
  const endsSubscription = !alsoPaidFor && isEntitlingStatus(subscription.status);
  const licenceIds = alsoPaidFor ? [] : await licencesOnlyThisBought(db, subscription, entitlements);

  if (!endsSubscription && licenceIds.length === 0 && credits.length === 0) {
    return { ends: false, reason: alsoPaidFor ? 'other_payment' : 'already_ended', plan };
  }
  return { ends: true, plan, subscription, endsSubscription, licenceIds, credits };
}

/** The live licences the subscription's plan issued to its pool, unless another subscription still holds that pool. */
async function licencesOnlyThisBought(
  db: Db,
  subscription: Subscription,
  entitlements: ReadonlyArray<{ kind: string; key: string }>,
): Promise<string[]> {
  const keys = entitlements.filter((e) => e.kind === 'LICENSE').map((e) => e.key);
  if (keys.length === 0) return [];
  const pool = subscription.beneficiaryOrgId
    ? { organizationId: subscription.beneficiaryOrgId }
    : { endUserId: subscription.endUserId, organizationId: null };
  const sharedWith = await db.subscription.count({
    where: {
      applicationId: subscription.applicationId,
      planId: subscription.planId,
      id: { not: subscription.id },
      ...(subscription.beneficiaryOrgId
        ? { beneficiaryOrgId: subscription.beneficiaryOrgId }
        : { endUserId: subscription.endUserId, beneficiaryOrgId: null }),
      ...stillEntitling(new Date()),
    },
  });
  if (sharedWith > 0) return [];
  const licences = await db.license.findMany({
    where: {
      applicationId: subscription.applicationId,
      planId: subscription.planId,
      entitlementKey: { in: keys },
      revokedAt: null,
      ...pool,
    },
    select: { id: true },
  });
  return licences.map((licence) => licence.id);
}

/**
 * What a settled full refund of one payment would end, in the shape the
 * payment read returns.
 *
 * A payment already refunded in full answers `already_ended`.
 *
 * @example
 * await fullRefundEnds(payment); // { ends: true, reason: 'full_refund', planName: 'Pro pack', subscriptionEnds: true, licences: 1, credits: 500 }
 */
export async function fullRefundEnds(payment: RefundedPayment & { status: string }): Promise<FullRefundEnds> {
  if (payment.status === 'REFUNDED') {
    return { ends: false, reason: 'already_ended', planName: null, subscriptionEnds: false, licences: 0, credits: 0 };
  }
  const verdict = await judgeFullRefund(prisma, payment);
  if (!verdict.ends) {
    return { ends: false, reason: verdict.reason, planName: verdict.plan?.name ?? null, subscriptionEnds: false, licences: 0, credits: 0 };
  }
  return {
    ends: true,
    reason: 'full_refund',
    planName: verdict.plan.name,
    subscriptionEnds: verdict.endsSubscription,
    licences: verdict.licenceIds.length,
    credits: verdict.credits.reduce((sum, credit) => sum + credit.amount, 0),
  };
}

/** Whether a refund of this payment has already ended what it bought. */
async function endedByRefund(db: Db, paymentId: string): Promise<boolean> {
  const ended = await db.billingEvent.count({
    where: { paymentId, type: 'payment.refund_outcome', data: { path: ['outcome'], equals: 'ended' } },
  });
  return ended > 0;
}

/** One refund just written, as `settleRefundOutcome` needs it. */
export interface RefundWritten {
  refundId: string;
  /** Refunded and settled after this write, smallest unit. */
  settledAfter: number;
  /** Refunded after it, pending refunds included. */
  countedAfter: number;
  /** Whether this write added a refund that counts. */
  added: boolean;
  /** A chargeback or a reversal rather than a refund. */
  chargeback: boolean;
  /** The dispute behind the chargeback was lost or accepted, so it is final. */
  disputeLost?: boolean;
  /** The provider now reports as failed a refund it had reported settled. */
  failedAfterSettling: boolean;
  actor: MoneyActor;
  provider: string | null;
  providerEventId?: string | undefined;
}

/**
 * Decide and apply what one refund ends, under the payment lock the refund
 * was written under. Returns the webhook delivery ids to kick after commit.
 *
 * A pending refund ends nothing yet: the purchase ends when the refund that
 * completes the amount settles. A settled full refund acts once, when the
 * settled total first reaches the amount; a replay finds it there already.
 *
 * @example
 * const deliveryIds = await settleRefundOutcome(tx, payment, { refundId, settledAfter: 4999, … });
 */
export async function settleRefundOutcome(
  tx: Db,
  payment: RefundedPayment & { amount: number; endUserId: string | null; currency: string },
  written: RefundWritten,
  log?: BillingLogLogger,
): Promise<string[]> {
  // Settled can reach the amount only once: a refund past it is refused before it is written.
  const settlesInFull = written.settledAfter >= payment.amount;
  const record = (
    outcome: { reason: RefundOutcomeReason; planSlug: string | null; subscriptionId?: string },
    ended?: { subscriptionEnded: boolean; licencesRevoked: number; creditsTakenBack: number },
    outcomeWord: 'ended' | 'kept' | 'not_restored' = ended === undefined ? 'kept' : 'ended',
  ): Promise<unknown> =>
    recordMoneyPathBillingEvent(
      tx,
      {
        type: 'payment.refund_outcome',
        applicationId: payment.applicationId,
        dedupeKey: `payment.refund_outcome:${payment.id}:${written.refundId}${outcomeWord === 'not_restored' ? ':failed' : ''}`,
        actor: written.actor.id === undefined ? { type: written.actor.type } : { type: written.actor.type, id: written.actor.id },
        ...(written.provider !== null && { provider: written.provider }),
        ...(written.providerEventId !== undefined && { providerEventId: written.providerEventId }),
        ...(payment.endUserId !== null && { endUserId: payment.endUserId }),
        ...((outcome.subscriptionId ?? payment.subscriptionId) !== null && {
          subscriptionId: outcome.subscriptionId ?? (payment.subscriptionId as string),
        }),
        paymentId: payment.id,
        refundId: written.refundId,
        currency: payment.currency.toUpperCase(),
        amount: payment.amount,
        data: {
          outcome: outcomeWord,
          reason: outcome.reason,
          planSlug: outcome.planSlug,
          subscriptionEnded: ended?.subscriptionEnded ?? false,
          licencesRevoked: ended?.licencesRevoked ?? 0,
          creditsTakenBack: ended?.creditsTakenBack ?? 0,
        },
      },
      log,
    );

  if (written.failedAfterSettling && (await endedByRefund(tx, payment.id))) {
    await record({ reason: 'refund_failed', planSlug: null }, undefined, 'not_restored');
    return [];
  }
  if (written.chargeback && !(written.disputeLost && settlesInFull)) {
    if (written.added) await record({ reason: 'dispute', planSlug: null });
    return [];
  }
  if (!settlesInFull) {
    if (written.added && written.countedAfter < payment.amount) await record({ reason: 'partial_refund', planSlug: null });
    return [];
  }

  if (payment.subscriptionId !== null) {
    // Serialises full refunds of two payments of one subscription, so each sees the other's status.
    await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${payment.subscriptionId} FOR UPDATE`;
  }
  const verdict = await judgeFullRefund(tx, payment);
  if (!verdict.ends) {
    if (UNTRACED.has(verdict.reason)) {
      log?.warn(
        { paymentId: payment.id, reason: verdict.reason },
        'a full refund could not be matched to what its payment bought, so nothing was ended',
      );
    }
    await record({ reason: verdict.reason, planSlug: verdict.plan?.slug ?? null });
    return [];
  }

  const deliveryIds: string[] = [];
  const { subscription } = verdict;
  let subscriptionEnded = false;
  if (verdict.endsSubscription) {
    const now = new Date();
    const ended = await tx.subscription.updateMany({
      where: { id: subscription.id, status: subscription.status },
      data: { status: 'CANCELED', canceledAt: now, cancelAt: now },
    });
    if (ended.count > 0) {
      subscriptionEnded = true;
      await logSubscriptionCanceled(
        tx,
        subscription.id,
        { atPeriodEnd: false, cause: 'refund' },
        { actor: written.actor, provider: written.provider, providerEventId: written.providerEventId, log },
      );
      deliveryIds.push(...(await enqueueSubscriptionEvent(tx, 'subscription.canceled', subscription.id)));
    }
  }
  for (const licenceId of verdict.licenceIds) {
    await licensesService.revoke(payment.applicationId, licenceId, { db: tx, refundedPaymentId: payment.id });
  }
  let creditsTakenBack = 0;
  for (const credit of verdict.credits) {
    const taken = await creditsService.clawBack({
      tx,
      applicationId: payment.applicationId,
      endUserId: credit.endUserId,
      organizationId: credit.organizationId,
      amount: credit.amount,
      paymentId: payment.id,
      onDeliveries: (ids) => deliveryIds.push(...ids),
    });
    if (taken.applied) creditsTakenBack += credit.amount;
  }
  await record(
    { reason: 'full_refund', planSlug: verdict.plan.slug, subscriptionId: subscription.id },
    { subscriptionEnded, licencesRevoked: verdict.licenceIds.length, creditsTakenBack },
  );
  return deliveryIds;
}
