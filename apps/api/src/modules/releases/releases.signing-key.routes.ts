/**
 * `/api/v1/tenant/applications/:id/release-signing-key`: the public key every
 * release file must be signed with before it is published. Session-only: a
 * personal access token that could change the key could also sign a build
 * for it, which is what the key is there to stop.
 */

import type { FastifyInstance } from 'fastify';
import type { ReleaseSigningKey } from '@prisma/client';
import { z } from 'zod';
import { ensureAppAccess } from '../../lib/app-access.js';
import { RekeyError } from '../../lib/error.js';
import { ok, okFlag, errs } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import { minisignKeyLine, parseMinisignPublicKey } from './release-signature-check.js';
import { WRITE_403 } from './releases.tenant.routes.js';

const AppParam = z.object({ id: z.string().min(1) });
const SigningKeyInput = z.object({ format: z.literal('MINISIGN'), publicKey: z.string().min(1).max(4096) }).strict();

const APP_PARAMS = {
  type: 'object',
  properties: { id: { type: 'string', description: 'The Application id.' } },
  required: ['id'],
} as const;

const SIGNING_KEY_JSON_SCHEMA = {
  type: 'object',
  nullable: true,
  required: ['format', 'publicKey', 'keyId', 'updatedAt'],
  properties: {
    format: { type: 'string', enum: ['MINISIGN'] },
    publicKey: { type: 'string', description: 'The key line, minisign `RW...` base64.' },
    keyId: { type: 'string', description: 'The key id in hex, as `minisign -V` prints it.' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

const SIGNING_KEY_BODY_JSON_SCHEMA = {
  type: 'object',
  required: ['format', 'publicKey'],
  properties: {
    format: { type: 'string', enum: ['MINISIGN'], description: 'The key format. Only minisign, the format of the Tauri updater.' },
    publicKey: {
      type: 'string',
      maxLength: 4096,
      description:
        'The minisign public key: the `RW...` line, the whole `.pub` file, or the base64 of that file as ' +
        "Tauri's `plugins.updater.pubkey` holds it.",
    },
  },
} as const;

const SESSION_401 =
  'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
  'the token is invalid, expired, or the operator account no longer exists.';
const SESSION_ONLY_403 = `${WRITE_403} Or OPERATOR_TOKEN_NOT_ACCEPTED: the request used a personal access token; the signing key is set from a signed-in session.`;
const APP_404 = 'APPLICATION_NOT_FOUND: no application with that id in this workspace.';

function serializeKey(key: ReleaseSigningKey | null) {
  if (!key) return null;
  return {
    format: key.format,
    publicKey: key.publicKey,
    keyId: keyIdOf(key.publicKey),
    updatedAt: key.updatedAt.toISOString(),
  };
}

/** Minisign prints the key id as the little-endian number it is. */
function keyIdOf(publicKey: string): string | null {
  const parsed = parseMinisignPublicKey(publicKey);
  return parsed ? Buffer.from(parsed.keyId).reverse().toString('hex').toUpperCase() : null;
}

export async function tenantReleaseSigningKeyRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);

  app.get(
    '/:id/release-signing-key',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Get the release signing key',
        description:
          'Requires **read** access to this Application, from a signed-in session. The public key release ' +
          'files are checked against before they are published, or `null` when none is set.',
        params: APP_PARAMS,
        response: { 200: ok(SIGNING_KEY_JSON_SCHEMA, 'The key, or null.'), ...errs({ 401: SESSION_401, 403: SESSION_ONLY_403, 404: APP_404 }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: serializeKey(await prisma.releaseSigningKey.findUnique({ where: { applicationId: id } })) };
    },
  );

  app.put(
    '/:id/release-signing-key',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Set the release signing key',
        description:
          'Requires **billing-write** access to this Application, from a signed-in session; a personal access ' +
          'token is refused. While a key is set, a version, or a file, is published only when every file ' +
          'being published has a `signature` that verifies against it: a prehashed minisign signature (`ED`, ' +
          'the default) over a file uploaded through Rekey, or a legacy one (`Ed`) attached before the upload ' +
          'check read a file of at most 64 MiB. A file registered by address cannot be checked, so it cannot ' +
          'be published while a key is set. Files already published are not touched. Replaces any previous key.',
        params: APP_PARAMS,
        body: SIGNING_KEY_BODY_JSON_SCHEMA,
        response: {
          200: ok(SIGNING_KEY_JSON_SCHEMA, 'The key.'),
          ...errs({
            400: 'VALIDATION_ERROR: a field is missing; or RELEASE_SIGNING_KEY_INVALID: `publicKey` is not a minisign Ed25519 public key.',
            401: SESSION_401,
            403: SESSION_ONLY_403,
            404: APP_404,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const input = SigningKeyInput.parse(req.body);
      const publicKey = minisignKeyLine(input.publicKey);
      if (!publicKey) {
        throw new RekeyError({
          statusCode: 400,
          code: 'RELEASE_SIGNING_KEY_INVALID',
          message: 'That is not a minisign public key.',
          fix: "Paste the `RW...` line of the `.pub` file minisign or `tauri signer generate` wrote, the whole file, or Tauri's `plugins.updater.pubkey` value.",
        });
      }
      const before = await prisma.releaseSigningKey.findUnique({ where: { applicationId: id } });
      const key = await prisma.releaseSigningKey.upsert({
        where: { applicationId: id },
        create: { applicationId: id, format: input.format, publicKey },
        update: { format: input.format, publicKey },
      });
      if (before?.publicKey !== publicKey) {
        void recordSecurityEvent({
          type: 'app.settings_updated',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: id,
          ...requestContext(req),
          metadata: { releaseSigningKey: { from: before && keyIdOf(before.publicKey), to: keyIdOf(publicKey) } },
        });
      }
      return { success: true, data: serializeKey(key) };
    },
  );

  app.delete(
    '/:id/release-signing-key',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Releases'],
        security: [{ tenantSession: [] }],
        summary: 'Remove the release signing key',
        description:
          'Requires **billing-write** access to this Application, from a signed-in session. Publishing stops ' +
          'checking signatures. Idempotent.',
        params: APP_PARAMS,
        response: { 200: okFlag('Removed.'), ...errs({ 401: SESSION_401, 403: SESSION_ONLY_403, 404: APP_404 }) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const removed = await prisma.releaseSigningKey.deleteMany({ where: { applicationId: id } });
      if (removed.count > 0) {
        void recordSecurityEvent({
          type: 'app.settings_updated',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: id,
          ...requestContext(req),
          metadata: { releaseSigningKey: { removed: true } },
        });
      }
      return { success: true, data: { ok: true } };
    },
  );
}
