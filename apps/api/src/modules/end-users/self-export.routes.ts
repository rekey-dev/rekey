import type { FastifyInstance } from 'fastify';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { errs, ok, type JsonSchema } from '../../lib/openapi.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import {
  SELF_EXPORTS_PER_HOUR,
  SELF_EXPORT_EVENT,
  assertSelfExportAllowed,
  buildSelfExport,
} from './self-export.service.js';

const text: JsonSchema = { type: 'string' };
const textOrNull: JsonSchema = { type: 'string', nullable: true };
const date: JsonSchema = { type: 'string', format: 'date-time' };
const dateOrNull: JsonSchema = { type: 'string', format: 'date-time', nullable: true };
const plan = { ...record({ slug: text, name: text }), nullable: true };

function record(properties: Record<string, JsonSchema>): JsonSchema {
  return { type: 'object', properties, required: Object.keys(properties) };
}
function rows(properties: Record<string, JsonSchema>): JsonSchema {
  return { type: 'array', items: record(properties) };
}

const SelfExport = record({
  exportVersion: { type: 'integer' },
  exportedAt: date,
  notes: { type: 'array', items: text },
  account: record({
    id: text,
    email: text,
    emailVerified: { type: 'boolean' },
    role: text,
    metadata: { type: 'object', additionalProperties: true, nullable: true },
    profile: { type: 'object', additionalProperties: true, nullable: true },
    lastSignedInAt: dateOrNull,
    createdAt: date,
    updatedAt: date,
  }),
  sessions: rows({
    id: text,
    userAgent: textOrNull,
    ip: textOrNull,
    clientPlatform: textOrNull,
    clientOs: textOrNull,
    clientBrowser: textOrNull,
    clientAppVersion: textOrNull,
    country: textOrNull,
    createdAt: date,
    expiresAt: date,
    revokedAt: dateOrNull,
  }),
  devices: rows({
    id: text,
    fingerprint: text,
    label: textOrNull,
    status: text,
    firstSeenAt: date,
    lastSeenAt: date,
    lastSeenIp: textOrNull,
    releasedAt: dateOrNull,
  }),
  licenses: rows({
    id: text,
    kind: text,
    status: text,
    keyPrefix: { type: 'string', description: 'The start of the key. The key itself is not included.' },
    seatsAllowed: { type: 'integer', nullable: true },
    expiresAt: dateOrNull,
    revokedAt: dateOrNull,
    createdAt: date,
    plan,
    activations: rows({
      id: text,
      machineFingerprint: text,
      label: textOrNull,
      appVersion: textOrNull,
      os: textOrNull,
      firstSeenAt: date,
      lastSeenAt: date,
      releasedAt: dateOrNull,
    }),
  }),
  subscriptions: rows({
    id: text,
    status: text,
    provider: textOrNull,
    currentPeriodEnd: dateOrNull,
    cancelAt: dateOrNull,
    canceledAt: dateOrNull,
    createdAt: date,
    plan,
    price: {
      ...record({ amount: { type: 'integer', description: 'In minor units of `currency`.' }, currency: text }),
      nullable: true,
    },
  }),
  payments: rows({
    id: text,
    subscriptionId: textOrNull,
    amount: { type: 'integer', description: 'In minor units of `currency`.' },
    currency: text,
    status: text,
    description: textOrNull,
    createdAt: date,
  }),
  organizations: rows({ id: text, name: text, slug: text, role: text, joinedAt: date }),
});

/** `GET /api/v1/users/me/export`: the signed-in end user's own copy of their data. */
export async function selfExportRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireScope('auth:read'));
  app.addHook('onRequest', requireScope('billing:read'));
  app.addHook('onRequest', requireUserSession);

  app.get(
    '/export',
    {
      preHandler: refuseWhileImpersonating("download a copy of this account's data"),
      schema: {
        tags: ['Public · Auth'],
        summary: "Download the current end-user's own data",
        description:
          'The profile, sessions, devices, licences, subscriptions, payments and organization memberships of ' +
          'the end user the X-Rekey-User-Token JWT names. No password, token or full licence key is included. ' +
          `At most ${SELF_EXPORTS_PER_HOUR} an hour for each person. Recorded in the security log as ` +
          '`end_user.data_exported`. An operator can export more, such as the credit ledger and usage, with ' +
          'GET /api/v1/tenant/applications/{id}/end-users/{euid}/export.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(SelfExport, "The end user's own data."),
          ...errs({
            401:
              'API_KEY_MISSING, API_KEY_INVALID or PUBLISHABLE_KEY_INVALID: the Application key is missing or ' +
              'wrong; or USER_TOKEN_MISSING, USER_TOKEN_INVALID or USER_TOKEN_WRONG_APPLICATION: the user token is.',
            403:
              'IMPERSONATION_ACTION_FORBIDDEN: the session is an operator impersonating the user; or ' +
              'MFA_ENROLLMENT_REQUIRED: the Application requires two-factor and the user has not set it up; or ' +
              'API_KEY_SCOPE_INSUFFICIENT: a secret key lacks `auth:read` or `billing:read`; or ' +
              'IP_NOT_ALLOWED / ORIGIN_NOT_ALLOWED: the caller is outside the allowlist of the key.',
            404: 'END_USER_NOT_FOUND: the end-user behind this session no longer exists.',
            410: 'END_USER_ERASED: this end-user was erased.',
            429: `RATE_LIMITED: ${SELF_EXPORTS_PER_HOUR} downloads were made within the hour. Honour \`Retry-After\`.`,
          }),
        },
      },
    },
    async (req, reply) => {
      const application = req.application!;
      const endUserId = req.endUser!.id;
      await assertSelfExportAllowed(application.id, endUserId);
      await recordSecurityEvent({
        type: SELF_EXPORT_EVENT,
        actorType: 'end_user',
        actorId: endUserId,
        tenantId: application.tenantId,
        applicationId: application.id,
        ...requestContext(req),
      });
      const data = await buildSelfExport(application.id, endUserId);
      return reply.header('Cache-Control', 'no-store').send({ success: true, data });
    },
  );
}
