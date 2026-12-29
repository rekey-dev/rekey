import { prisma } from '../../lib/prisma.js';
import { TEST_EVENT_TYPE } from './webhook.service.js';

export const FAILED_DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Deliveries whose last retry failed in the past 24 hours. A manual retry puts
 * a row back to PENDING, so it stops counting. Test events never count:
 * nothing was lost.
 */
export function recentlyGivenUpOn(now: Date) {
  return {
    status: 'FAILED' as const,
    updatedAt: { gte: new Date(now.getTime() - FAILED_DELIVERY_WINDOW_MS) },
    eventType: { not: TEST_EVENT_TYPE },
  };
}

/**
 * How many deliveries each endpoint gave up on in the past 24 hours. An
 * endpoint with none is absent.
 *
 * @example
 *   const counts = await failedDeliveryCounts(['whe_1']);
 *   counts.get('whe_1') ?? 0;
 */
export async function failedDeliveryCounts(endpointIds: string[], now = new Date()): Promise<Map<string, number>> {
  if (endpointIds.length === 0) return new Map();
  const groups = await prisma.webhookDelivery.groupBy({
    by: ['endpointId'],
    where: { endpointId: { in: endpointIds }, ...recentlyGivenUpOn(now) },
    _count: { _all: true },
  });
  return new Map(groups.map((g) => [g.endpointId, g._count._all]));
}
