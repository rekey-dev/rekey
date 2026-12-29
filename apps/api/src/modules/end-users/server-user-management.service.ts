/**
 * What a customer's backend does to its end-users with a secret key: list,
 * edit, sign out and delete. Bans are in `end-user-bans.service.ts`.
 *
 * The edit and the delete follow the operator routes
 * (`PATCH` and `DELETE /tenant/applications/:id/end-users/:euid`) step by step:
 * the same locks, webhooks, security events and refusals.
 */

import { isDeepStrictEqual } from 'node:util';
import { Prisma, type Application } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { assertEndUserInApplication } from '../../lib/end-users.js';
import { assertMetadataWithinLimit } from '../../lib/metadata-limit.js';
import { revokeAllForEndUser } from '../../lib/refresh-tokens.js';
import { recordSecurityEvent, type SecurityEventInput } from '../../lib/security-events.js';
import { applicationRolesService } from '../application-roles/application-roles.service.js';
import { assertEndUserNotErased, serverEndUser, type ServerEndUser } from '../auth/auth.service.js';
import { enqueueUserUpdated } from '../auth/user-lifecycle.js';
import { billingService } from '../billing/billing.service.js';
import { lockEndUser, type ServerBanActor } from '../end-user-bans/end-user-bans.service.js';
import { deleteEndUserRows } from './delete-end-user.js';
import { eraseEndUser } from '../tenant-applications/end-user-erasure.service.js';
import { kickDeliveries } from '../webhooks/webhook.service.js';

/** The secret key a request came in on. */
export type SecretKeyActor = ServerBanActor;

interface Target {
  applicationId: string;
  endUserId: string;
  actor: SecretKeyActor;
}

const FOREIGN_ID_FIX = 'Confirm the id belongs to the Application this secret key represents.';

function recordKeyEvent(
  target: Target,
  type: SecurityEventInput['type'],
  metadata: Record<string, unknown> = {},
  subject: Record<string, unknown> = { endUserId: target.endUserId },
): void {
  const { actor, applicationId } = target;
  void recordSecurityEvent({
    type,
    actorType: 'system',
    actorId: actor.apiKeyId,
    tenantId: actor.tenantId,
    applicationId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    metadata: { ...subject, ...metadata, via: actor.via, apiKeyId: actor.apiKeyId },
  });
}

/**
 * One page of an Application's end-users, newest first, erased ones left out.
 *
 * @example
 *   const { users, total } = await listEndUsersForServer({
 *     applicationId, emailContains: '@example.com', banned: false, take: 50, skip: 0,
 *   });
 */
export async function listEndUsersForServer(args: {
  applicationId: string;
  emailContains?: string | undefined;
  banned?: boolean | undefined;
  take: number;
  skip: number;
}): Promise<{ users: ServerEndUser[]; total: number }> {
  const where: Prisma.EndUserWhereInput = {
    applicationId: args.applicationId,
    erasedAt: null,
    ...(args.emailContains !== undefined && { email: { contains: args.emailContains.toLowerCase() } }),
    ...(args.banned !== undefined && { bannedAt: args.banned ? { not: null } : null }),
  };
  const [rows, total] = await Promise.all([
    prisma.endUser.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: args.take,
      skip: args.skip,
    }),
    prisma.endUser.count({ where }),
  ]);
  return { users: rows.map(serverEndUser), total };
}

export interface EndUserPatch {
  role?: string | undefined;
  /** Replaces the stored object. `null` clears it. */
  metadata?: Record<string, unknown> | null | undefined;
  emailVerified?: boolean | undefined;
}

/**
 * Change an end-user's role, metadata or verified flag. Emits `user.updated`
 * naming the fields that changed, and nothing when none did.
 *
 * @example
 *   const user = await updateEndUserFromServer({ applicationId, endUserId, patch: { role: 'admin' } });
 */
export async function updateEndUserFromServer(args: {
  applicationId: string;
  endUserId: string;
  patch: EndUserPatch;
}): Promise<ServerEndUser> {
  const { applicationId, endUserId, patch } = args;
  if (patch.metadata) assertMetadataWithinLimit(patch.metadata);
  await assertEndUserInApplication(applicationId, endUserId, FOREIGN_ID_FIX);
  if (patch.role !== undefined) await applicationRolesService.assertExists(applicationId, patch.role);

  const { user, deliveryIds } = await prisma.$transaction(async (tx) => {
    await lockEndUser(tx, applicationId, endUserId);
    const existing = await tx.endUser.findUniqueOrThrow({ where: { id: endUserId } });
    assertEndUserNotErased(existing);
    const changed = (['role', 'emailVerified', 'metadata'] as const).filter(
      (field) => patch[field] !== undefined && !isDeepStrictEqual(patch[field], existing[field]),
    );
    if (changed.length === 0) return { user: existing, deliveryIds: [] as string[] };
    const updated = await tx.endUser.update({
      where: { id: endUserId },
      data: {
        ...(patch.role !== undefined && { role: patch.role }),
        ...(patch.emailVerified !== undefined && { emailVerified: patch.emailVerified }),
        ...(patch.metadata !== undefined && {
          metadata: patch.metadata === null ? Prisma.DbNull : (patch.metadata as Prisma.InputJsonObject),
        }),
      },
    });
    return { user: updated, deliveryIds: await enqueueUserUpdated(tx, { user: updated, changed, via: 'server' }) };
  });
  kickDeliveries(deliveryIds);
  return serverEndUser(user);
}

