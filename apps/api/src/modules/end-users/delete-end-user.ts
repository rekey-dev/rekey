import { prisma } from '../../lib/prisma.js';
import { eraseEndUserFromBillingLog } from '../billing-log/index.js';
import { lockDevices } from '../devices/devices.service.js';
import { lockEndUser } from '../end-user-bans/end-user-bans.service.js';
import { rejectReferralsHeldForReview } from '../referrals/referral-programs.service.js';
import { closeOpenCaseIn } from '../support-cases/support-case-writes.js';
import { enqueueEvent } from '../webhooks/webhook.service.js';

type SupportActor = Parameters<typeof closeOpenCaseIn>[1]['actor'];

/**
 * Delete an end-user's row, what outlives the cascade (support cases, the
 * billing log, referrals held for review), and queue `user.deleted`, in one
 * transaction. The caller cancels provider subscriptions first and records
 * its own audit events after.
 *
 * @example
 *   const { deliveryIds } = await deleteEndUserRows({ applicationId, endUserId, supportActor, reviewerId });
 *   kickDeliveries(deliveryIds);
 */
export async function deleteEndUserRows(args: {
  applicationId: string;
  endUserId: string;
  supportActor: SupportActor;
  reviewerId: string;
}): Promise<{ deliveryIds: string[]; rejectedReferrals: Array<{ id: string; partnerId: string }> }> {
  const { applicationId, endUserId } = args;
  return prisma.$transaction(async (tx) => {
    // The lock order a ban, an erasure and a device release use: user, devices, case.
    await lockEndUser(tx, applicationId, endUserId);
    await lockDevices(tx, applicationId, endUserId);
    const supportDeliveryIds = await closeOpenCaseIn(tx, { applicationId, endUserId, cause: 'erased', actor: args.supportActor });
    // Support cases and the billing log have no foreign key to the user, so
    // the cascade leaves them and what they say about the person.
    await tx.supportCase.updateMany({ where: { applicationId, endUserId, reason: { not: null } }, data: { reason: null } });
    await tx.supportCaseNote.deleteMany({ where: { applicationId, endUserId } });
    await eraseEndUserFromBillingLog(tx, { applicationId, endUserId });
    const rejectedReferrals = await rejectReferralsHeldForReview(tx, applicationId, endUserId, args.reviewerId);
    await tx.endUser.delete({ where: { id: endUserId } });
    const deletedDeliveryIds = await enqueueEvent(tx, { applicationId, type: 'user.deleted', data: { user: { id: endUserId } } });
    return { deliveryIds: [...supportDeliveryIds, ...deletedDeliveryIds], rejectedReferrals };
  });
}
