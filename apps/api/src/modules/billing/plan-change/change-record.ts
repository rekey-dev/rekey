/**
 * What a subscription remembers about its plan changes, in
 * `Subscription.metadata.planChange`.
 */

import type { Prisma } from '@prisma/client';
import { metadataObject } from '../webhooks/apply-shared.js';

const EARLIER_PRICES_KEPT = 10;

export interface PlanChangeRecord {
  /**
   * Counts attempts the provider answered. Part of the idempotency key: without
   * it, going back to a plan within a day would be answered with the first
   * change's stored response, and a declined card would stay declined.
   */
  attempt: number;
  /** Prices left, newest last. An invoice for one of them can still arrive. */
  earlierPriceIds: string[];
  /** The most credits any plan held in this period hands out, so switching back and forth grants them once. */
  creditLevel: number;
  /** The period `creditLevel` is about. */
  creditPeriodEnd: string | null;
  /** What the last change still has to hand over. Handing it over twice is safe. */
  due: { ref: string; credits: number } | { periodEnd: string } | null;
}

/**
 * @example
 * planChangeRecord(subscription.metadata).attempt; // 0 before the first change
 */
export function planChangeRecord(metadata: Prisma.JsonValue): PlanChangeRecord {
  const raw = metadataObject(metadataObject(metadata).planChange);
  const due = metadataObject(raw.due);
  return {
    attempt: typeof raw.attempt === 'number' ? raw.attempt : 0,
    earlierPriceIds: Array.isArray(raw.earlierPriceIds) ? raw.earlierPriceIds.filter((id): id is string => typeof id === 'string') : [],
    creditLevel: typeof raw.creditLevel === 'number' ? raw.creditLevel : 0,
    creditPeriodEnd: typeof raw.creditPeriodEnd === 'string' ? raw.creditPeriodEnd : null,
    due:
      typeof due.periodEnd === 'string'
        ? { periodEnd: due.periodEnd }
        : typeof due.ref === 'string' && typeof due.credits === 'number'
          ? { ref: due.ref, credits: due.credits }
          : null,
  };
}

/** @example withEarlierPrice(['pp_1'], 'pp_2'); // ['pp_1', 'pp_2'] */
export function withEarlierPrice(earlier: readonly string[], priceId: string | null): string[] {
  if (priceId === null) return [...earlier];
  return [...earlier.filter((id) => id !== priceId), priceId].slice(-EARLIER_PRICES_KEPT);
}

/**
 * Merged in SQL, so a webhook writing its own metadata key is not undone.
 *
 * @example
 * await writePlanChangeRecord(tx, sub.id, { ...record, attempt: record.attempt + 1 });
 */
export async function writePlanChangeRecord(
  db: Prisma.TransactionClient,
  subscriptionId: string,
  record: PlanChangeRecord,
): Promise<void> {
  await db.$executeRaw`UPDATE subscriptions
       SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
         || jsonb_build_object('planChange', ${JSON.stringify(record)}::jsonb)
     WHERE id = ${subscriptionId}`;
}
