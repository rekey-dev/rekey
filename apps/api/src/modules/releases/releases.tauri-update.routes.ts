/**
 * The endpoint Tauri's updater plugin checks, `/api/v1/releases/tauri/`. It
 * offers the version the electron-updater feed would offer this machine, and
 * its file links lead to the same download route. docs/releases.md has the
 * `tauri.conf.json` setup.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RekeyError } from '../../lib/error.js';
import { errs } from '../../lib/openapi.js';
import { linkOrigin } from '../../lib/public-api-origin.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { ACCESS_HEADERS_JSON_SCHEMA, downloadTokenFor, releaseAccessFor, releasesAllowedTo } from './release-access.js';
import { DOWNLOAD_TOKEN_TTL_SECONDS } from './release-download-token.js';
import { latestReleaseFiles, minimumVersionFor } from './release-feed.js';
import { artifactFileName, Channel, Version } from './release-schemas.js';
import { tauriPlatforms, tauriTarget, tauriUpdate } from './release-tauri-update.js';
import { compareVersions } from './release-version-order.js';
import { FEED_ERRORS } from './releases.feed.routes.js';

const FEED_DOWNLOAD_PATH = '/api/v1/releases/feed/download';

const TauriUpdateParams = z.object({
  channel: Channel,
  target: z.string(),
  arch: z.string(),
  currentVersion: Version,
});

const PLATFORM_ENTRY_JSON_SCHEMA = {
  type: 'object',
  required: ['signature', 'url'],
  properties: {
    signature: { type: 'string', description: 'The text of the `.sig` file the Tauri bundler wrote for this file.' },
    url: { type: 'string', description: `Absolute download link, valid for ${DOWNLOAD_TOKEN_TTL_SECONDS / 60} minutes.` },
  },
} as const;

const TAURI_UPDATE_JSON_SCHEMA = {
  description: 'A newer version, in the shape Tauri reads, with no success envelope.',
  type: 'object',
  required: ['version', 'pub_date', 'platforms', 'minimumVersion'],
  properties: {
    version: { type: 'string' },
    notes: { type: 'string' },
    pub_date: { type: 'string', format: 'date-time' },
    platforms: {
      type: 'object',
      description:
        'Keyed `{os}-{arch}` and `{os}-{arch}-{installer}`, such as `windows-x86_64` and `windows-x86_64-msi`.',
      additionalProperties: PLATFORM_ENTRY_JSON_SCHEMA,
    },
    minimumVersion: {
      type: 'string',
      nullable: true,
      description: 'An install below this version must update. Tauri ignores it; read it from `update.rawJson`.',
    },
  },
} as const;

export async function releasesTauriUpdateRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireBillingEnabled);
  app.addHook('onRequest', requireScope('billing:read'));

  app.get(
    '/tauri/:channel/:target/:arch/:currentVersion',
    {
      // The same (application, IP) bucket policy as the feed.
      config: { rateLimit: licenseRateLimit(60) },
      schema: {
        tags: ['Public · Releases'],
        summary: "Check for an update with Tauri's updater plugin",
        description:
          'The endpoint for `plugins.updater.endpoints` in `tauri.conf.json`: ' +
          '`/api/v1/releases/tauri/{channel}/{{target}}/{{arch}}/{{current_version}}`. Offers the version the ' +
          'update feed offers this install: the highest semantic version the caller may install, or during a ' +
          'staged rollout the newest version at 100 unless the install falls inside the rollout. Answers 204 when ' +
          'that version is not above `currentVersion`, when nothing is on offer, or when the version has no ' +
          'signed updater bundle for this OS and architecture: Tauri refuses an unsigned update, so a file with ' +
          'no `signature` is never offered. The caller is a licence on a machine that activated it, a signed-in ' +
          'account when account access is on, or anyone with the Application key when downloads are public; see ' +
          'POST /releases/downloads. Checking never takes a seat. Send `X-Rekey-Install-Id` with account or ' +
          'public access so staged rollouts place the install.',
        security: [{ publishableKey: [] }, { apiKey: [] }],
        params: {
          type: 'object',
          required: ['channel', 'target', 'arch', 'currentVersion'],
          properties: {
            channel: { type: 'string', description: 'For example `latest` or `beta`.' },
            target: { type: 'string', description: "Tauri's `{{target}}`: `windows`, `darwin` or `linux`." },
            arch: { type: 'string', description: "Tauri's `{{arch}}`: `x86_64`, `aarch64`, `i686` or `armv7`." },
            currentVersion: { type: 'string', description: "Tauri's `{{current_version}}`." },
          },
        },
        headers: ACCESS_HEADERS_JSON_SCHEMA,
        response: {
          200: TAURI_UPDATE_JSON_SCHEMA,
          204: { description: 'No update for this install.' },
          ...errs({
            ...FEED_ERRORS,
            400: 'VALIDATION_ERROR: one licence header was sent without the other, or the channel or `currentVersion` is malformed.',
            404: 'RELEASE_TAURI_TARGET_UNKNOWN: the OS or architecture is not one Rekey publishes releases for.',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = TauriUpdateParams.parse(req.params);
      const target = tauriTarget(params.target, params.arch);
      if (!target) {
        throw new RekeyError({
          statusCode: 404,
          code: 'RELEASE_TAURI_TARGET_UNKNOWN',
          message: `"${params.target}-${params.arch}" is not an OS and architecture Rekey publishes releases for.`,
          fix: 'Use `{{target}}` and `{{arch}}` in the endpoint URL as Tauri writes them: windows, darwin or linux, and x86_64, aarch64, i686 or armv7.',
        });
      }
      const access = await releaseAccessFor(req, reply, req.application!);
      const allowed = releasesAllowedTo(access);
      const files = await latestReleaseFiles(allowed, { channel: params.channel, platform: target.platform }, access.installId);
      reply.header('cache-control', 'no-store');
      const offered = files[0]?.version;
      if (offered === undefined || compareVersions(offered, params.currentVersion) <= 0) return reply.code(204).send();

      const origin = linkOrigin(req);
      const platforms = tauriPlatforms(files, target, (release) => {
        const token = downloadTokenFor(access, release.id);
        return `${origin}${FEED_DOWNLOAD_PATH}/${token}/${artifactFileName(release)}`;
      });
      if (Object.keys(platforms).length === 0) return reply.code(204).send();
      const floor = await minimumVersionFor(allowed, { channel: params.channel, platform: target.platform }, offered);
      return tauriUpdate(files, platforms, floor);
    },
  );
}