/**
 * Sign an end-user out everywhere. Returns how many sessions ended.
 *
 * @example
 *   const revoked = await revokeSessionsFromServer({ applicationId, endUserId, actor });
 */
export async function revokeSessionsFromServer(target: Target): Promise<number> {
  await assertEndUserInApplication(target.applicationId, target.endUserId, FOREIGN_ID_FIX);
  const revoked = await revokeAllForEndUser(target.endUserId);
  if (revoked > 0) recordKeyEvent(target, 'end_user.sessions_revoked_by_operator', { count: revoked, all: true });
  return revoked;
}

/**
 * GDPR erasure: tombstone the account and keep the financial rows, anonymised.
 * A payment provider that will not cancel does not stop it, because a legal
 * request cannot wait on a third party.
 *
 * @example
 *   const { erasedAt } = await eraseEndUserFromServer({ application, endUserId, actor, log: req.log });
 */
export async function eraseEndUserFromServer(args: {
  application: Application;
  endUserId: string;
  actor: SecretKeyActor;
  log: FastifyBaseLogger;
}): Promise<{ erased: true; erasedAt: string; alreadyErased: boolean }> {
  const { application, endUserId, actor, log } = args;
  const target: Target = { applicationId: application.id, endUserId, actor };
  await assertEndUserInApplication(application.id, endUserId, FOREIGN_ID_FIX);
  const cancelled = await billingService
    .cancelActiveProviderSubscriptionsForEndUser({ application, endUserId, log })
    .catch((err: unknown) => {
      log.warn({ err, endUserId }, 'end-user erasure: provider cancel sweep failed');
      return { attempted: 0, failed: 0 };
    });
  const result = await eraseEndUser({
    applicationId: application.id,
    endUserId,
    actor: { type: 'system', id: actor.apiKeyId },
  });
  recordKeyEvent(target, 'end_user.erased', {
    erased: result.erased,
    counts: result.counts,
    providerSubscriptionsCanceled: cancelled.attempted,
    providerCancelFailures: cancelled.failed,
  });
  return { erased: true, erasedAt: result.erasedAt, alreadyErased: !result.erased };
}

/**
 * Delete an end-user and every row that belongs to them, payments included.
 * Refused while the payment provider will not cancel a live subscription:
 * once the row is gone nothing is left to stop the charges from.
 *
 * @example
 *   await deleteEndUserFromServer({ application, endUserId, actor, log: req.log });
 */
export async function deleteEndUserFromServer(args: {
  application: Application;
  endUserId: string;
  actor: SecretKeyActor;
  log: FastifyBaseLogger;
}): Promise<void> {
  const { application, endUserId, actor, log } = args;
  const applicationId = application.id;
  const target: Target = { applicationId, endUserId, actor };
  await assertEndUserInApplication(applicationId, endUserId, FOREIGN_ID_FIX);

  const cancelled = await billingService
    .cancelActiveProviderSubscriptionsForEndUser({ application, endUserId, log })
    .catch((err: unknown) => {
      log.error({ err, endUserId }, 'end-user delete: provider cancel sweep failed');
      return { attempted: -1, failed: -1 };
    });
  if (cancelled.failed !== 0) {
    recordKeyEvent(target, 'end_user.delete_blocked', {
      reason: 'provider_subscription_cancel_failed',
      attempted: cancelled.attempted,
      failed: cancelled.failed,
    });
    throw new RekeyError({
      statusCode: 502,
      code: 'PROVIDER_CANCEL_FAILED',
      message:
        'This end-user still has an active subscription that the payment provider refused to cancel, so the delete was refused to avoid leaving a live charge behind.',
      fix: 'Cancel the subscription in the provider dashboard or fix the stored credentials, then retry the delete. To answer an erasure request without waiting, send ?erasure=true instead: it tombstones the user and does not block on the provider.',
    });
  }

  const { deliveryIds, rejectedReferrals } = await deleteEndUserRows({
    applicationId,
    endUserId,
    supportActor: { actorType: 'system', actorId: actor.apiKeyId, tenantId: actor.tenantId, ip: actor.ip, userAgent: actor.userAgent },
    reviewerId: actor.apiKeyId,
  });

  recordKeyEvent(target, 'end_user.deleted', {
    providerSubscriptionsCanceled: cancelled.attempted,
    providerCancelFailures: cancelled.failed,
  });
  for (const attribution of rejectedReferrals) {
    recordKeyEvent(
      target,
      'app.referral_attribution_reviewed',
      { attributionId: attribution.id, partnerId: attribution.partnerId, decision: 'REJECTED', reason: 'referee_deleted' },
      {},
    );
  }
  kickDeliveries(deliveryIds);
}
