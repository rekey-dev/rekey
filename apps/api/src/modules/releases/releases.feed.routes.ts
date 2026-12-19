/**
 * The update feed an installed app reads through electron-updater's generic
 * provider, `/api/v1/releases/feed/`, and the download routes its links and
 * the account download list lead to. docs/releases.md has the client setup.
 */

import type { Release } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RekeyError } from '../../lib/error.js';
import { errs, raw } from '../../lib/openapi.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { DOWNLOAD_TOKEN_TTL_SECONDS, verifyAccountDownloadToken, verifyDownloadToken } from './release-download-token.js';
import {
  allowedRelease,
  downloadLocation,
  latestReleaseFiles,
  licenseForAccountDownload,
  parseFeedFile,
  readerForDownload,
  readerForFeed,
  updateInfo,
} from './release-feed.js';
import { artifactFileName } from './release-schemas.js';

const DOWNLOAD_TOKEN_TTL_MINUTES = DOWNLOAD_TOKEN_TTL_SECONDS / 60;

export const FeedHeaders = z.object({
  'x-rekey-license-key': z.string().min(1).max(256),
  'x-rekey-machine-fingerprint': z.string().min(1).max(256),
});

export const FEED_HEADERS_JSON_SCHEMA = {
  type: 'object',
  required: ['x-rekey-license-key', 'x-rekey-machine-fingerprint'],
  properties: {
    'x-rekey-license-key': { type: 'string', minLength: 1, maxLength: 256, description: 'The raw licence key.' },
    'x-rekey-machine-fingerprint': {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'The fingerprint this machine activated with through POST /licenses/verify.',
    },
  },
} as const;

export const FEED_ERRORS = {
  401:
    'API_KEY_MISSING / API_KEY_INVALID / PUBLISHABLE_KEY_INVALID: the Application key in ' +
    '`Authorization: Bearer` is missing or unknown.',
  403:
    "ORIGIN_NOT_ALLOWED / IP_NOT_ALLOWED: the key's allowlist refuses the caller; or BILLING_DISABLED; or " +
    'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks `billing:read`; or RELEASE_LICENSE_REFUSED: the ' +
    'licence is unknown to this Application, revoked, expired or suspended, this machine has not ' +
    'activated it, or its device is blocked (`details.reason`).',
  429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
} as const;

export function feedCaller(req: FastifyRequest) {
  const headers = FeedHeaders.parse(req.headers);
  return {
    applicationId: req.application!.id,
    licenseKey: headers['x-rekey-license-key'],
    machineFingerprint: headers['x-rekey-machine-fingerprint'],
  };
}

/** Fastify hands path params over decoded; the artefact's name is kept as its URL spells it. */
function namesArtifact(fileName: string, release: Release): boolean {
  try {
    return decodeURIComponent(artifactFileName(release)) === fileName;
  } catch {
    return artifactFileName(release) === fileName;
  }
}

