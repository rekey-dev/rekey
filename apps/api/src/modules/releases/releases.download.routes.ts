/**
 * `POST /api/v1/releases/downloads`: a download link for a named release,
 * for an app that reads the public manifest and has no electron-updater.
 */

import type { FastifyInstance } from 'fastify';
import { errs, ok } from '../../lib/openapi.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { ACCESS_HEADERS_JSON_SCHEMA, releaseAccessFor, releasesAllowedTo } from './release-access.js';
import { requestedRelease } from './release-download-request.js';
import { downloadGrant } from './release-feed.js';
import { DOWNLOAD_GRANT_JSON_SCHEMA, DOWNLOAD_REQUEST_BODY_JSON_SCHEMA, DownloadRequestInput } from './release-download-schemas.js';
import { decodedFileName } from './release-schemas.js';
import { FEED_ERRORS } from './releases.feed.routes.js';

export async function releasesDownloadRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireBillingEnabled);
  app.addHook('onRequest', requireScope('billing:read'));

  app.post(
    '/downloads',
    {
      // The same (application, IP) bucket policy as the feed.
      config: { rateLimit: licenseRateLimit(60) },
      schema: {
        tags: ['Public · Releases'],
        summary: 'Request a download link for a release',
        description:
          'Names one file by channel, platform and architecture, and optionally format and version. With no ' +
          '`version` the answer is the version this install is offered: the newest published one, or during a ' +
          'staged rollout the newest fully rolled out one unless the install falls inside the rollout. The ' +
          'install is the machine fingerprint when licence headers are sent, else `installId`, else nobody. ' +
          'A named `version` is served whatever its rollout. Who may ask is chosen per Application:\n\n' +
          '- Licence: `X-Rekey-License-Key` and `X-Rekey-Machine-Fingerprint` for a machine that activated the ' +
          'licence. Always accepted; the install is the fingerprint.\n' +
          '- Account: `X-Rekey-User-Token` when `releaseAccountAccess` is on. A gated release needs an ' +
          "entitlement of the same key on the account's plan.\n" +
          '- Public: the Application key alone when `releaseDownloadAccess` is `PUBLIC`, for releases with no ' +
          'entitlement key. A publishable key ships inside the app, so that is anyone.\n\n' +
          'A draft or withdrawn release is never returned. `url` is a presigned URL valid for five minutes when ' +
          'the artefact is on the configured release storage host, otherwise the stored artefact URL. Fetch it ' +
          'with no Rekey header.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        headers: ACCESS_HEADERS_JSON_SCHEMA,
        body: DOWNLOAD_REQUEST_BODY_JSON_SCHEMA,
        response: {
          200: ok(DOWNLOAD_GRANT_JSON_SCHEMA, 'Where to download the file, and what to check it against.'),
          ...errs({
            ...FEED_ERRORS,
            400: 'VALIDATION_ERROR: a body field is invalid, or one licence header was sent without the other.',
            404: 'RELEASE_NOT_FOUND: no published release matches that the caller may download.',
            409:
              'RELEASE_DOWNLOAD_FORMAT_REQUIRED: the version has several files for that architecture; ' +
              '`details.formats` lists them.',
          }),
        },
      },
    },
    async (req, reply) => {
      const input = DownloadRequestInput.parse(req.body);
      const access = await releaseAccessFor(req, reply, req.application!);
      const installId = access.kind === 'licence' ? access.installId : (input.installId ?? access.installId);
      const release = await requestedRelease(releasesAllowedTo(access), input, req.application!.id, installId);
      const { url, expiresAt } = await downloadGrant(release);
      reply.header('cache-control', 'no-store');
      return {
        success: true,
        data: {
          url,
          expiresAt: expiresAt?.toISOString() ?? null,
          fileName: decodedFileName(release),
          size: Number(release.size),
          sha512: release.sha512,
          signature: release.signature,
          version: release.version,
        },
      };
    },
  );
}
