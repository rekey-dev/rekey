/**
 * The public update documents, `/api/v1/releases/manifest/`. No key: an app
 * checks for an update before it has a licence to send, and the documents
 * hold version numbers and changelogs, never a download link.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RekeyError } from '../../lib/error.js';
import { errs, raw } from '../../lib/openapi.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { releaseDocuments } from './release-documents.js';
import { CHANNEL, RELEASE_PLATFORMS } from './release-schemas.js';

const Params = z.object({
  applicationId: z.string().min(1).max(64),
  channel: z.string().max(32).regex(CHANNEL),
  platform: z.enum(RELEASE_PLATFORMS),
  file: z.enum(['latest.yml', 'changelog.yml']),
});

/** Keyed on the address alone: no key names an Application here, and one per Application would let a caller open a bucket per id. */
export function manifestRateLimitKey(req: FastifyRequest): string {
  return `release-manifest:${req.ip}`;
}

/** One answer for every miss, so it says nothing about which Applications exist or have billing on. */
function manifestNotFound(): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'RELEASE_MANIFEST_NOT_FOUND',
    message: 'There is no published release to describe at this address.',
    fix:
      'Request /api/v1/releases/manifest/{applicationId}/{channel}/{platform}/latest.yml or changelog.yml, with ' +
      `platform one of ${RELEASE_PLATFORMS.join(', ')}, for an Application that has billing enabled and a published ` +
      'release with no entitlement key on that channel and platform.',
  });
}

export async function releasesManifestRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/:applicationId/:channel/:platform/:file',
    {
      config: { rateLimit: { ...licenseRateLimit(60), keyGenerator: manifestRateLimitKey } },
      schema: {
        tags: ['Public · Releases'],
        security: [],
        summary: 'Read the public update manifest or changelog',
        description:
          '`latest.yml` names the newest published version on a channel and platform: its date, the ' +
          '`minimumVersion` an installed app must be on to skip updating (the highest any published ' +
          'release there sets), and each file with its architecture, format, name, size and SHA-512. `changelog.yml` lists the newest 100 published versions with their ' +
          'dates and notes, newest first. Neither holds a download link, and a release with an entitlement ' +
          'key is in neither. Both are JSON, which is valid YAML, signed with the key sets at ' +
          '`/.well-known/license-file-keys.json`: `sig.ed25519` and `sig.mlDsa65` are over the RFC 8785 ' +
          'encoding of the document without `sig`. `issuedAt` is when it was signed, and can be up to 5 ' +
          'minutes old when served. No authentication; cacheable for 5 minutes. The rate limit is not ' +
          'applied to a request whose client address cannot be established. See docs/releases.md.',
        params: {
          type: 'object',
          required: ['applicationId', 'channel', 'platform', 'file'],
          properties: {
            applicationId: { type: 'string', description: 'The Application id.' },
            channel: { type: 'string', description: 'For example `latest` or `beta`.' },
            // No `enum` on these two: schema validation would answer 400 where every other miss answers 404.
            platform: { type: 'string', description: `One of ${RELEASE_PLATFORMS.join(', ')}.` },
            file: { type: 'string', description: '`latest.yml` or `changelog.yml`.' },
          },
        },
        response: {
          200: raw('The signed document.', 'text/yaml'),
          ...errs({
            404:
              'RELEASE_MANIFEST_NOT_FOUND: nothing to describe. The same answer for an unknown or disabled ' +
              'Application, one with billing off, an unknown channel, platform or file name, and a channel ' +
              'and platform with no published release that has no entitlement key.',
            429:
              'RATE_LIMITED: more than 60 requests a minute from this address, when the address can be ' +
              'established. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = Params.safeParse(req.params);
      if (!params.success) throw manifestNotFound();
      const documents = await releaseDocuments(params.data);
      if (!documents) throw manifestNotFound();
      return reply
        .header('cache-control', 'public, max-age=300')
        .type('text/yaml; charset=utf-8')
        .send(params.data.file === 'latest.yml' ? documents.manifest : documents.changelog);
    },
  );
}
