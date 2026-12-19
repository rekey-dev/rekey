/**
 * GET /.well-known/license-file-keys.json, the deployment's public keys for
 * offline licence files. Unauthenticated: vendors fetch it once to compile
 * the keys into their app, and it holds only public key material. Rotated key
 * sets stay listed so files signed before a rotation keep verifying.
 */

import type { FastifyInstance } from 'fastify';
import { listLicenseFilePublicKeySets } from '../lib/license-file-keys.js';
import { errs, ref } from '../lib/openapi.js';

export async function licenseFileKeysRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/.well-known/license-file-keys.json',
    {
      schema: {
        tags: ['Public · Licenses'],
        security: [],
        summary: 'Public keys that sign offline licence files',
        description:
          'Every key set that has signed licence files on this deployment, newest first; the ' +
          'first signs new files. A key set is an Ed25519 key and an ML-DSA-65 key sharing a ' +
          '`kid`, each a raw public key in base64url. Embed them in the app and match on the ' +
          "file's `kid`. No authentication; cacheable for 5 minutes.",
        response: {
          200: {
            type: 'object',
            properties: { keys: { type: 'array', items: ref('LicenseFileKeySet') } },
            required: ['keys'],
          },
          ...errs({ 429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.' }),
        },
      },
    },
    async (_req, reply) => {
      reply.header('cache-control', 'public, max-age=300');
      return { keys: await listLicenseFilePublicKeySets() };
    },
  );
}
