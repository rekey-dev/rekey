/** The operator's own release bucket, `/api/v1/tenant/applications/:id/release-storage`, and the check that the panel can upload. */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ensureAppAccess } from '../../lib/app-access.js';
import { ok, okFlag, errs } from '../../lib/openapi.js';
import { globalRateLimitMax } from '../../lib/rate-limit.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import {
  RELEASE_STORAGE_BODY_JSON_SCHEMA,
  RELEASE_STORAGE_JSON_SCHEMA,
  RELEASE_UPLOAD_CHECK_JSON_SCHEMA,
  ReleaseStorageInput,
} from './release-storage-schemas.js';
import { letPanelUploadTo } from './release-upload-cors.js';
import { storageNotConfigured, uploadPlaceFor } from './release-uploads.js';
import { releasesService, type ReleaseStorageSummary } from './releases.service.js';
import { APP_404, APP_PARAMS, AppParam, READ_403, READ_ACCESS, SESSION_401, WRITE_403, WRITE_ACCESS } from './releases.tenant.routes.js';

function serializeStorage(storage: ReleaseStorageSummary | null) {
  return storage && { host: storage.host, region: storage.region, updatedAt: storage.updatedAt.toISOString() };
}

export async function tenantReleaseStorageRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.get(
    '/:id/release-storage',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Get the release storage settings',
        description: `${READ_ACCESS} The bucket host and region, or \`null\` when none are set. Credentials are never returned.`,
        params: APP_PARAMS,
        response: { 200: ok(RELEASE_STORAGE_JSON_SCHEMA, 'The settings, or null.'), ...errs({ 401: SESSION_401, 403: READ_403, 404: `${APP_404}.` }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: serializeStorage(await releasesService.getStorage(id)) };
    },
  );

  app.put(
    '/:id/release-storage',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Set the release storage credentials',
        description:
          `${WRITE_ACCESS}\n\nAn S3-compatible key that can read your release bucket. With it, downloads of ` +
          'artefacts on `host` redirect to a presigned URL valid for five minutes, so the bucket can stay ' +
          'private. A key that can also write and delete lets operators upload installers to the bucket ' +
          'through Rekey, which then calls `host` itself: a host that resolves to a private or loopback ' +
          'address is refused when it is used. The key is stored encrypted and never returned. Replaces ' +
          'any previous key.\n\nThe save also sets the bucket\'s CORS rule so the panel can upload to it, and ' +
          'reports in `uploadCors` whether that worked. Rules already on the bucket are kept. A key without permission ' +
          'to change the bucket leaves the rule to you.',
        params: APP_PARAMS,
        body: RELEASE_STORAGE_BODY_JSON_SCHEMA,
        response: {
          200: ok(RELEASE_STORAGE_JSON_SCHEMA, 'The settings, without credentials.'),
          ...errs({ 400: 'VALIDATION_ERROR: a field is invalid.', 401: SESSION_401, 403: WRITE_403, 404: `${APP_404}.` }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = ReleaseStorageInput.parse(req.body);
      const saved = serializeStorage(await releasesService.putStorage(id, input));
      const { uploadCors } = await letPanelUploadTo(`https://${input.host}`, { ...input, tenantChosen: true });
      return { success: true, data: { ...saved, uploadCors } };
    },
  );

  app.post(
    '/:id/release-storage/check-uploads',
    {
      config: {
        access: { scope: 'billing:write' },
        rateLimit: {
          max: globalRateLimitMax(30),
          timeWindow: '1 minute',
          keyGenerator: (req: FastifyRequest) => `release-upload-check:${req.tenantUser?.id ?? req.ip}:${(req.params as { id: string }).id}`,
        },
      },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Check that the panel can upload to the release storage',
        description:
          `${WRITE_ACCESS}\n\nAsks the bucket uploads go to whether it accepts them from the panel, as a browser would, ` +
          'and adds the missing CORS rule with the stored key. Rules already on the bucket are kept.',
        params: APP_PARAMS,
        response: {
          200: ok(RELEASE_UPLOAD_CHECK_JSON_SCHEMA, 'What the bucket answered.'),
          ...errs({
            401: SESSION_401,
            403: WRITE_403,
            404: `${APP_404}.`,
            409: 'RELEASE_STORAGE_NOT_CONFIGURED: there is no managed storage and the Application has no bucket.',
            429: 'RATE_LIMITED: more than 30 checks a minute by this operator for this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const place = await uploadPlaceFor(id);
      if (!place) throw storageNotConfigured();
      return { success: true, data: { storage: place.storage, ...(await letPanelUploadTo(place.base, place.store)) } };
    },
  );

  app.delete(
    '/:id/release-storage',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Remove the release storage credentials',
        description: `${WRITE_ACCESS} Downloads redirect to the stored artefact URLs from then on. Idempotent.`,
        params: APP_PARAMS,
        response: { 200: okFlag('Removed.'), ...errs({ 401: SESSION_401, 403: WRITE_403, 404: `${APP_404}.` }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      await releasesService.deleteStorage(id);
      return { success: true, data: { ok: true } };
    },
  );
}
