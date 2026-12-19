/**
 * End-user MFA routes.
 *
 * setup → confirm → (sign-in challenges fire from now on)
 *
 * The sign-in MFA challenge is NOT here, sign-in lives in `modules/auth`. An
 * enrolled user gets an `mfaChallengeToken` instead of a session, exchanged at
 * `POST /api/v1/auth/mfa-verify`. So no session exists until the second factor
 * passes.
 *
 * `POST /mfa/challenge` in this module is a different thing: it sits behind
 * `requireUserSession`, so it is step-up for an already-signed-in user, and
 * cannot complete a sign-in.
 */

import type { FastifyInstance } from 'fastify';
import type { Application } from '@prisma/client';
import { z } from 'zod';
import { AuthConfigSchema } from '@rekey.dev/shared-types';
import { mfaService } from './mfa.service.js';
import { RekeyError } from '../../lib/error.js';
import { mfaCodeReusedError } from '../../lib/mfa-replay.js';
import { requirePublishableOrSecretKey, requireScopeByMethod } from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { authRateLimit } from '../../lib/rate-limit.js';
import { ok, okFlag, errs } from '../../lib/openapi.js';
import { CREDENTIAL_BODY_LIMIT } from '../../lib/body-limits.js';
import { assertVerifiedForCredential } from '../auth/user-lifecycle.js';
import { safeText } from '../../lib/branding.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';

const CodeBody = z.object({ code: z.string().min(1).max(64) });

/**
 * Errors from `requirePublishableOrSecretKey` + the scope (`auth:read` for
 * GET, `auth:write` otherwise) + `requireUserSession`, every route in this
 * module runs all three as `onRequest` hooks.
 */
const USER_SESSION_ERRORS = {
  401:
    'API_KEY_MISSING: no `Authorization: Bearer` header; or API_KEY_INVALID: the secret ' +
    'key is unknown, revoked, or expired; or PUBLISHABLE_KEY_INVALID: the publishable key ' +
    'is unknown or was rotated out; or USER_TOKEN_MISSING: no `X-Rekey-User-Token` header; ' +
    'or USER_TOKEN_INVALID: the user token is invalid, expired, or wrongly signed; or ' +
    'USER_TOKEN_WRONG_APPLICATION: the token was issued by a different Application; or ' +
    'IMPERSONATION_SESSION_ENDED: the impersonation session behind this token has ended.',
  403:
    'IP_NOT_ALLOWED: caller IP is outside the secret key\'s IP allowlist; or ' +
    'ORIGIN_NOT_ALLOWED: the browser `Origin` is outside the publishable key\'s CORS ' +
    'allowlist; or API_KEY_SCOPE_INSUFFICIENT: the secret key lacks the scope the method needs (`auth:read` for GET, `auth:write` for every other method).',
  429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.',
} as const;

/**
 * Added on every mutating route (all but GET /status) by the module's
 * `preHandler` hook, `refuseWhileImpersonating`.
 */
const IMPERSONATION_DESC =
  "IMPERSONATION_ACTION_FORBIDDEN: an impersonated session cannot change this account's " +
  'two-factor settings.';

/** End-user MFA is gated by the Application's `authConfig.mfa` policy. */
function mfaPolicy(application: Application): 'off' | 'optional' | 'required' {
  return AuthConfigSchema.parse(application.authConfig).mfa;
}
function assertMfaEnabled(application: Application): void {
  if (mfaPolicy(application) === 'off') {
    throw new RekeyError({
      statusCode: 403,
      code: 'MFA_NOT_ENABLED',
      message: 'Two-factor authentication is not enabled for this Application.',
      fix: 'An operator can enable it in the panel: your product → Settings → Sign-in methods → Two-factor authentication (set to Optional or Required).',
    });
  }
}

/** The name a customer sees on the entry in their authenticator app: the one the portal header shows. */
function authenticatorIssuer(application: Application): string {
  const branding = (application.portalBranding ?? {}) as Record<string, unknown>;
  return safeText(branding.displayName, 80) ?? safeText(application.name, 80) ?? 'Rekey';
}

