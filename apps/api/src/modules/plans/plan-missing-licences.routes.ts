/**
 * Issue the licences a licence plan owes to purchases made before it issued
 * one. Registered under /api/v1/tenant/applications.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { RekeyError } from '../../lib/error.js';
import { errs, ok } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { getRedis } from '../../lib/redis.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireOperatorAuth } from '../../middleware/operator-auth.js';
import { ENTITLING_SUBSCRIPTION_STATUSES } from '@rekey.dev/shared-types';
import { entitlementsService } from '../billing/entitlements.service.js';

const Params = z.object({ id: z.string().min(1), planId: z.string().min(1) });

/**
 * Runs the licence step of provisioning for every subscription on the plan
 * that still entitles. Provisioning skips a licence the buyer already holds,
 * so a repeat issues nothing.
 *
 * @example
 * const issued = await issueMissingLicences(applicationId, planId);
 */
export async function issueMissingLicences(applicationId: string, planRef: string): Promise<number> {
  const plan =
    (await prisma.plan.findFirst({ where: { id: planRef, applicationId } })) ??
    (await prisma.plan.findUnique({ where: { applicationId_slug: { applicationId, slug: planRef } } }));
  if (!plan) {
    throw new RekeyError({
      statusCode: 404,
      code: 'PLAN_NOT_FOUND',
      message: `No plan "${planRef}" in this Application.`,
      fix: 'Use the plan id or slug from GET /api/v1/tenant/applications/{id}/plans.',
    });
  }
  // One run per plan at a time, so a double click cannot issue a buyer two licences.
  // shortcut: a renewal webhook landing mid-run is not locked out; add a per-subscription lock if that is ever seen.
  const redis = getRedis();
  const lockKey = `plan-licence-issue:${plan.id}`;
  if (redis && (await redis.set(lockKey, '1', 'EX', 300, 'NX')) !== 'OK') {
    throw new RekeyError({
      statusCode: 409,
      code: 'PLAN_LICENSE_ISSUE_RUNNING',
      message: 'Missing licences are already being issued for this plan.',
      fix: 'Wait for the run in progress to finish, then try again.',
    });
  }
  try {
    const subscriptions = await prisma.subscription.findMany({
      where: { applicationId, planId: plan.id, status: { in: [...ENTITLING_SUBSCRIPTION_STATUSES] } },
    });
    const before = await prisma.license.count({ where: { applicationId, planId: plan.id } });
    for (const subscription of subscriptions) await entitlementsService.provision({ subscription, licencesOnly: true });
    return (await prisma.license.count({ where: { applicationId, planId: plan.id } })) - before;
  } finally {
    await redis?.del(lockKey);
  }
}

export async function planLicenceIssueRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireOperatorAuth);

  app.post(
    '/:id/plans/:planId/issue-missing-licenses',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: "Issue licences a plan's live purchases are missing",
        description:
          'Requires **billing-write** access to this Application. For every subscription on the plan that ' +
          'still entitles (active, trialing or past due), issues each licence the plan grants that the ' +
          'buyer does not hold yet. Grants nothing else: no credits, no renewal. Safe to repeat. Use it after ' +
          'adding a licence to a plan that has already sold.',
        params: {
          type: 'object',
          required: ['id', 'planId'],
          properties: {
            id: { type: 'string', description: 'The Application id.' },
            planId: { type: 'string', description: "The plan's id. Its slug is accepted too." },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              required: ['issued'],
              properties: { issued: { type: 'integer', description: 'How many licences were issued.' } },
            },
            'The licences issued.',
          ),
          ...errs({
            401: 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID: no valid operator session.',
            403: 'TENANT_ROLE_INSUFFICIENT / APP_ACCESS_DENIED: the operator cannot change billing on this Application.',
            404: 'APPLICATION_NOT_FOUND; or PLAN_NOT_FOUND.',
            409: 'PLAN_LICENSE_ISSUE_RUNNING: a run for this plan is in progress.',
          }),
        },
      },
    },
    async (req) => {
      const { id, planId } = Params.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const issued = await issueMissingLicences(id, planId);
      if (issued > 0) {
        void recordSecurityEvent({
          type: 'app.plan_updated',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: id,
          ...requestContext(req),
          metadata: { plan: planId, licencesIssued: issued },
        });
      }
      return { success: true, data: { issued } };
    },
  );
}
