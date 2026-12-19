/** `PUT /api/v1/tenant/applications/:id/release-storage-limit`: one Application's share of the managed release storage. */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { ok, errs } from '../../lib/openapi.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import { setApplicationStorageLimit } from './release-storage-limits.js';

const LimitInput = z.object({ maxBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() }).strict();

const LIMIT_JSON_SCHEMA = {
  type: 'object',
  required: ['maxBytes'],
  properties: {
    maxBytes: {
      type: 'integer',
      nullable: true,
      minimum: 0,
      description: "The most this Application may hold in the managed release storage, in bytes. `null` removes the limit, leaving the deployment's ceiling.",
    },
  },
} as const;

export async function tenantReleaseStorageLimitRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.put(
    '/:id/release-storage-limit',
    {
      config: { access: { scope: 'billing:write' } },
      // The limit divides the workspace's storage between Applications, so it is not for an operator
      // whose access is to one Application: they could raise their own share.
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      // Before the schema runs: Fastify's validator coerces, so `"5"` would be stored as 5 and `""` would clear the limit.
      preValidation: async (req) => {
        req.body = LimitInput.parse(req.body);
      },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: "Set an Application's release storage limit",
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\nThe most this Application may hold in the ' +
          "deployment's managed release storage, so one Application cannot use the whole workspace's " +
          "storage. The limit in force is the lower of this and the deployment's ceiling for any one " +
          'Application; `GET /release-overview` shows both. Nothing is deleted when the limit is below what ' +
          'the Application already holds: new uploads are refused with `RELEASE_STORAGE_QUOTA_EXCEEDED` ' +
          'until releases are deleted or the limit is raised. `null` removes the limit.',
        params: { type: 'object', properties: { id: { type: 'string', description: 'The Application id.' } }, required: ['id'] },
        body: LIMIT_JSON_SCHEMA,
        response: {
          200: ok(LIMIT_JSON_SCHEMA, 'The limit after the change.'),
          ...errs({
            400:
              'VALIDATION_ERROR: `maxBytes` is not a JSON whole number of bytes, zero or more, or null. A string ' +
              'or a boolean is refused, never converted.',
            401:
              'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: the token ' +
              'is invalid, expired, or the operator account no longer exists.',
            403:
              'TENANT_ROLE_INSUFFICIENT: the operator is a MEMBER; or TENANT_MEMBERSHIP_REVOKED: the operator ' +
              'is no longer a member of this workspace; or OPERATOR_TOKEN_NOT_ACCEPTED: the request used a ' +
              'personal access token, and the limit is set from a signed-in session.',
            404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const { maxBytes } = req.body as z.infer<typeof LimitInput>;
      const before = await setApplicationStorageLimit(id, maxBytes);
      if (before !== maxBytes) {
        void recordSecurityEvent({
          type: 'app.settings_updated',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: id,
          ...requestContext(req),
          metadata: { releaseStorageLimitBytes: { from: before, to: maxBytes } },
        });
      }
      return { success: true, data: { maxBytes } };
    },
  );
}