export async function mfaRoutes(app: FastifyInstance): Promise<void> {
  // Accepts the publishable key, like `POST /auth/mfa-verify` (the sign-in MFA
  // challenge) already does. `requireUserSession` is the authorizer for every
  // route here, each one acts only on `req.endUser`. Secret-only enrollment
  // meant a browser-only app could be *challenged* for MFA it could never
  // *enroll*, and `authConfig.mfa='required'` hard-stopped those users.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  // Reading your own MFA status needs `auth:read`; enrolling or removing a
  // factor needs `auth:write`.
  app.addHook('onRequest', requireScopeByMethod({ read: 'auth:read', write: 'auth:write' }));
  app.addHook('onRequest', requireUserSession);
  // Every mutating route here rebinds or removes the user's second factor, and
  // the effect outlives the 5-minute impersonation token permanently, an
  // operator could point the victim's MFA at their own authenticator and the
  // victim would see only "my 2FA changed". `/status` stays readable; it is the
  // question a support session is actually asking.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET') return;
    await refuseWhileImpersonating("change this account's two-factor settings")(req, reply);
  });

  app.get(
    '/status',
    {
      config: { allowWithoutMfaEnrollment: true },
      schema: {
        tags: ['Public · MFA'],
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        summary: 'MFA status for the current user',
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                enabled: { type: 'boolean' },
                remainingBackupCodes: {
                  type: 'integer',
                  nullable: true,
                  description: 'Null when MFA is not enabled.',
                },
                policy: {
                  type: 'string',
                  enum: ['off', 'optional', 'required'],
                  description: "The Application's `authConfig.mfa` policy.",
                },
              },
              required: ['enabled', 'remainingBackupCodes', 'policy'],
            },
            'MFA status for the current user.',
          ),
          ...errs(USER_SESSION_ERRORS),
        },
      },
    },
    async (req) => ({
      success: true,
      data: { ...(await mfaService.status(req.endUser!.id)), policy: mfaPolicy(req.application!) },
    }),
  );

  app.post(
    '/setup',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // Rate-limited like the other code-bearing routes here: once a factor is
      // enrolled this accepts a `code`, so it becomes a guessing surface.
      config: { rateLimit: authRateLimit(10), allowWithoutMfaEnrollment: true },
      // `code` is optional (first-time setup sends none), so a browser caller
      // may POST no body. Same normalisation as /disable, see the note there
      // for why declaring `schema.body` alone would 400 every existing SDK.
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) req.body = {};
      },
      schema: {
        tags: ['Public · MFA'],
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        summary: 'Mint a new TOTP secret + 10 backup codes (one-time-show). Not enrolled until /setup-confirm.',
        description:
          'When MFA is **already enrolled**, browser callers (publishable key) must send ' +
          '`code`, a current TOTP or an unused backup code. Re-running setup resets ' +
          'enrollment, so without that guard a stolen access token could rebind the second ' +
          'factor to an authenticator the attacker controls, which is the same outcome ' +
          '/mfa/disable refuses. First-time setup requires nothing, and server-side callers ' +
          'using a secret key are never required to (their backend is the gate).',
        body: {
          type: 'object',
          properties: { code: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                otpauthUrl: { type: 'string', description: 'otpauth:// URI, render as a QR code.' },
                backupCodes: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Plaintext one-time backup codes. Shown exactly ONCE, only their SHA-256 ' +
                    'hashes are stored, so they cannot be recovered later.',
                },
                warning: { type: 'string' },
              },
              required: ['otpauthUrl', 'backupCodes', 'warning'],
            },
            'A new TOTP secret + 10 backup codes. Not enrolled until POST /setup-confirm.',
          ),
          ...errs({
            ...USER_SESSION_ERRORS,
            401: `${USER_SESSION_ERRORS[401]}; or MFA_CODE_INVALID: re-enrolling from a browser over an existing enrollment requires a current TOTP or backup code; or MFA_CODE_REUSED: the TOTP code was already accepted, wait for the next one.`,
            403: `${USER_SESSION_ERRORS[403]}; or MFA_NOT_ENABLED: this Application's authConfig.mfa policy is "off"; or EMAIL_NOT_VERIFIED: this account has not confirmed its email address, so it cannot enrol MFA yet; or ${IMPERSONATION_DESC}`,
          }),
        },
      },
    },
    async (req, reply) => {
      assertMfaEnabled(req.application!);
      assertVerifiedForCredential(req.endUser!, 'turn on two-factor authentication');
      // Only for a browser caller, and only over a COMPLETED enrollment,
      // matching `mfaService.disable`'s posture field for field. `verify`
      // returns false for `enrolledAt: null`, so demanding a code
      // unconditionally would make restarting an abandoned enrollment
      // impossible.
      if (req.authKind === 'publishable' && (await mfaService.isEnrolled(req.endUser!.id))) {
        const body = (req.body ?? {}) as { code?: unknown };
        const outcome =
          typeof body.code === 'string'
            ? await mfaService.check({ endUserId: req.endUser!.id, code: body.code })
            : 'invalid';
        if (outcome === 'reused') throw mfaCodeReusedError('step-up');
        if (outcome !== 'accepted') {
          // Same code + message shape as /disable: clients already switch on
          // MFA_CODE_INVALID, and this is the same demand for the same reason.
          throw new RekeyError({
            statusCode: 401,
            code: 'MFA_CODE_INVALID',
            message:
              'Re-enrolling MFA from a browser requires a current authenticator or backup code.',
            fix: 'Send `code` with a current 6-digit TOTP or an unused backup code. Server-side callers using a secret key are not required to.',
          });
        }
      }
      const result = await mfaService.setup({
        endUser: { ...req.endUser!, passwordHash: null } as never,
        issuer: authenticatorIssuer(req.application!),
      });
      return reply.status(201).send({
        success: true,
        data: {
          otpauthUrl: result.otpauthUrl,
          backupCodes: result.backupCodes,
          warning:
            'Show backupCodes ONCE. Only SHA-256 hashes are stored, so they cannot be recovered.',
        },
      });
    },
  );

  app.post(
    '/setup-confirm',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // Code-guessing surface, tight HTTP cap layered on top of the Redis
      // per-credential limiter (which fails open when Redis is down).
      config: { rateLimit: authRateLimit(10), allowWithoutMfaEnrollment: true },
      schema: {
        tags: ['Public · MFA'],
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        summary: 'Confirm MFA enrollment by entering the current 6-digit code',
        body: {
          type: 'object',
          required: ['code'],
          properties: { code: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        response: {
          200: okFlag('MFA is now enrolled. A confirmation notification was also dispatched.'),
          ...errs({
            400: 'MFA_NOT_INITIATED: call POST /mfa/setup before /mfa/setup-confirm.',
            ...USER_SESSION_ERRORS,
            403: `${USER_SESSION_ERRORS[403]}; or ${IMPERSONATION_DESC}`,
            422:
              'MFA_CODE_INVALID: the TOTP code did not verify; or MFA_CODE_REUSED: the code was already accepted, wait for the next one.',
          }),
        },
      },
    },
    async (req) => {
      const body = CodeBody.parse(req.body);
      assertVerifiedForCredential(req.endUser!, 'turn on two-factor authentication');
      const result = await mfaService.confirm({
        endUserId: req.endUser!.id,
        code: body.code,
        application: req.application!,
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/challenge',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // Code-guessing surface, tight HTTP cap layered on top of the Redis
      // per-credential limiter (which fails open when Redis is down).
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · MFA'],
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        summary: 'Verify a TOTP or backup code (step-up auth). Returns { ok: bool }.',
        description:
          'Every code is single-use: a backup code is consumed on success, and a TOTP code is refused (`ok: false`) once it, or a later code, has been accepted for this user.',
        body: {
          type: 'object',
          required: ['code'],
          properties: { code: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        response: {
          // Not okFlag(): unlike the other routes here, a wrong code is a
          // normal 200 `{ok: false}`, not an error, okFlag()'s `ok` is
          // pinned to the literal `true`.
          200: ok(
            {
              type: 'object',
              properties: { ok: { type: 'boolean' } },
              required: ['ok'],
            },
            'Whether the code verified. Backup codes are single-use, consumed on success.',
          ),
          ...errs({
            ...USER_SESSION_ERRORS,
            403: `${USER_SESSION_ERRORS[403]}; or ${IMPERSONATION_DESC}`,
            429: `${USER_SESSION_ERRORS[429]}; or MFA_TOO_MANY_ATTEMPTS: too many recent failed attempts for this user (separate, tighter limiter than the general RATE_LIMITED cap).`,
          }),
        },
      },
    },
    async (req) => {
      const body = CodeBody.parse(req.body);
      const ok = await mfaService.verify({
        endUserId: req.endUser!.id,
        code: body.code,
      });
      return { success: true, data: { ok } };
    },
  );

  app.post(
    '/backup-codes',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(5) },
      schema: {
        tags: ['Public · MFA'],
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        summary: 'Replace the backup codes with 10 new ones (one-time-show). Needs a current authenticator code.',
        description:
          'Every earlier backup code stops working. `code` must be the 6-digit code the authenticator app ' +
          'shows now: a backup code is refused, and so is a missing code, for secret-key callers too, so a ' +
          'stolen session alone cannot mint codes. Counted against the MFA lockout.',
        body: {
          type: 'object',
          required: ['code'],
          properties: { code: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                backupCodes: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Plaintext one-time backup codes. Shown exactly ONCE: only their hashes are stored.',
                },
              },
              required: ['backupCodes'],
            },
            'The new backup codes.',
          ),
          ...errs({
            ...USER_SESSION_ERRORS,
            401: `${USER_SESSION_ERRORS[401]}; or MFA_CODE_INVALID: \`code\` is not the authenticator's current code (a backup code is refused here); or MFA_CODE_REUSED: that code was already accepted, wait for the next one.`,
            403: `${USER_SESSION_ERRORS[403]}; or MFA_NOT_ENABLED: this Application's authConfig.mfa policy is "off"; or ${IMPERSONATION_DESC}`,
            409: 'MFA_NOT_ENROLLED: this account has no confirmed authenticator.',
            429: `${USER_SESSION_ERRORS[429]}; or MFA_TOO_MANY_ATTEMPTS: too many recent wrong codes for this user.`,
          }),
        },
      },
    },
    async (req, reply) => {
      assertMfaEnabled(req.application!);
      const body = CodeBody.parse(req.body);
      const backupCodes = await mfaService.regenerateBackupCodes({ endUserId: req.endUser!.id, code: body.code });
      const { ip, userAgent } = requestContext(req);
      void recordSecurityEvent({
        type: 'user.backup_codes_replaced',
        actorType: 'end_user',
        actorId: req.endUser!.id,
        tenantId: req.application!.tenantId,
        applicationId: req.application!.id,
        ip,
        userAgent,
      });
      return reply.status(201).send({ success: true, data: { backupCodes } });
    },
  );

  app.post(
    '/disable',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      // `code` is optional, so a caller with nothing to send may POST with no
      // body at all, which is exactly what `disableMfa(accessToken)` in
      // @rekey.dev/node does (it passes `undefined`, so the transport sets neither
      // Content-Type nor body). Declaring `schema.body` makes Fastify validate
      // `undefined` against `{type:'object'}` and answer 400 "body must be
      // object", which would have broken every published 1.0.0 SDK caller.
      // Normalising here keeps the schema (and therefore the /docs entry for
      // `code`) while still accepting the bodyless shape.
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) req.body = {};
      },
      schema: {
        tags: ['Public · MFA'],
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        summary: 'Disable MFA for the current user',
        description:
          'Browser callers (publishable key) must send `code`, a current TOTP or an unused backup code. ' +
          'Server-side callers using an Application secret key are not required to, preserving the original contract.',
        body: {
          type: 'object',
          properties: { code: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { disabled: { type: 'boolean', enum: [true] } },
              required: ['disabled'],
            },
            'MFA disabled.',
          ),
          ...errs({
            ...USER_SESSION_ERRORS,
            401: `${USER_SESSION_ERRORS[401]}; or MFA_CODE_INVALID: browser callers must send a current TOTP or backup code to disable an enrolled factor; or MFA_CODE_REUSED: the TOTP code was already accepted, wait for the next one.`,
            403: `${USER_SESSION_ERRORS[403]}; or ${IMPERSONATION_DESC}`,
          }),
        },
      },
    },
    async (req) => {
      const body = (req.body ?? {}) as { code?: unknown };
      await mfaService.disable({
        endUserId: req.endUser!.id,
        application: req.application!,
        requireCode: req.authKind === 'publishable',
        ...(typeof body.code === 'string' ? { code: body.code } : {}),
      });
      return { success: true, data: { disabled: true } };
    },
  );
}
