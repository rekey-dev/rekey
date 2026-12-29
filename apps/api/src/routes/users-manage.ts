/**
 * The writes a customer's backend makes to one end-user with a secret key:
 * PATCH and DELETE /api/v1/users/:id, and POST .../ban, .../unban and
 * .../sessions/revoke.
 *
 * Registered inside `usersRoutes`, whose hooks authenticate the secret key.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requestContext } from '../lib/security-events.js';
import { ok, errs, ref } from '../lib/openapi.js';
import { requireScope } from '../middleware/api-key-auth.js';
import { authService } from '../modules/auth/auth.service.js';
import { BAN_REASON_MAX, endUserBansService } from '../modules/end-user-bans/end-user-bans.service.js';
import {
  deleteEndUserFromServer,
  eraseEndUserFromServer,
  revokeSessionsFromServer,
  updateEndUserFromServer,
  type SecretKeyActor,
} from '../modules/end-users/server-user-management.service.js';

const EDIT_SCOPE = 'auth:write';
/** Bans, forced sign-outs and deletes. */
const REMOVE_ACCESS_SCOPE = 'users:manage';

const Params = z.object({ id: z.string().min(1) });
const PARAMS_SCHEMA = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } as const;

const PatchBody = z
  .object({
    role: z.string().min(1).max(40).optional(),
    metadata: z.union([z.record(z.unknown()), z.null()]).optional(),
    emailVerified: z.boolean().optional(),
  })
  .strict();

const KEY_ERRORS = {
  401: 'API_KEY_MISSING / API_KEY_INVALID: the secret key is missing, unknown, revoked, or expired (a publishable key is refused here).',
  403: "IP_NOT_ALLOWED: the caller's IP is outside the key's allowlist; or API_KEY_SCOPE_INSUFFICIENT: the key lacks the scope this route needs (`auth:write` to edit; the elevated `users:manage`, which `*` does not include, to ban, unban, sign out or delete).",
  404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
} as const;
const ERASED = 'END_USER_ERASED: the account was erased (GDPR); only a tombstone remains.';

function secretKeyActorOf(req: FastifyRequest): SecretKeyActor {
  return {
    apiKeyId: req.apiKey!.id,
    tenantId: req.application!.tenantId,
    via: 'secret_key',
    ...requestContext(req),
  };
}

