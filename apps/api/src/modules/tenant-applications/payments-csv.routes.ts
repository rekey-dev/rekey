/**
 * The payments of one Application as CSV, under
 * /api/v1/tenant/applications/:id/payments/export.csv, for whoever does the
 * books. OWNER or ADMIN and session-only, like the customers export: it hands
 * out every buyer's address and what they paid.
 */

import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, raw } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireOperatorAuth } from '../../middleware/operator-auth.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import { csvCell } from '../contacts/list-reads.service.js';
import { taxAmountOf } from '../billing/tenant-payments.js';

const AppParam = z.object({ id: z.string().min(1) });
const Query = z.object({
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
const EXPORT_BATCH = 1_000;

export const PAYMENT_CSV_COLUMNS = [
  'id',
  'createdAt',
  'customerEmail',
  'plan',
  'currency',
  'amount',
  'refundedAmount',
  'status',
  'verification',
  'provider',
  'providerPaymentId',
  'description',
  'taxAmount',
] as const;

/**
 * Payments oldest first, read in batches. `amount` and `refundedAmount` are in
 * the currency's smallest unit, as the API reports them everywhere.
 *
 * @example
 *   const { csv, count } = await exportPaymentsCsv(application.id, { status: 'SUCCEEDED' });
 */
export async function exportPaymentsCsv(
  applicationId: string,
  filter: z.infer<typeof Query> = {},
): Promise<{ csv: string; count: number }> {
  const where: Prisma.PaymentWhereInput = {
    applicationId,
    ...(filter.status && { status: filter.status }),
    ...((filter.from || filter.to) && {
      createdAt: { ...(filter.from && { gte: filter.from }), ...(filter.to && { lte: filter.to }) },
    }),
  };
  const lines: string[] = [PAYMENT_CSV_COLUMNS.join(',')];
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.payment.findMany({
      where,
      include: { subscription: { select: { plan: { select: { slug: true } } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: EXPORT_BATCH,
      ...(cursor !== undefined && { cursor: { id: cursor }, skip: 1 }),
    });
    const buyerIds = [...new Set(batch.map((p) => p.endUserId).filter((id): id is string => id !== null))];
    const buyers = await prisma.endUser.findMany({ where: { id: { in: buyerIds } }, select: { id: true, email: true } });
    const emailOf = new Map(buyers.map((b) => [b.id, b.email]));
    for (const p of batch) {
      const row: Record<(typeof PAYMENT_CSV_COLUMNS)[number], unknown> = {
        id: p.id,
        createdAt: p.createdAt.toISOString(),
        customerEmail: p.endUserId ? (emailOf.get(p.endUserId) ?? '') : '',
        plan: p.subscription?.plan.slug ?? '',
        currency: p.currency.toUpperCase(),
        amount: p.amount,
        refundedAmount: p.refundedAmount,
        status: p.status,
        verification: p.verification,
        provider: p.provider ?? '',
        providerPaymentId: p.providerPaymentId ?? '',
        description: p.description ?? '',
        taxAmount: taxAmountOf(p.metadata) ?? '',
      };
      lines.push(PAYMENT_CSV_COLUMNS.map((c) => csvCell(row[c])).join(','));
    }
    if (batch.length < EXPORT_BATCH) break;
    cursor = batch.at(-1)!.id;
  }
  return { csv: `${lines.join('\r\n')}\r\n`, count: lines.length - 1 };
}

export async function tenantPaymentsCsvRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireOperatorAuth);

  app.get(
    '/:id/payments/export.csv',
    {
      config: { access: { floor: true }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: "Download an Application's payments as CSV",
        description:
          'Requires the **OWNER or ADMIN** workspace role and an operator session; no grant, scope or ' +
          'personal access token unlocks it. One row per payment, oldest first: id, when, the buyer\'s ' +
          'email, plan slug, currency, amount and refunded amount in the smallest unit, status, whether ' +
          'the charge was verified, provider, the provider\'s payment id, its description and the tax in the amount. `status`, `from` and `to` ' +
          'narrow it. Cells starting with `= + - @` are prefixed with `\'` so a spreadsheet never runs ' +
          'them. Records an `app.payments_exported` security event.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] },
            from: { type: 'string', format: 'date-time', description: 'Only payments made at or after this instant.' },
            to: { type: 'string', format: 'date-time', description: 'Only payments made at or before this instant.' },
          },
        },
        response: {
          200: raw('CSV, one payment per row, with a header row.', 'text/csv'),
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
      const filter = Query.parse(req.query);
      await ensureAppAccess(req, id, 'read');
      const application = await prisma.application.findUnique({ where: { id }, select: { slug: true } });
      const { csv, count } = await exportPaymentsCsv(id, filter);
      void recordSecurityEvent({
        type: 'app.payments_exported',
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
        .header('content-disposition', `attachment; filename="${slug}-payments.csv"`)
        .send(csv);
    },
  );
}
