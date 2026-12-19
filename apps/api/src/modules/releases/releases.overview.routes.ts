/**
 * The release overview of one Application, `GET /:id/release-overview`, and
 * of several at once, `GET /release-overviews?ids=`, which counts the
 * workspace's storage once for all of them.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { RekeyError } from '../../lib/error.js';
import { ok, errs } from '../../lib/openapi.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import { managedReleaseStorage } from './managed-release-storage.js';
import { RELEASE_OVERVIEW_JSON_SCHEMA } from './release-overview-schema.js';
import { managedBytesByApplication } from './release-storage-limits.js';
import { releasesService } from './releases.service.js';

const MOST_OVERVIEWS = 25;

const SESSION_401 =
  'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
  'the token is invalid, expired, or the operator account no longer exists.';
const READ_403 =
  'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
  'SCOPE_INSUFFICIENT: the membership does not hold the `billing:read` scope.';
const MEMBER_NOTE =
  '`storage.workspaceLimitBytes` and `storage.workspaceRemainingBytes` are workspace-wide, so they are ' +
  'returned to an OWNER or ADMIN only, as on `GET /tenant/workspace/limits`. Every reader gets ' +
  '`remainingBytes` and `binding`.';

const seesWorkspace = (req: FastifyRequest) => req.tenantRole === 'OWNER' || req.tenantRole === 'ADMIN';

const IdsQuery = z.object({
  ids: z
    .string()
    .transform((ids) => [...new Set(ids.split(',').filter((id) => id !== ''))])
    .pipe(z.array(z.string()).min(1).max(MOST_OVERVIEWS)),
});

export async function tenantReleaseOverviewRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.get(
    '/:id/release-overview',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Get the release overview',
        description:
          'Requires **read** access to this Application. The newest published version on each channel and ' +
          'platform, the number of drafts, where uploads go, how much managed storage is used against the ' +
          `limits of the Application and its workspace, and the public copies of the manifest.\n\n${MEMBER_NOTE}`,
        params: { type: 'object', properties: { id: { type: 'string', description: 'The Application id.' } }, required: ['id'] },
        response: {
          200: ok(RELEASE_OVERVIEW_JSON_SCHEMA, 'The overview.'),
          ...errs({ 401: SESSION_401, 403: READ_403, 404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.' }),
        },
      },
    },
    async (req) => {
      const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await releasesService.overview(id, { seesWorkspace: seesWorkspace(req) }) };
    },
  );

  app.get(
    '/release-overviews',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Get the release overviews of several Applications',
        description:
          `The release overview of up to ${MOST_OVERVIEWS} Applications of the workspace, in the order asked. ` +
          'An Application the caller may not read, or that is not in the workspace, comes back with `overview` ' +
          `null and the \`error\` its own overview would have answered.\n\n${MEMBER_NOTE}`,
        querystring: {
          type: 'object',
          required: ['ids'],
          properties: { ids: { type: 'string', description: `Application ids, comma separated, at most ${MOST_OVERVIEWS}.` } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              required: ['items'],
              properties: {
                items: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['applicationId', 'overview', 'error'],
                    properties: {
                      applicationId: { type: 'string' },
                      overview: { ...RELEASE_OVERVIEW_JSON_SCHEMA, nullable: true },
                      error: {
                        type: 'object',
                        nullable: true,
                        required: ['code', 'statusCode'],
                        properties: { code: { type: 'string' }, statusCode: { type: 'integer' } },
                      },
                    },
                  },
                },
              },
            },
            'One entry per Application asked for.',
          ),
          ...errs({
            400: `VALIDATION_ERROR: \`ids\` is missing, empty, or names more than ${MOST_OVERVIEWS} Applications.`,
            401: SESSION_401,
            403: READ_403,
          }),
        },
      },
    },
    async (req) => {
      const { ids } = IdsQuery.parse(req.query);
      const viewer = {
        seesWorkspace: seesWorkspace(req),
        ...(managedReleaseStorage() && { workspaceUsage: await managedBytesByApplication(req.tenantId!) }),
      };
      const items = [];
      for (const applicationId of ids) {
        try {
          await ensureAppAccess(req, applicationId, 'read');
          items.push({ applicationId, overview: await releasesService.overview(applicationId, viewer), error: null });
        } catch (err) {
          if (!(err instanceof RekeyError) || (err.statusCode !== 403 && err.statusCode !== 404)) throw err;
          items.push({ applicationId, overview: null, error: { code: err.code, statusCode: err.statusCode } });
        }
      }
      return { success: true, data: { items } };
    },
  );
}