export async function usersManageRoutes(app: FastifyInstance): Promise<void> {
  app.patch(
    '/:id',
    {
      onRequest: requireScope(EDIT_SCOPE),
      schema: {
        tags: ['Public · Auth'],
        summary: "Change an end-user's role, metadata or verified flag (server-side)",
        description:
          'Send only what changes. `metadata` replaces the stored object, and `null` clears it. The email and ' +
          'the password cannot be changed here, and any other field is refused. For profile answers use ' +
          'PATCH /users/:id/profile. Emits `user.updated` with `via: "server"` when something changed. Secret key only.',
        security: [{ apiKey: [] }],
        params: PARAMS_SCHEMA,
        body: {
          type: 'object',
          properties: {
            role: { type: 'string', minLength: 1, maxLength: 40, description: 'A role defined for this Application.' },
            metadata: { type: 'object', nullable: true, additionalProperties: true },
            emailVerified: { type: 'boolean' },
          },
        },
        response: {
          200: ok(ref('EndUser'), 'The end-user after the change.'),
          ...errs({
            400:
              'VALIDATION_ERROR: a field failed validation or cannot be changed here; or METADATA_TOO_LARGE: `metadata` ' +
              'exceeds the size limit; or END_USER_ROLE_UNKNOWN: `role` is not defined for this Application.',
            ...KEY_ERRORS,
            410: ERASED,
          }),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      const patch = PatchBody.parse(req.body ?? {});
      const data = await updateEndUserFromServer({ applicationId: req.application!.id, endUserId: id, patch });
      return { success: true, data };
    },
  );

  app.post(
    '/:id/ban',
    {
      onRequest: requireScope(REMOVE_ACCESS_SCOPE),
      schema: {
        tags: ['Public · Auth'],
        summary: 'Ban an end-user (server-side)',
        description:
          'The same ban an operator places in the panel. Ends every session, OAuth/MCP grant and outstanding ' +
          'sign-in link now. Until it is lifted, sign-in and existing session tokens answer `403 END_USER_BANNED` ' +
          'and licence keys the user holds (not org-pooled ones) verify as `suspended`. Subscriptions keep billing; ' +
          'cancel them separately. Only operators ever see the `reason`. Banning a banned user keeps the original ' +
          'ban and answers `alreadyBanned: true`. Secret key only.',
        security: [{ apiKey: [] }],
        params: PARAMS_SCHEMA,
        body: {
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: 'string', description: `1 to ${BAN_REASON_MAX} characters after trimming.` } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                user: ref('EndUser'),
                alreadyBanned: { type: 'boolean' },
                sessionsRevoked: { type: 'integer' },
              },
              required: ['user', 'alreadyBanned', 'sessionsRevoked'],
            },
            'The banned end-user.',
          ),
          ...errs({
            400:
              'BAN_REASON_INVALID: `reason` is empty after trimming or longer than 500 characters; or ' +
              'VALIDATION_ERROR: `reason` is missing.',
            ...KEY_ERRORS,
            410: ERASED,
          }),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      const { reason } = z.object({ reason: z.string() }).parse(req.body ?? {});
      const applicationId = req.application!.id;
      const { alreadyBanned, sessionsRevoked } = await endUserBansService.ban({
        applicationId,
        endUserId: id,
        reason,
        actor: secretKeyActorOf(req),
      });
      const user = await authService.getByIdForServer(applicationId, id);
      return { success: true, data: { user, alreadyBanned, sessionsRevoked } };
    },
  );

  app.post(
    '/:id/unban',
    {
      onRequest: requireScope(REMOVE_ACCESS_SCOPE),
      schema: {
        tags: ['Public · Auth'],
        summary: "Lift an end-user's ban (server-side)",
        description:
          'Lifts a ban whether a secret key or an operator placed it. The end-user can sign in again; sessions the ' +
          'ban ended stay ended. Idempotent: `wasBanned` is false when there was no ban to lift. Secret key only.',
        security: [{ apiKey: [] }],
        params: PARAMS_SCHEMA,
        response: {
          200: ok(
            {
              type: 'object',
              properties: { user: ref('EndUser'), wasBanned: { type: 'boolean' } },
              required: ['user', 'wasBanned'],
            },
            'The end-user, no longer banned.',
          ),
          ...errs({ ...KEY_ERRORS, 410: ERASED }),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      const applicationId = req.application!.id;
      const { wasBanned } = await endUserBansService.unban({
        applicationId,
        endUserId: id,
        actor: secretKeyActorOf(req),
      });
      const user = await authService.getByIdForServer(applicationId, id);
      return { success: true, data: { user, wasBanned } };
    },
  );

  app.post(
    '/:id/sessions/revoke',
    {
      onRequest: requireScope(REMOVE_ACCESS_SCOPE),
      schema: {
        tags: ['Public · Auth'],
        summary: 'Sign an end-user out everywhere (server-side)',
        description:
          'Ends every session. Rekey refuses the access tokens already issued on their next use; an app that ' +
          'verifies tokens offline accepts them until they expire. The user can sign in again at once, and their ' +
          'devices keep their slots. Secret key only.',
        security: [{ apiKey: [] }],
        params: PARAMS_SCHEMA,
        response: {
          200: ok(
            {
              type: 'object',
              properties: { revoked: { type: 'integer', description: 'Sessions ended by this call.' } },
              required: ['revoked'],
            },
            'How many sessions ended.',
          ),
          ...errs(KEY_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      const revoked = await revokeSessionsFromServer({
        applicationId: req.application!.id,
        endUserId: id,
        actor: secretKeyActorOf(req),
      });
      return { success: true, data: { revoked } };
    },
  );

  app.delete(
    '/:id',
    {
      onRequest: requireScope(REMOVE_ACCESS_SCOPE),
      schema: {
        tags: ['Public · Auth'],
        summary: 'Delete an end-user, or GDPR-erase them with ?erasure=true (server-side)',
        description:
          'A plain delete cannot be undone and removes every row that belongs to the end-user, payments, ' +
          'subscriptions, licences and credits included. It first cancels live subscriptions at the payment ' +
          'provider and is refused if the provider will not. `?erasure=true` is the one for a data-subject request: ' +
          'it removes the personal data, keeps the financial records anonymised, and does not wait on the provider. ' +
          'Emits `user.deleted` or `user.erased`. Secret key only.',
        security: [{ apiKey: [] }],
        params: PARAMS_SCHEMA,
        querystring: {
          type: 'object',
          properties: {
            erasure: {
              type: 'string',
              enum: ['true', 'false'],
              description: '"true" erases (tombstone, financial records kept) instead of deleting.',
            },
          },
        },
        response: {
          200: ok(
            {
              oneOf: [
                {
                  type: 'object',
                  description: 'Plain delete.',
                  properties: { removed: { type: 'boolean', enum: [true] } },
                  required: ['removed'],
                },
                {
                  type: 'object',
                  description: 'Erasure (`?erasure=true`).',
                  properties: {
                    erased: { type: 'boolean', enum: [true] },
                    erasedAt: { type: 'string', format: 'date-time' },
                    alreadyErased: { type: 'boolean', description: 'True when a repeat found the tombstone.' },
                  },
                  required: ['erased', 'erasedAt', 'alreadyErased'],
                },
              ],
            },
            'Confirmation. Shape depends on `?erasure`.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `erasure` is not "true" or "false".',
            ...KEY_ERRORS,
            502: 'PROVIDER_CANCEL_FAILED: a plain delete is refused when the payment provider will not cancel a live subscription. Nothing was deleted.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      const { erasure } = z.object({ erasure: z.enum(['true', 'false']).optional() }).parse(req.query);
      const args = { application: req.application!, endUserId: id, actor: secretKeyActorOf(req), log: req.log };
      if (erasure === 'true') return { success: true, data: await eraseEndUserFromServer(args) };
      await deleteEndUserFromServer(args);
      return { success: true, data: { removed: true } };
    },
  );
}
