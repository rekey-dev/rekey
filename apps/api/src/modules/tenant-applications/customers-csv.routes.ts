/**
 * Every customer of one Application as CSV, under
 * /api/v1/tenant/applications/:id/end-users/export.csv. A floor (OWNER or
 * ADMIN) and session-only, like the list export: it hands every address to
 * whoever downloads it.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ENTITLING_SUBSCRIPTION_STATUSES } from '@rekey.dev/shared-types';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, raw } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireOperatorAuth } from '../../middleware/operator-auth.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import { csvCell } from '../contacts/list-reads.service.js';

const AppParam = z.object({ id: z.string().min(1) });
const EXPORT_BATCH = 1_000;

export const CUSTOMER_CSV_COLUMNS = [
  'id',
  'email',
  'emailVerified',
  'role',
  'createdAt',
  'banned',
  'plans',
  'activeLicences',
] as const;

/**
 * Every customer who has not been erased, oldest first, read in batches so a
 * large product does not load in one query.
 *
 * @example
 *   const { csv, count } = await exportCustomersCsv(application.id);
 */
export async function exportCustomersCsv(applicationId: string): Promise<{ csv: string; count: number }> {
  const lines: string[] = [CUSTOMER_CSV_COLUMNS.join(',')];
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.endUser.findMany({
      where: { applicationId, erasedAt: null },
      select: { id: true, email: true, emailVerified: true, role: true, createdAt: true, bannedAt: true },
      orderBy: { id: 'asc' },
      take: EXPORT_BATCH,
      ...(cursor !== undefined && { cursor: { id: cursor }, skip: 1 }),
    });
    const ids = batch.map((u) => u.id);
    const [subscriptions, licences] = await Promise.all([
      prisma.subscription.findMany({
        where: { applicationId, endUserId: { in: ids }, status: { in: [...ENTITLING_SUBSCRIPTION_STATUSES] } },
        select: { endUserId: true, plan: { select: { slug: true } } },
      }),
      prisma.license.groupBy({
        by: ['endUserId'],
        where: { applicationId, endUserId: { in: ids }, status: 'ACTIVE' },
        _count: { _all: true },
      }),
    ]);
    const plans = new Map<string, string[]>();
    for (const s of subscriptions) {
      if (s.endUserId === null) continue;
      plans.set(s.endUserId, [...(plans.get(s.endUserId) ?? []), s.plan.slug]);
    }
    const licenceCount = new Map(licences.map((l) => [l.endUserId, l._count._all]));
    for (const u of batch) {
      const row: Record<(typeof CUSTOMER_CSV_COLUMNS)[number], unknown> = {
        id: u.id,
        email: u.email,
        emailVerified: u.emailVerified,
        role: u.role,
        createdAt: u.createdAt.toISOString(),
        banned: u.bannedAt !== null,
        plans: [...new Set(plans.get(u.id) ?? [])].sort().join(' '),
        activeLicences: licenceCount.get(u.id) ?? 0,
      };
      lines.push(CUSTOMER_CSV_COLUMNS.map((c) => csvCell(row[c])).join(','));
    }
    if (batch.length < EXPORT_BATCH) break;
    cursor = batch.at(-1)!.id;
  }
  return { csv: `${lines.join('\r\n')}\r\n`, count: lines.length - 1 };
}

export async function tenantCustomersCsvRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireOperatorAuth);

  app.get(
    '/:id/end-users/export.csv',
    {
      config: { access: { floor: true }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Download an Application's customers as CSV",
        description:
          'Requires the **OWNER or ADMIN** workspace role and an operator session; no grant, scope or ' +
          'personal access token unlocks it. One row per end-user who has not been erased: id, email, ' +
          'whether the address is verified, role, when they joined, whether they are banned, the slugs ' +
          'of the plans they hold now, and how many licences of theirs still work. No password hash and ' +
          'no profile data. Cells starting with `= + - @` are prefixed with `\'` so a spreadsheet never ' +
          'runs them. Records an `app.customers_exported` security event.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: raw('CSV, one customer per row, with a header row.', 'text/csv'),
          ...errs({
            401: 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID: no valid operator session.',
            403:
              'TENANT_ROLE_INSUFFICIENT: requires the OWNER or ADMIN workspace role; or ' +
              'OPERATOR_TOKEN_NOT_ACCEPTED: called with a personal access token.',
            404: 'APPLICATION_NOT_FOUND: no Application with that id in this workspace.',
            429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const application = await prisma.application.findUnique({ where: { id }, select: { slug: true } });
      const { csv, count } = await exportCustomersCsv(id);
      void recordSecurityEvent({
        type: 'app.customers_exported',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { count },
      });
      const slug = application?.slug ?? 'product';
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${slug}-customers.csv"`)
        .send(csv);
    },
  );
}
