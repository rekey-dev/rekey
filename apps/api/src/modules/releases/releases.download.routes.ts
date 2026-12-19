/**
 * `POST /api/v1/releases/downloads`: a download link for a named release,
 * for an app that reads the public manifest and has no electron-updater.
 */

import type { FastifyInstance } from 'fastify';
import { errs, ok } from '../../lib/openapi.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { downloadableReleases, requestedRelease } from './release-download-request.js';
import { downloadGrant } from './release-feed.js';
import { DOWNLOAD_GRANT_JSON_SCHEMA, DOWNLOAD_REQUEST_BODY_JSON_SCHEMA, DownloadRequestInput } from './release-download-schemas.js';
import { decodedFileName } from './release-schemas.js';
import { FEED_ERRORS, feedCaller } from './releases.feed.routes.js';

const LICENCE_HEADERS = ['x-rekey-license-key', 'x-rekey-machine-fingerprint'] as const;

const HEADERS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    'x-rekey-license-key': { type: 'string', maxLength: 256, description: 'The raw licence key. Send it with the fingerprint, or neither.' },
    'x-rekey-machine-fingerprint': {
      type: 'string',
      maxLength: 256,
      description: 'The fingerprint this machine activated with through POST /licenses/verify.',
    },
  },
} as const;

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
          'A named `version` is served whatever its rollout. Who may ask depends on the Application\'s `releaseDownloadAccess`.\n\n' +
          '- `LICENSE` (default): the request must carry `X-Rekey-License-Key` and ' +
          '`X-Rekey-Machine-Fingerprint`, and the licence is checked as the update feed checks it.\n' +
          '- `PUBLIC`: the Application key alone is enough for a release with no entitlement key. A ' +
          'publishable key ships inside the app, so that is anyone.\n\n' +
          'A release with an entitlement key always needs the headers of a licence that holds it. Sending ' +
          'the headers in `PUBLIC` mode applies the licence checks. A draft or withdrawn release is never ' +
          'returned. `url` is a presigned URL valid for five minutes when the artefact is on the configured ' +
          'release storage host, otherwise the stored artefact URL. Fetch it with no Rekey header.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        headers: HEADERS_JSON_SCHEMA,
        body: DOWNLOAD_REQUEST_BODY_JSON_SCHEMA,
        response: {
          200: ok(DOWNLOAD_GRANT_JSON_SCHEMA, 'Where to download the file, and what to check it against.'),
          ...errs({
            ...FEED_ERRORS,
            400: 'VALIDATION_ERROR: a body field is invalid, or one licence header was sent without the other.',
            403:
              `${FEED_ERRORS[403]} Or RELEASE_DOWNLOAD_LICENSE_REQUIRED: the Application is in \`LICENSE\` ` +
              'mode and the request carries no licence headers.',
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
      const licensed = LICENCE_HEADERS.some((name) => req.headers[name] !== undefined);
      const caller = licensed ? feedCaller(req) : null;
      const allowed = await downloadableReleases(req.application!, caller);
      const installId = caller?.machineFingerprint ?? input.installId ?? null;
      const release = await requestedRelease(allowed, input, req.application!.id, installId);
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
