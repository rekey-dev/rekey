/**
 * A licence that a subscription plan handed out works for as long as its
 * holder is subscribed to that plan. It is checked when the key is used, the
 * way entitlements are, so nothing has to notice the subscription ending and
 * the same key works again the day the holder resubscribes.
 */

import type { License } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { stillEntitling } from '../billing/entitlements.service.js';

const FLAG = 'endsWithSubscription';

/**
 * The metadata a licence carries when it ends with its subscription.
 *
 * @example
 * await licensesService.issue({ ...input, metadata: endsWithSubscription({}) });
 */
export function endsWithSubscription(metadata: Record<string, unknown>): Record<string, unknown> {
  return { ...metadata, [FLAG]: true };
}

/** Whether `license` is one that ends with its subscription. */
export function isTiedToSubscription(license: Pick<License, 'planId' | 'metadata'>): boolean {
  const meta = (license.metadata ?? {}) as Record<string, unknown>;
  return license.planId !== null && meta[FLAG] === true;
}

/**
 * True when `license` ends with its subscription and its holder, or the
 * organization it is pooled to, no longer has one to that plan.
 *
 * @example
 * if (await subscriptionLapsed(license)) return { ok: false, reason: 'expired' };
 */
export async function subscriptionLapsed(
  license: Pick<License, 'applicationId' | 'endUserId' | 'organizationId' | 'planId' | 'metadata'>,
): Promise<boolean> {
  if (!isTiedToSubscription(license)) return false;
  const live = await prisma.subscription.findFirst({
    where: {
      applicationId: license.applicationId,
      planId: license.planId!,
      ...(license.organizationId !== null
        ? { beneficiaryOrgId: license.organizationId }
        : { endUserId: license.endUserId, beneficiaryOrgId: null }),
      ...stillEntitling(new Date()),
    },
    select: { id: true },
  });
  return live === null;
}

/**
 * Which of these licences are refused right now because the subscription they
 * came with has ended. For lists, so a row can say so instead of "active".
 *
 * @example
 * const ended = await subscriptionEndedAmong(items.map((l) => l.id));
 */
export async function subscriptionEndedAmong(licenseIds: readonly string[]): Promise<Set<string>> {
  if (licenseIds.length === 0) return new Set();
  const tied = await prisma.license.findMany({
    where: {
      id: { in: [...licenseIds] },
      planId: { not: null },
      revokedAt: null,
      metadata: { path: [FLAG], equals: true },
    },
    select: { id: true, applicationId: true, endUserId: true, organizationId: true, planId: true },
  });
  if (tied.length === 0) return new Set();
  const live = await prisma.subscription.findMany({
    where: {
      applicationId: { in: [...new Set(tied.map((l) => l.applicationId))] },
      planId: { in: [...new Set(tied.map((l) => l.planId!))] },
      OR: [
        { endUserId: { in: [...new Set(tied.map((l) => l.endUserId))] } },
        { beneficiaryOrgId: { in: [...new Set(tied.flatMap((l) => (l.organizationId === null ? [] : [l.organizationId])))] } },
      ],
      ...stillEntitling(new Date()),
    },
    select: { planId: true, endUserId: true, beneficiaryOrgId: true },
  });
  const personal = new Set(live.filter((s) => s.beneficiaryOrgId === null).map((s) => `${s.planId}:${s.endUserId}`));
  const pooled = new Set(live.filter((s) => s.beneficiaryOrgId !== null).map((s) => `${s.planId}:${s.beneficiaryOrgId}`));
  return new Set(
    tied
      .filter((l) => (l.organizationId === null ? !personal.has(`${l.planId}:${l.endUserId}`) : !pooled.has(`${l.planId}:${l.organizationId}`)))
      .map((l) => l.id),
  );
}
