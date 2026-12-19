/**
 * `GET /api/v1/tenant/applications/:id/setup-progress`: the few facts the
 * panel's setup checklist ticks from that no other read on the product's Home
 * already returns.
 */

import type { FastifyInstance } from 'fastify';
import type { PaymentStatus } from '@prisma/client';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { ok, errs } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { requireTenantSession } from '../../middleware/tenant-session.js';

const AppParam = z.object({ id: z.string().min(1) });
const PAID: PaymentStatus[] = ['SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED'];

export interface SetupProgress {
  hasCustomer: boolean;
  hasSucceededPayment: boolean;
  hasLicenseActivation: boolean;
  hasRelease: boolean;
}

/**
 * Existence checks only, uncached: the checklist must tick the moment the
 * owner comes back from doing the step, which the 60-second Overview stats
 * cache would not.
 *
 * @example
 *   const progress = await setupProgress(app.id); // { hasCustomer: true, ... }
 */
export async function setupProgress(applicationId: string): Promise<SetupProgress> {
  const where = { applicationId };
  const [customer, payment, activation, release] = await Promise.all([
    prisma.endUser.findFirst({ where, select: { id: true } }),
    // A refunded payment went through first, so refunding the test purchase keeps the step done.
    // An unverified one granted nothing (a Tebex coupon, a charge matching no price), so it proves nothing.
    prisma.payment.findFirst({ where: { ...where, status: { in: PAID }, verification: 'VERIFIED' }, select: { id: true } }),
    // A Lemon Squeezy import copies its machines in with their old last-seen time, before the licence
    // row existed here. Only a machine that checked in through Rekey since then shows the app is connected.
    prisma.$queryRaw<{ found: number }[]>`
      SELECT 1 AS found FROM license_activations a JOIN licenses l ON l.id = a.license_id
      WHERE a.application_id = ${applicationId} AND a.last_seen_at > l.created_at LIMIT 1`,
    prisma.release.findFirst({ where, select: { id: true } }),
  ]);
  return {
    hasCustomer: customer !== null,
    hasSucceededPayment: payment !== null,
    hasLicenseActivation: activation.length > 0,
    hasRelease: release !== null,
  };
}

export async function tenantSetupProgressRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.get(
    '/:id/setup-progress',
    {
      config: { access: { scope: 'overview:read' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: "Whether an Application's first customer, payment, licence activation and release exist",
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding any grant on it.\n\n' +
          'Four yes-or-no answers the panel setup checklist ticks from. Each is read live, not from ' +
          'the cached Overview stats.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                hasCustomer: { type: 'boolean', description: 'At least one end-user exists.' },
                hasSucceededPayment: { type: 'boolean', description: 'At least one verified payment went through, test or live, including one refunded since.' },
                hasLicenseActivation: { type: 'boolean', description: 'A licence was activated or checked through Rekey on a device at least once. Machines copied in by a Lemon Squeezy import do not count until they check in.' },
                hasRelease: { type: 'boolean', description: 'At least one release is registered.' },
              },
              required: ['hasCustomer', 'hasSucceededPayment', 'hasLicenseActivation', 'hasRelease'],
            },
            'What exists so far in this Application.',
          ),
          ...errs({
            401:
              'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
              'the token is invalid, expired, or the operator account no longer exists.',
            403:
              'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
              'SCOPE_INSUFFICIENT: the membership does not hold the `overview:read` scope.',
            404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await setupProgress(id) };
    },
  );
}
