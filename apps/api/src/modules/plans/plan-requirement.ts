import type { Prisma } from '@prisma/client';
import { BillingConfigSchema } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';

function requirementInvalid(applicationId: string, message: string, fix: string, slug: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'PLAN_REQUIREMENT_INVALID',
    message,
    fix: `${fix} GET /api/v1/tenant/applications/${applicationId}/plans lists the plans this Application has.`,
    details: { requiresPlan: slug },
  });
}

/**
 * The refusal for a requirement on the Application's default plan, from
 * either side. The default applies to everyone at read time, so a requirement
 * on it could never hold.
 *
 * @example
 * throw defaultPlanHasRequirement(appId, 'free', 'nominate');
 */
export function defaultPlanHasRequirement(applicationId: string, slug: string, attempt: 'nominate' | 'require'): RekeyError {
  return new RekeyError({
    statusCode: 409,
    code: 'DEFAULT_PLAN_HAS_REQUIREMENT',
    message:
      attempt === 'nominate'
        ? `Plan "${slug}" can only be bought after another plan, so it cannot be the default plan every signed-in user gets.`
        : `Plan "${slug}" is the Application's default plan, which every signed-in user gets, so it cannot require another plan.`,
    fix:
      attempt === 'nominate'
        ? `Clear the plan's requirement first (PATCH /api/v1/tenant/applications/${applicationId}/plans/${slug} with \`"requiresPlan": null\`), or nominate a plan with no requirement.`
        : `Leave this plan's \`requiresPlan\` null, or first nominate another default plan or none (PATCH /api/v1/tenant/applications/${applicationId}/billing-config with \`defaultPlanSlug\`).`,
    details: { planSlug: slug },
  });
}

/**
 * Turn the `requiresPlan` slug an operator sent into the plan id to store.
 * Null clears the requirement. Refuses a slug from another Application and
 * the plan itself; `assertRequirementAllowed` checks the rest at write time.
 *
 * @example
 * const requiresPlanId = await resolveRequiredPlanId(appId, 'pc_2', { slug: 'pc_3', id: plan.id });
 */
export async function resolveRequiredPlanId(
  applicationId: string,
  requiresPlan: string | null,
  self: { slug: string; id?: string },
): Promise<string | null> {
  if (requiresPlan === null) return null;
  // On create, a plan already holding this slug is PLAN_SLUG_TAKEN, not a self reference.
  if (self.id !== undefined && requiresPlan === self.slug) {
    throw requirementInvalid(
      applicationId,
      `Plan "${self.slug}" cannot require itself.`,
      'Send the slug of a different plan, or `"requiresPlan": null` to sell this plan to anyone.',
      requiresPlan,
    );
  }
  const required = await prisma.plan.findUnique({
    where: { applicationId_slug: { applicationId, slug: requiresPlan } },
    select: { id: true },
  });
  if (!required) {
    throw requirementInvalid(
      applicationId,
      `There is no plan "${requiresPlan}" in this Application.`,
      'Send the slug of a plan in this Application, or `"requiresPlan": null` to sell this plan to anyone.',
      requiresPlan,
    );
  }
  return required.id;
}

/**
 * Inside the transaction that stores an existing plan's requirement: refuse
 * the Application's default plan, and any chain that leads back to the plan.
 * Serialised per Application, so two edits closing a loop from both ends
 * cannot both pass.
 *
 * @example
 * await assertRequirementAllowed(tx, appId, { id: requiredId, slug: 'pc_2' }, { id: plan.id, slug: 'pc_3' });
 */
export async function assertRequirementAllowed(
  tx: Prisma.TransactionClient,
  applicationId: string,
  required: { id: string; slug: string },
  self: { id: string; slug: string },
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rekey:plan-requirements:${applicationId}`}, 0))`;
  // FOR SHARE waits for a default-plan nomination in flight, which holds this row.
  const [app] = await tx.$queryRaw<Array<{ billing_config: unknown }>>`
    SELECT "billing_config" FROM "applications" WHERE "id" = ${applicationId} FOR SHARE`;
  const config = BillingConfigSchema.safeParse(app?.billing_config ?? {});
  if (config.success && config.data.defaultPlanSlug === self.slug) throw defaultPlanHasRequirement(applicationId, self.slug, 'require');

  const seen = new Set<string>();
  let next: string | null = required.id;
  while (next !== null && !seen.has(next)) {
    if (next === self.id) {
      throw requirementInvalid(
        applicationId,
        `Plan "${required.slug}" already requires "${self.slug}", directly or through other plans, so "${self.slug}" cannot require it: neither could ever be bought.`,
        `Clear the requirement at the other end first (PATCH /api/v1/tenant/applications/${applicationId}/plans/${required.slug} with \`"requiresPlan": null\`), or pick a plan that does not lead back to "${self.slug}".`,
        required.slug,
      );
    }
    seen.add(next);
    const step: { requiresPlanId: string | null } | null = await tx.plan.findUnique({ where: { id: next }, select: { requiresPlanId: true } });
    next = step?.requiresPlanId ?? null;
  }
}