export async function releasesFeedRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireBillingEnabled);
  app.addHook('onRequest', requireScope('billing:read'));

  // The same (application, IP) bucket policy as licence verify.
  const FEED_RATE_LIMIT = licenseRateLimit(60);

  app.get(
    '/feed/:file',
    {
      config: { rateLimit: FEED_RATE_LIMIT },
      schema: {
        tags: ['Public · Releases'],
        summary: 'Read the update info for a channel and platform',
        description:
          'The file electron-updater\'s generic provider asks for: `{channel}.yml` (Windows), ' +
          '`{channel}-mac.yml`, `{channel}-linux.yml` or `{channel}-linux-{arch}.yml`. Returns the version this ' +
          'machine is offered, every architecture of it, as YAML (JSON syntax): the highest semantic version the ' +
          'licence may install, or during a staged rollout the newest version at 100 unless the machine falls ' +
          'inside the rollout. File ' +
          'URLs are relative, lead to the download route and carry a download token valid for ' +
          `${DOWNLOAD_TOKEN_TTL_MINUTES} minutes. The machine must already have activated the licence; ` +
          'reading the feed never takes a seat.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        params: {
          type: 'object',
          properties: { file: { type: 'string', description: 'For example `latest.yml` or `beta-mac.yml`.' } },
          required: ['file'],
        },
        headers: FEED_HEADERS_JSON_SCHEMA,
        response: {
          200: raw('The update info document.', 'text/yaml'),
          ...errs({
            ...FEED_ERRORS,
            400: 'VALIDATION_ERROR: a licence header is missing or too long.',
            404:
              'RELEASE_FEED_NOT_FOUND: the file name is not a feed file; or RELEASE_NOT_FOUND: no version on ' +
              'this channel and platform is offered to this machine, including a machine outside a staged rollout ' +
              'when no version is at 100.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { file } = z.object({ file: z.string() }).parse(req.params);
      const target = parseFeedFile(file);
      if (!target) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_FEED_NOT_FOUND',
          message: `"${file}" is not an update feed file.`,
          fix: 'Request `{channel}.yml`, `{channel}-mac.yml` or `{channel}-linux.yml`.',
        });
      }
      const caller = feedCaller(req);
      const reader = await readerForFeed(caller);
      const files = await latestReleaseFiles(reader.license, target, caller.machineFingerprint);
      if (files.length === 0) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_NOT_FOUND',
          message: `No version on channel "${target.channel}" for ${target.platform}${target.arch ? ` ${target.arch}` : ''} is offered to this machine.`,
          fix:
            'Publish a release for this channel, platform and architecture that this licence may install, or check its ' +
            'entitlement key. A version on a staged rollout is offered only to machines inside it; outside it the ' +
            'newest version at 100 is offered, and nothing when no version is at 100.',
        });
      }
      return reply
        .header('cache-control', 'no-store')
        .type('text/yaml; charset=utf-8')
        .send(updateInfo(reader, files));
    },
  );

  app.get(
    '/feed/download/:token/:fileName',
    {
      config: { rateLimit: FEED_RATE_LIMIT },
      schema: {
        tags: ['Public · Releases'],
        summary: 'Download a release artefact',
        description:
          'The file URLs in the feed lead here. The path carries a download token the feed issued for ' +
          `one release, licence and machine, valid for ${DOWNLOAD_TOKEN_TTL_MINUTES} minutes, so the ` +
          'request needs no licence header. A request carrying `X-Rekey-License-Key` is refused, because ' +
          'electron-updater and Tauri would send it on to the storage host. The licence and machine are checked ' +
          'again as of now. Redirects to a presigned URL valid for five minutes when the artefact is on ' +
          'the configured release storage host, otherwise to the stored URL.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        params: {
          type: 'object',
          properties: {
            token: { type: 'string', description: 'The download token from the feed.' },
            fileName: { type: 'string', description: "The artefact's file name, as the feed gives it." },
          },
          required: ['token', 'fileName'],
        },
        response: {
          302: { description: 'Redirect to the artefact, in `Location`.' },
          ...errs({
            ...FEED_ERRORS,
            400:
              'RELEASE_DOWNLOAD_LICENSE_HEADER: the request carries `X-Rekey-License-Key`, which would ' +
              'follow the redirect to the storage host.',
            404:
              'RELEASE_DOWNLOAD_LINK_INVALID: the download token is forged or expired; or RELEASE_NOT_FOUND: ' +
              'the release is gone, the licence may no longer install it, or `fileName` is not its file.',
          }),
        },
      },
    },
    async (req, reply) => {
      if (req.headers['x-rekey-license-key'] !== undefined) {
        throw new RekeyError({
          statusCode: 400,
          code: 'RELEASE_DOWNLOAD_LICENSE_HEADER',
          message:
            'The download request carries X-Rekey-License-Key. electron-updater and Tauri send request headers ' +
            'on to the storage host when they follow the redirect, so the licence key would leave Rekey.',
          fix:
            'electron-updater: set autoUpdater.autoDownload to false, and before calling autoUpdater.downloadUpdate() ' +
            'set autoUpdater.requestHeaders to { authorization: "Bearer <publishable key>" } alone, with authorization ' +
            'in lowercase. Tauri: pass { headers: { authorization: "Bearer <publishable key>" } } to ' +
            'update.downloadAndInstall(), which replaces the headers the check sent. The download URL carries its own token.',
        });
      }
      const { token, fileName } = z.object({ token: z.string(), fileName: z.string() }).parse(req.params);
      const grant = verifyDownloadToken(token);
      if (!grant) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_DOWNLOAD_LINK_INVALID',
          message: 'This download link is not valid or has expired.',
          fix: `Check for updates again, then download within ${DOWNLOAD_TOKEN_TTL_MINUTES} minutes.`,
        });
      }
      const reader = await readerForDownload(req.application!.id, grant);
      const release = await allowedRelease(reader.license, grant.releaseId);
      if (!release || !namesArtifact(fileName, release)) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_NOT_FOUND',
          message: 'This release is not available to this licence.',
          fix: 'Check for updates again for the current release.',
        });
      }
      return reply.header('cache-control', 'no-store').redirect(await downloadLocation(release), 302);
    },
  );

  app.get(
    '/download/:token/:fileName',
    {
      config: { rateLimit: FEED_RATE_LIMIT },
      schema: {
        tags: ['Public · Releases'],
        summary: "Download an installer from the customer's account",
        description:
          'The download tokens from `GET /api/v1/users/me/releases` lead here. The token names one ' +
          `release and one of the customer's licences and is valid for ${DOWNLOAD_TOKEN_TTL_MINUTES} ` +
          'minutes. The licence is checked again as of now: revoked, expired or suspended is refused. ' +
          'Redirects like the feed download.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        params: {
          type: 'object',
          properties: {
            token: { type: 'string', description: 'The download token from `GET /users/me/releases`.' },
            fileName: { type: 'string', description: "The artefact's file name, as that list gives it." },
          },
          required: ['token', 'fileName'],
        },
        response: {
          302: { description: 'Redirect to the artefact, in `Location`.' },
          ...errs({
            ...FEED_ERRORS,
            404:
              'RELEASE_DOWNLOAD_LINK_INVALID: the download token is forged or expired; or RELEASE_NOT_FOUND: ' +
              'the release is gone, the licence may no longer install it, or `fileName` is not its file.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { token, fileName } = z.object({ token: z.string(), fileName: z.string() }).parse(req.params);
      const grant = verifyAccountDownloadToken(token);
      if (!grant) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_DOWNLOAD_LINK_INVALID',
          message: 'This download link is not valid or has expired.',
          fix: `List the downloads again with GET /api/v1/users/me/releases, then download within ${DOWNLOAD_TOKEN_TTL_MINUTES} minutes.`,
        });
      }
      const license = await licenseForAccountDownload(req.application!.id, grant);
      const release = await allowedRelease(license, grant.releaseId);
      if (!release || !namesArtifact(fileName, release)) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_NOT_FOUND',
          message: 'This release is not available to this licence.',
          fix: 'List the downloads again with GET /api/v1/users/me/releases.',
        });
      }
      return reply.header('cache-control', 'no-store').redirect(await downloadLocation(release), 302);
    },
  );
}
