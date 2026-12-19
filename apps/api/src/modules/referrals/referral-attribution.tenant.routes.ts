/**
 * The attributions an operator reviews: who each partner brought, and the
 * ones held for review that an OWNER or ADMIN approves or rejects. Rejecting
 * takes back what the attribution earned.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, ok, okPage } from '../../lib/openapi.js';
import { PaginationQuery, paged, paginationJsonSchema, parsePagination } from '../../lib/pagination.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import { ATTRIBUTION_SCHEMA, serializeAttribution } from './referral-dto.js';
import { referralProgramsService } from './referral-programs.service.js';
import { AppParam, APP_404, MONEY_403, MONEY_ACCESS, P, READ_403, READ_ACCESS, SECURITY, SESSION_401, SESSION_ONLY, TAG, audit, emailsOf, idParam, withEmail } from './referral-route-parts.js';

const AttributionParam = AppParam.extend({ attributionId: z.string().min(1) });
const AttributionList = PaginationQuery.extend({
  status: z.enum(['ACTIVE', 'IN_REVIEW', 'REJECTED', 'EXPIRED']).optional(),
  partnerId: z.string().min(1).optional(),
  programId: z.string().min(1).optional(),
});
const ATTRIBUTION_WITH_EMAIL = withEmail(ATTRIBUTION_SCHEMA, 'refereeEmail', 'The buyer\'s email.');

const Review = z.object({ status: z.enum(['ACTIVE', 'REJECTED']) }).strict();

export async function referralAttributionTenantRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/:id/referrals/attributions',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: [TAG],
        security: SECURITY,
        summary: 'List referral attributions',
        description: `${READ_ACCESS}\n\n\`status=IN_REVIEW\` is the review queue: buyers on a partner's device, and referrals with a chargeback.`,
        params: P(),
        querystring: {
          type: 'object',
          properties: {
            ...paginationJsonSchema,
            status: { type: 'string', enum: ['ACTIVE', 'IN_REVIEW', 'REJECTED', 'EXPIRED'] },
            partnerId: { type: 'string' },
            programId: { type: 'string' },
          },
        },
        response: { 200: okPage(ATTRIBUTION_WITH_EMAIL, 'A page of attributions, newest first.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: APP_404 }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const query = AttributionList.parse(req.query);
      const { take, skip } = parsePagination(query);
      const [items, total] = await referralProgramsService.listAttributions(
        id,
        { status: query.status, partnerId: query.partnerId, programId: query.programId },
        { take, skip },
      );
      const emails = await emailsOf(id, items.map((a) => a.refereeEndUserId));
      const rows = items.map((a) => ({ ...serializeAttribution(a), refereeEmail: emails.get(a.refereeEndUserId) ?? null }));
      return { success: true, data: paged(rows, total, take, skip) };
    },
  );

  app.post(
    '/:id/referrals/attributions/:attributionId/review',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: false },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: [TAG],
        security: SESSION_ONLY,
        summary: 'Approve or reject a referral held for review',
        description:
          `${MONEY_ACCESS}\n\nACTIVE lets its held commission become payable. REJECTED takes back everything it earned, ` +
          'with an adjustment in the ledger, and its later payments earn nothing.',
        params: P({ attributionId: idParam('The attribution id.') }),
        body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACTIVE', 'REJECTED'] } } },
        response: {
          200: ok(ATTRIBUTION_SCHEMA, 'The attribution after the decision.'),
          ...errs({
            400: 'VALIDATION_ERROR.',
            401: SESSION_401,
            403: MONEY_403,
            404: `${APP_404}; or REFERRAL_ATTRIBUTION_NOT_FOUND.`,
            409: 'REFERRAL_ATTRIBUTION_NOT_IN_REVIEW: it is not IN_REVIEW, perhaps already decided.',
          }),
        },
      },
    },
    async (req) => {
      const { id, attributionId } = AttributionParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const { status } = Review.parse(req.body);
      const attribution = await referralProgramsService.reviewAttribution(id, attributionId, status, req.tenantUser!.id);
      audit(req, id, 'app.referral_attribution_reviewed', { attributionId, partnerId: attribution.partnerId, decision: status });
      return { success: true, data: serializeAttribution(attribution) };
    },
  );
}
