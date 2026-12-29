/**
 * Operator routes for licence batches, under
 * /api/v1/tenant/applications/:id/licenses/batch.
 *
 * A batch is many licences issued to one holder in one request, each with its
 * own key: a reseller's order, or a site licence handed out key by key. The
 * keys come back once, in the response. The licences share a `batchId`, which
 * `GET /:id/licenses?batchId=` lists them by and the revoke route below ends
 * them by.
 */

import type { FastifyInstance } from 'fastify';
import type { LicenseKind } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { ok, errs, ref } from '../../lib/openapi.js';
import { ensureAppAccess } from '../../lib/app-access.js';
import { assertMetadataWithinLimit } from '../../lib/metadata-limit.js';
import { positiveBoundedInt } from '../../lib/bounded-int.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import { applicationsService } from '../applications/applications.service.js';
import { licensesService } from './licenses.service.js';

/** The most licences one request issues. A larger order is several requests. */
export const LICENSE_BATCH_MAX = 500;

const TENANT_ERRORS = {
  401:
    'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
    'the token is invalid, expired, or the operator account no longer exists.',
  403:
    'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
    "TENANT_ROLE_INSUFFICIENT / APP_ACCESS_DENIED: the operator's grant on this Application " +
    'does not allow this.',
} as const;

const AppParam = z.object({ id: z.string().min(1) });
const BatchParams = AppParam.extend({ batchId: z.string().min(1).max(64) });

const BatchBody = z.object({
  endUserId: z.string().min(1),
  kind: z.enum(['PERPETUAL', 'TIMED', 'SEATS']),
  count: z.number().int().min(1).max(LICENSE_BATCH_MAX),
  label: z.string().trim().min(1).max(120).optional(),
  planId: z.string().optional(),
  expiresAt: z.string().datetime().optional(),
  seatsAllowed: positiveBoundedInt().optional(),
  metadata: z.record(z.unknown()).optional(),
});

export async function tenantLicenseBatchRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.post(
    '/:id/licenses/batch',
    {
      // A retried request would otherwise mint a second set of keys nobody saw.
      config: { access: { scope: 'billing:write' }, idempotency: true, operatorToken: true },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Issue many licenses to one holder',
        description:
          'Requires **write** access to this Application.\n\n' +
          `Issues \`count\` licenses (1 to ${LICENSE_BATCH_MAX}) to one end-user, each with its own key, for a ` +
          "reseller's order or a site license handed out key by key. Every raw key is in " +
          '`data.licenses[].rawKey`, shown ONCE. The licenses share `data.batchId`: list them with ' +
          '`GET /:id/licenses?batchId=`, end them together with `POST /:id/licenses/batch/:batchId/revoke`. ' +
          'Send an `Idempotency-Key` header so a retry does not issue a second set.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['endUserId', 'kind', 'count'],
          properties: {
            endUserId: { type: 'string', minLength: 1, description: 'The holder: the reseller or the buying company.' },
            kind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'] },
            count: { type: 'integer', minimum: 1, maximum: LICENSE_BATCH_MAX },
            label: { type: 'string', minLength: 1, maxLength: 120, description: 'Your name for the batch, e.g. "Acme reseller, March".' },
            planId: { type: 'string' },
            expiresAt: { type: 'string', format: 'date-time' },
            seatsAllowed: { type: 'integer', minimum: 1, maximum: 2147483647, description: 'Seats on EACH license.' },
            metadata: { type: 'object', additionalProperties: true },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                batchId: { type: 'string' },
                label: { type: 'string', nullable: true },
                licenses: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { license: ref('License'), rawKey: { type: 'string', description: 'Shown exactly once.' } },
                    required: ['license', 'rawKey'],
                  },
                },
                warning: { type: 'string' },
              },
              required: ['batchId', 'label', 'licenses', 'warning'],
            },
            'The issued licenses, each with its raw key (shown once).',
          ),
          ...errs({
            400:
              'LICENSE_EXPIRES_AT_REQUIRED: a TIMED license is missing `expiresAt`; or ' +
              'LICENSE_SEATS_REQUIRED: a SEATS license is missing a valid `seatsAllowed`; or ' +
              'METADATA_TOO_LARGE: `metadata` exceeds the 16KB limit; or ' +
              `VALIDATION_ERROR: a field failed validation (\`count\` is 1 to ${LICENSE_BATCH_MAX}).`,
            401: TENANT_ERRORS[401],
            403: TENANT_ERRORS[403],
            404: 'END_USER_NOT_FOUND: `endUserId` does not belong to this Application; or APPLICATION_NOT_FOUND.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = BatchBody.parse(req.body);
      if (body.metadata !== undefined) assertMetadataWithinLimit(body.metadata);
      const endUser = await prisma.endUser.findUnique({ where: { id: body.endUserId } });
      if (!endUser || endUser.applicationId !== id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `EndUser "${body.endUserId}" not found in this Application.`,
          fix: 'Verify the user id and that they signed up under this Application.',
        });
      }
      const application = await applicationsService.get(id, { tenantId: req.tenantId! });
      const { batchId, issued } = await licensesService.issueBatch({
        application,
        endUser,
        kind: body.kind as LicenseKind,
        count: body.count,
        label: body.label,
        planId: body.planId,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
        seatsAllowed: body.seatsAllowed,
        metadata: body.metadata,
      });
      return reply.status(201).send({
        success: true,
        data: {
          batchId,
          label: body.label ?? null,
          licenses: issued,
          warning: 'Store every rawKey now. They are shown exactly once and cannot be recovered.',
        },
      });
    },
  );

  app.post(
    '/:id/licenses/batch/:batchId/revoke',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Revoke every license of a batch',
        description:
          'Requires **write** access to this Application. Revokes the licenses of the batch that are ' +
          'still active; ones already revoked are left as they are, so calling it twice is safe.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, batchId: { type: 'string' } },
          required: ['id', 'batchId'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                batchId: { type: 'string' },
                revoked: { type: 'integer', description: 'Licenses this call revoked.' },
                total: { type: 'integer', description: 'Licenses in the batch.' },
              },
              required: ['batchId', 'revoked', 'total'],
            },
            'How many licenses were revoked.',
          ),
          ...errs({
            401: TENANT_ERRORS[401],
            403: TENANT_ERRORS[403],
            404: 'LICENSE_BATCH_NOT_FOUND: no batch with that id on this Application; or APPLICATION_NOT_FOUND.',
          }),
        },
      },
    },
    async (req) => {
      const { id, batchId } = BatchParams.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const result = await licensesService.revokeBatch(id, batchId);
      return { success: true, data: { batchId, ...result } };
    },
  );
}
