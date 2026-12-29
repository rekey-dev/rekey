/**
 * A customer has one subscription row per plan. When they once held the plan
 * they are moving to, or opened a checkout for it and left, that row is in the
 * way and is folded into the one that moves.
 */

import type { Prisma, Subscription } from '@prisma/client';
import { stillEntitling } from '../entitlements.service.js';
import { metadataObject } from '../webhooks/apply-shared.js';

function hasEnded(row: Subscription, now: Date): boolean {
  if (row.status === 'CANCELED' || row.status === 'EXPIRED') return true;
  if (row.status === 'PENDING') return row.providerSubId === null;
  if (row.cancelAt !== null && row.cancelAt <= now) return true;
  return row.providerSubId === null && row.currentPeriodEnd !== null && row.currentPeriodEnd <= now;
}

/**
 * The row on the target plan: `held` when it is live, paused, or another
 * billing subject's, else the ended row to fold in, or null when there is none.
 *
 * @example
 * const other = await otherSubscriptionOn(tx, sub, team.id);
 * if (other === 'held') throw targetHeld(team);
 */
export async function otherSubscriptionOn(
  tx: Prisma.TransactionClient,
  subscription: Subscription,
  planId: string,
): Promise<Subscription | 'held' | null> {
  if (subscription.beneficiaryOrgId !== null) {
    const teammates = await tx.subscription.findFirst({
      where: {
        applicationId: subscription.applicationId,
        planId,
        beneficiaryOrgId: subscription.beneficiaryOrgId,
        endUserId: { not: subscription.endUserId },
        ...stillEntitling(new Date()),
      },
      select: { id: true },
    });
    if (teammates !== null) return 'held';
  }
  const row = await tx.subscription.findUnique({
    where: {
      applicationId_endUserId_planId: { applicationId: subscription.applicationId, endUserId: subscription.endUserId, planId },
    },
  });
  if (row === null) return null;
  return hasEnded(row, new Date()) && row.beneficiaryOrgId === subscription.beneficiaryOrgId ? row : 'held';
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Move an ended subscription's payments and checkouts onto `into` and delete
 * it. Its checkout sessions stay findable, so one that is still paid later is
 * reported as a second subscription instead of matching nothing.
 *
 * @example
 * await foldInEndedSubscription(tx, ended, sub);
 */
export async function foldInEndedSubscription(tx: Prisma.TransactionClient, ended: Subscription, into: Subscription): Promise<void> {
  const from = { where: { subscriptionId: ended.id }, data: { subscriptionId: into.id } };
  await tx.payment.updateMany(from);
  await tx.checkoutSession.updateMany(from);
  await tx.dunningCase.updateMany(from);
  await tx.couponRedemption.updateMany(from);
  await tx.trialRedemption.updateMany(from);
  await tx.freeTierClaim.updateMany(from);

  const [theirs, ours] = [metadataObject(ended.metadata), metadataObject(into.metadata)];
  const newest = theirs.checkoutSessionId;
  const sessionIds = [
    ...new Set([...strings(theirs.checkoutSessionIds), ...(typeof newest === 'string' ? [newest] : []), ...strings(ours.checkoutSessionIds)]),
  ];
  const unapplied = [theirs.unappliedCompletions, ours.unappliedCompletions].flatMap((list) => (Array.isArray(list) ? list : []));
  const merged = {
    ...(sessionIds.length > 0 && { checkoutSessionIds: sessionIds }),
    couponBySession: { ...metadataObject(theirs.couponBySession), ...metadataObject(ours.couponBySession) },
    providerBySession: { ...metadataObject(theirs.providerBySession), ...metadataObject(ours.providerBySession) },
    ...(unapplied.length > 0 && { unappliedCompletions: unapplied }),
  };
  await tx.subscription.delete({ where: { id: ended.id } });
  await tx.$executeRaw`UPDATE subscriptions
       SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${JSON.stringify(merged)}::jsonb
     WHERE id = ${into.id}`;
}
