/**
 * The operator's list of machines that started a free trial without an account.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, okPage, ref } from '../../lib/openapi.js';
import { PaginationQuery, paged, paginationJsonSchema, parsePagination } from '../../lib/pagination.js';
import { requireTenantSession } from '../../middleware/tenant-session.js';
import { listLicenseTrials } from './license-trials.service.js';

const AppParams = z.object({ id: z.string().min(1) });

export async function tenantLicenseTrialRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.get(
    '/:id/license-trials',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }],
        summary: 'List the machines that started a free trial without an account',
        description:
          'Requires **read** access to this Application. Newest first, ended trials included. A machine ' +
          'appears once: it gets one trial per product. Trials are not licences, so they hold no seat and ' +
          'are in no licence list or sales figure.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('LicenseTrial'), "A page of the Application's machine trials."),
          ...errs({
            400: 'VALIDATION_ERROR: a query parameter is out of range.',
            401:
              'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
              'the token is invalid, expired, or the operator account no longer exists.',
            403:
              'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
              "TENANT_ROLE_INSUFFICIENT / APP_ACCESS_DENIED: the operator's grant on this Application " +
              'does not allow this.',
            404: 'APPLICATION_NOT_FOUND: no such Application in this workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParams.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await listLicenseTrials(id, { take, skip });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );
}
