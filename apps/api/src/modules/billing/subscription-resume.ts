/**
 * Withdrawing a cancellation that was scheduled for the end of the period.
 * The other way back, buying the plan again, starts a second subscription at
 * the provider beside the one still running.
 */

import type { Application, EndUser, Subscription } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { withProviderErrors } from '../../lib/provider-errors.js';
import { getProviderForApplication } from './providers/index.js';
import { type BillingProviderName } from './credentials.service.js';
import { isEntitlingStatus } from '@rekey.dev/shared-types';
import { enqueueSubscriptionEvent } from './webhooks/billing-events.js';
import { kickDeliveries } from '../webhooks/webhook.service.js';
import { billingService } from './billing.service.js';
import { logSubscriptionResumed } from './money-events.js';

/**
 * @example
 * const subscription = await resumeCurrentSubscription(application, endUser, {});
 * // subscription.cancelAt === null
 */
export async function resumeCurrentSubscription(
  application: Application,
  endUser: EndUser,
  opts: { subscriptionId?: string; organizationId?: string },
): Promise<Subscription> {
  const sub = opts.subscriptionId
    ? await billingService.findOwnSubscription(application, endUser, opts.subscriptionId, opts.organizationId)
    : await billingService.getCurrentSubscription(
        application,
        endUser,
        opts.organizationId ? { organizationId: opts.organizationId } : undefined,
      );
  if (!sub || !isEntitlingStatus(sub.status)) {
    throw new RekeyError({
      statusCode: 404,
      code: 'SUBSCRIPTION_NOT_FOUND',
      message: opts.subscriptionId
        ? `No live subscription "${opts.subscriptionId}" belongs to this billing subject.`
        : 'You have no live subscription to resume.',
      fix: 'A subscription that has already ended cannot be resumed; start a new checkout for the plan. GET /api/v1/billing/subscriptions lists the live ones.',
    });
  }
  if (sub.cancelAt === null) return sub;
  if (sub.cancelAt <= new Date()) {
    throw new RekeyError({
      statusCode: 409,
      code: 'SUBSCRIPTION_RESUME_NOT_AVAILABLE',
      message: `Subscription "${sub.id}" has reached the date it was cancelled for.`,
      fix: 'Start a new checkout for the plan.',
    });
  }

  if (sub.provider && sub.providerSubId) {
    const provider = await getProviderForApplication(application, sub.provider as BillingProviderName);
    if (!provider.resumeSubscription) {
      throw new RekeyError({
        statusCode: 409,
        code: 'SUBSCRIPTION_RESUME_NOT_AVAILABLE',
        details: { cancelAt: sub.cancelAt.toISOString() },
        message: `A cancelled subscription paid through ${sub.provider} cannot be resumed, because ${sub.provider} ended the agreement when it was cancelled.`,
        fix: `It keeps working until ${sub.cancelAt.toISOString().slice(0, 10)}. Start a new checkout for the plan after that date.`,
      });
    }
    await withProviderErrors(
      { provider: sub.provider, operation: 'resuming the subscription', audience: 'end-user' },
      () => provider.resumeSubscription!({ providerSubId: sub.providerSubId! }),
    );
  }

  const { updated, deliveryIds } = await prisma.$transaction(async (tx) => {
    const { count } = await tx.subscription.updateMany({
      where: { id: sub.id, cancelAt: { not: null }, status: sub.status },
      data: { cancelAt: null, canceledAt: null, cancelReason: null, cancelFeedback: null },
    });
    const row = await tx.subscription.findUniqueOrThrow({ where: { id: sub.id } });
    if (count === 0) return { updated: row, deliveryIds: [] as string[] };
    await logSubscriptionResumed(tx, row.id, { actor: { type: 'end_user', id: endUser.id } });
    return { updated: row, deliveryIds: await enqueueSubscriptionEvent(tx, 'subscription.resumed', row.id) };
  });
  kickDeliveries(deliveryIds);
  return updated;
}
