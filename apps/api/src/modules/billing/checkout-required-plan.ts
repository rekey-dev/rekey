import type { Plan } from '@prisma/client';
import type { PlanRequirementStatus } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { stillEntitling } from './entitlements.service.js';

/**
 * The plan's requirement and whether the subject a purchase is for holds it:
 * the organization when one is named, else the buyer alone. "Holds" is the
 * rule entitlement resolution uses. Null for a plan with no requirement;
 * `met` is null when no buyer is named. Checkout refuses on `met: false`, and
 * the previews report this same answer.
 *
 * @example
 * const status = await requiredPlanStatus({ applicationId, plan, endUserId: buyer.id, beneficiaryOrgId: undefined });
 * status; // { plan: { slug: 'pc_1', name: 'One PC' }, met: false }
 */
export async function requiredPlanStatus(args: {
  applicationId: string;
  plan: Pick<Plan, 'requiresPlanId'>;
  endUserId: string | undefined;
  beneficiaryOrgId: string | undefined;
  /** A subscription that does not count, because the buyer is moving off it. */
  leavingSubscriptionId?: string | undefined;
}): Promise<PlanRequirementStatus | null> {
  if (args.plan.requiresPlanId === null) return null;
  const subject =
    args.beneficiaryOrgId !== undefined
      ? { beneficiaryOrgId: args.beneficiaryOrgId }
      : args.endUserId !== undefined
        ? { endUserId: args.endUserId, beneficiaryOrgId: null }
        : null;
  const [required, held] = await Promise.all([
    prisma.plan.findUniqueOrThrow({ where: { id: args.plan.requiresPlanId }, select: { slug: true, name: true } }),
    subject === null
      ? null
      : prisma.subscription.findFirst({
          where: { applicationId: args.applicationId, planId: args.plan.requiresPlanId, ...subject, ...stillEntitling(new Date()), ...(args.leavingSubscriptionId !== undefined && { id: { not: args.leavingSubscriptionId } }) },
          select: { id: true },
        }),
  ]);
  return { plan: required, met: subject === null ? null : held !== null };
}

/**
 * Refuse a checkout for a plan whose required plan the buyer does not hold.
 *
 * @example
 * await assertHoldsRequiredPlan({ applicationId, plan, endUserId: buyer.id, beneficiaryOrgId: undefined });
 */
export async function assertHoldsRequiredPlan(args: {
  applicationId: string;
  plan: Plan;
  endUserId: string;
  beneficiaryOrgId: string | undefined;
  leavingSubscriptionId?: string | undefined;
}): Promise<void> {
  const status = await requiredPlanStatus(args);
  if (status === null || status.met === true) return;
  const required = status.plan;
  throw new RekeyError({
    statusCode: 409,
    code: 'BILLING_REQUIRED_PLAN_NOT_HELD',
    message: `Plan "${args.plan.slug}" can only be bought by ${args.beneficiaryOrgId !== undefined ? 'an organization' : 'a buyer'} that holds plan "${required.slug}" (${required.name}).`,
    fix: `Buy "${required.slug}" first: start a checkout for planSlug "${required.slug}"${args.beneficiaryOrgId !== undefined ? ' for the same organization' : ''}, then retry this one once that purchase is paid. A pricing page can read \`requiresPlan\` from GET /api/v1/billing/plans to hide or disable this plan until then.`,
    details: { planSlug: args.plan.slug, requiredPlan: { slug: required.slug, name: required.name } },
  });
}
