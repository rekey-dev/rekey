/**
 * The licence keys a subscription handed out, when it moves to another plan.
 * The customer keeps the key: it takes on the new plan's kind, seats and term.
 */

import type { Plan, Prisma, Subscription } from '@prisma/client';
import {
  entitlementsService,
  stillEntitling,
  tiesLicenceToSubscription,
  timedLicenceEnd,
  type ResolvedEntitlement,
} from '../entitlements.service.js';
import { endsWithSubscription, isTiedToSubscription } from '../../licenses/licence-ends-with-subscription.js';
import { metadataObject } from '../webhooks/apply-shared.js';

type LicenceGrant = ResolvedEntitlement & { licenseKind: NonNullable<ResolvedEntitlement['licenseKind']> };

async function licenceGrants(plan: Plan, tx: Prisma.TransactionClient): Promise<LicenceGrant[]> {
  const all = await entitlementsService.resolveForPlan(plan, tx);
  return all.filter((e): e is LicenceGrant => e.kind === 'LICENSE' && e.licenseKind !== null);
}

/** Which licence becomes which: by key, or the only one each plan has. */
function pairs(from: LicenceGrant[], to: LicenceGrant[]): Array<[LicenceGrant, LicenceGrant]> {
  if (from.length === 1 && to.length === 1) return [[from[0]!, to[0]!]];
  return from.flatMap((old) => {
    const match = to.find((candidate) => candidate.key === old.key);
    return match === undefined ? [] : [[old, match] as [LicenceGrant, LicenceGrant]];
  });
}

/**
 * Machines already activated stay activated even past a smaller seat limit;
 * the next activation past it is refused. A key the operator revoked moves
 * too, so changing plan does not earn a new one. Keys the subscription did not
 * hand out are left alone. When the new plan has no licence, the old key stops
 * with the plan it belongs to and works again if the customer goes back.
 *
 * @example
 * await moveLicences(tx, { subscription: moved, from: pro, to: team, newPeriod: false });
 */
export async function moveLicences(
  tx: Prisma.TransactionClient,
  move: { subscription: Subscription; from: Plan; to: Plan; newPeriod: boolean },
): Promise<void> {
  const { subscription, from, to } = move;
  const [old, next] = [await licenceGrants(from, tx), await licenceGrants(to, tx)];
  if (old.length === 0 || next.length === 0) return;
  const holder =
    subscription.beneficiaryOrgId !== null
      ? { organizationId: subscription.beneficiaryOrgId }
      : { endUserId: subscription.endUserId, organizationId: null };
  if (subscription.beneficiaryOrgId !== null) {
    const alsoPaying = await tx.subscription.findFirst({
      where: {
        applicationId: subscription.applicationId,
        planId: from.id,
        beneficiaryOrgId: subscription.beneficiaryOrgId,
        id: { not: subscription.id },
        ...stillEntitling(new Date()),
      },
      select: { id: true },
    });
    if (alsoPaying !== null) return;
  }

  for (const [was, becomes] of pairs(old, next)) {
    const where = { applicationId: subscription.applicationId, ...holder };
    const already = await tx.license.findFirst({
      where: { ...where, planId: to.id, entitlementKey: becomes.key, revokedAt: null },
      select: { id: true },
    });
    if (already !== null) continue;
    const held = await tx.license.findMany({ where: { ...where, planId: from.id, entitlementKey: was.key } });
    for (const licence of held) {
      const { endsWithSubscription: _tied, lastProvisionedPeriod, ...rest } = metadataObject(licence.metadata);
      const ours =
        isTiedToSubscription(licence) ||
        (typeof lastProvisionedPeriod === 'string' && lastProvisionedPeriod.startsWith(`ent:${subscription.id}:`));
      if (!ours) continue;
      const timed = becomes.licenseKind === 'TIMED';
      const fresh = timed ? timedLicenceEnd(to, subscription, new Date()) : null;
      const keepsTerm = fresh !== null && !move.newPeriod && licence.expiresAt !== null && licence.expiresAt > fresh;
      const period = subscription.currentPeriodEnd?.toISOString() ?? 'initial';
      await tx.license.update({
        where: { id: licence.id },
        data: {
          planId: to.id,
          entitlementKey: becomes.key,
          kind: becomes.licenseKind,
          seatsAllowed: becomes.licenseKind === 'SEATS' && becomes.quantity ? becomes.quantity : null,
          expiresAt: keepsTerm ? licence.expiresAt : fresh,
          ...(licence.revokedAt === null && { status: 'ACTIVE' as const }),
          metadata: (timed
            ? { ...rest, lastProvisionedPeriod: `ent:${subscription.id}:LICENSE:${period}` }
            : tiesLicenceToSubscription(to, becomes.licenseKind)
              ? endsWithSubscription(rest)
              : rest) as Prisma.InputJsonValue,
        },
      });
    }
  }
}
