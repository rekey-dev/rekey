/**
 * How long a subscription whose payment failed keeps granting access. Without
 * a limit, a provider that never gives up on the card leaves the customer with
 * everything they stopped paying for.
 */

import type { Prisma } from '@prisma/client';
import { BillingConfigSchema } from '@rekey.dev/shared-types';

const DAY_MS = 86_400_000;

/**
 * The instant a subscription going PAST_DUE now stops granting access, or null
 * when the product sets no limit.
 *
 * @example
 * data: { status: 'PAST_DUE', pastDueAccessEndsAt: await pastDueAccessEnd(tx, sub.applicationId, new Date()) }
 */
export async function pastDueAccessEnd(tx: Prisma.TransactionClient, applicationId: string, now: Date): Promise<Date | null> {
  const application = await tx.application.findUnique({ where: { id: applicationId }, select: { billingConfig: true } });
  const config = BillingConfigSchema.safeParse(application?.billingConfig ?? {});
  const days = config.success ? config.data.pastDueGraceDays : 14;
  return days === null ? null : new Date(now.getTime() + days * DAY_MS);
}
