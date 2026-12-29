import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ClientHintSchema, CLIENT_PLATFORMS, DeviceBindingRequestSchema, type ClientHint } from '@rekey.dev/shared-types';
import { requestClient, type ClientContext } from '../../lib/client-platform.js';
import { websiteClaim, type WebsiteClaim } from '../../lib/website-caller.js';
import { authService } from './auth.service.js';
import {
  requirePublishableOrSecretKey,
  requireScope,
  requireScopeByMethod,
} from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { assertStepUp } from '../../lib/step-up.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { mfaService } from '../mfa/mfa.service.js';
import { env } from '../../config/env.js';
import {
  DEFAULT_SIGN_UP_KEY_MAX,
  authRateLimit,
  passkeyStartRateLimit,
  signUpRateLimit,
} from '../../lib/rate-limit.js';
import type { SecurityEventType } from '@rekey.dev/shared-types';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { accountCredentialRoutes, emailChangeConfirmRoutes } from './account-credential.routes.js';
import { ok, okPage, okFlag, errs, ref, type JsonSchema } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { CREDENTIAL_BODY_LIMIT, SIGN_UP_BODY_LIMIT, WEBAUTHN_BODY_LIMIT } from '../../lib/body-limits.js';
import { startEmailCodeSignIn, verifyEmailCodeSignIn } from './email-code-sign-in.js';
import { assertVerifiedForCredential } from './user-lifecycle.js';

// ---------------------------------------------------------------------------
// Shared error fragments
//
// Every route in `authRoutes` (the public-bootstrap plugin) sits behind
// `requirePublishableOrSecretKey` + `requireScope('auth:write')`. Every route
// in `authenticatedAuthRoutes` sits behind the key hook, `auth:read` for GET or
// `auth:write` for the rest (`requireScopeByMethod`), PLUS `requireUserSession`
//, see middleware/api-key-auth.ts and middleware/user-session.ts for the
// exact throws these hooks produce.
// ---------------------------------------------------------------------------

const BOOTSTRAP_401 =
  'API_KEY_MISSING: no `Authorization: Bearer` header; or API_KEY_INVALID: the secret key ' +
  'is unknown, revoked, or expired; or PUBLISHABLE_KEY_INVALID: the publishable key is ' +
  "unknown or has rotated out of its grace window.";
const BOOTSTRAP_403 =
  "IP_NOT_ALLOWED: a secret-key caller's IP is outside the Application's `ipAllowlist`; or " +
  "ORIGIN_NOT_ALLOWED: a publishable-key caller's `Origin` is outside `corsOrigins`; or " +
  'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks the `auth:write` scope.';
const RATE_LIMITED = 'RATE_LIMITED: too many requests for this window. Honour the `Retry-After` header.';

/** Shared by every route in the public-bootstrap plugin (`authRoutes`). */
const BOOTSTRAP_ERRORS = { 401: BOOTSTRAP_401, 403: BOOTSTRAP_403, 429: RATE_LIMITED } as const;

/** The three routes that mail a link to an address the caller names. */
const EMAIL_REQUEST_ERRORS = {
  429:
    RATE_LIMITED +
    ' Or AUTH_EMAIL_RECIPIENT_CAPPED (secret key only): this address has been sent its hourly or ' +
    'daily share of auth email; wait `Retry-After`. A publishable key gets the usual 200 body instead.',
  503:
    'DEPENDENCY_UNAVAILABLE: the per-recipient email counter (Redis) is unreachable, so nothing ' +
    'was sent. Answered for every address alike.',
} as const;

const UNVERIFIED_403 =
  ' Or EMAIL_NOT_VERIFIED: this account has not confirmed its email address, so it cannot add ' +
  'a sign-in method yet.';

export const USER_SESSION_401 =
  BOOTSTRAP_401 +
  ' Or USER_TOKEN_MISSING: no `X-Rekey-User-Token` header; or USER_TOKEN_INVALID: the user ' +
  'token is invalid, expired, or signed with a different secret; or ' +
  'USER_TOKEN_WRONG_APPLICATION: the token was issued by a different Application; or ' +
  'IMPERSONATION_SESSION_ENDED: the impersonation session backing this token has ended.';

/** Shared by every route in the authenticated plugin (`authenticatedAuthRoutes`). */
export const AUTHENTICATED_ERRORS = {
  401: USER_SESSION_401,
  403: BOOTSTRAP_403.replace('the secret key lacks the `auth:write` scope.', 'the secret key lacks the scope the method needs (`auth:read` for GET, `auth:write` for every other method).'),
  404: 'END_USER_NOT_FOUND: the end-user behind this session no longer exists in this Application.',
  410: 'END_USER_ERASED: this end-user was erased (GDPR) and can no longer authenticate.',
  429: RATE_LIMITED,
} as const;

export const IMPERSONATION_403 =
  BOOTSTRAP_403 +
  ' Or IMPERSONATION_ACTION_FORBIDDEN: an impersonation session cannot rebind a credential ' +
  '(password, MFA, or passkey).';

/** `navigator.credentials.{get,create}` options, opaque to the server, so modelled loosely. */
const WEBAUTHN_OPTIONS: JsonSchema = {
  type: 'object',
  additionalProperties: true,
  description: 'WebAuthn ceremony options. Pass verbatim to the browser API.',
};

/**
 * Everything the session lib wants to know about the caller's machine: the
 * User-Agent and IP for the session list, and, when the body carried a
 * `device` binding, the fingerprint and label that bind the session to a
 * Device row (docs/devices.md). Returns `null` fields when absent; the
 * refresh-token lib treats nulls as "unknown" and the panel renders accordingly.
 */
function deviceContext(
  req: FastifyRequest,
  binding?: { fingerprint: string; label?: string | undefined },
  hint?: ClientHint,
): {
  userAgent: string | null;
  ip: string | null;
  fingerprint: string | null;
  label: string | null;
  client: ClientContext;
  internalCaller: boolean;
  website: WebsiteClaim | null;
} {
  const client = requestClient(req, hint);
  return {
    userAgent: client.userAgent,
    ip: req.ip || null,
    fingerprint: binding?.fingerprint ?? null,
    label: binding?.label ?? null,
    client,
    internalCaller: req.internalCaller,
    website: websiteClaim(req),
  };
}

/** JSON-schema twin of `ClientHintSchema`, for the OpenAPI document. */
const CLIENT_BODY_SCHEMA = {
  type: 'object',
  description:
    'What the client is, recorded on the session. A native app should send its platform, since its ' +
    'User-Agent rarely says. See docs/analytics.md.',
  properties: {
    platform: { type: 'string', enum: [...CLIENT_PLATFORMS] },
    appVersion: { type: 'string', pattern: '^[\\w.+-]{1,32}$' },
  },
} as const;

/** JSON-schema twin of `DeviceBindingRequestSchema`, for the OpenAPI document. */
const DEVICE_BODY_SCHEMA = {
  type: 'object',
  required: ['fingerprint'],
  description:
    'Bind the session to a device (docs/devices.md). Optional unless the Application sets ' +
    '`authConfig.deviceBinding = "required"`.',
  properties: {
    fingerprint: {
      type: 'string',
      minLength: 8,
      maxLength: 256,
      description: 'Opaque, client-computed, stable across launches.',
    },
    label: { type: 'string', minLength: 1, maxLength: 120, description: 'Shown in device lists.' },
  },
} as const;

const DEVICE_ERRORS_403 =
  ' Or DEVICE_LIMIT_REACHED: the account is at its `max_devices` entitlement; `details.devices` ' +
  'lists the active devices to release, and `details.selfRelease` is false when only an operator or a ' +
  'secret key may release one; or DEVICE_BLOCKED: an operator blocked this device; or ' +
  'WEBSITE_SIGN_IN_NOT_ALLOWED: `X-Rekey-Website` names a site that is not listed, or came with a publishable key.';
const DEVICE_ERRORS_400 =
  ' Or DEVICE_FINGERPRINT_REQUIRED: the Application requires a `device` binding on sign-in. ' +
  "A website's own server is exempt when it calls with the secret key and names a site listed in " +
  '`authConfig.websiteOrigins` in the `X-Rekey-Website` header.';

/**
 * Append an end-user activity event to the security-events log. Fire-and-forget
 * + best-effort (the writer swallows its own errors) so logging never breaks the
 * auth action. Scoped to the calling Application + its tenant so it surfaces in
 * the operator's per-app Activity feed.
 */
export function recordEndUserEvent(
  req: FastifyRequest,
  type: SecurityEventType,
  endUserId: string | null,
  metadata?: Record<string, unknown>,
): void {
  const { ip, userAgent } = requestContext(req);
  void recordSecurityEvent({
    type,
    actorType: 'end_user',
    actorId: endUserId,
    tenantId: req.application?.tenantId ?? null,
    applicationId: req.application?.id ?? null,
    ip,
    userAgent,
    ...(metadata !== undefined && { metadata }),
  });
}

// Permissive URL check, accepts `{token}` placeholders that Ajv's
// `format: uri` would reject. Zod's `.url()` parses with the WHATWG URL
// constructor which tolerates `{` `}` in path/query.
const TokenizedUrl = z
  .string()
  .max(2048)
  .refine((v) => {
    try {
      // Constructed for its THROW: this is URL validation, not an object we keep.
      // eslint-disable-next-line no-new
      new URL(v);
      return true;
    } catch {
      return false;
    }
  }, 'Must be a valid URL.');

const SignUpBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256),
  metadata: z.record(z.unknown()).optional(),
  emailVerified: z.boolean().optional(),
  invitationToken: z.string().min(1).max(512).optional(),
  verifyUrl: TokenizedUrl.optional(),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

const SignInBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

const RefreshBody = z.object({
  refreshToken: z.string().min(1).max(512),
  device: DeviceBindingRequestSchema.optional(),
});

const SignOutBody = z.object({
  refreshToken: z.string().min(1).max(512),
});

const ForgotPasswordBody = z.object({
  email: z.string().email().max(254),
  /** Optional URL with `{token}` substituted in the email body. */
  resetUrl: TokenizedUrl.optional(),
});

const VerifyEmailBody = z.object({
  token: z.string().min(1).max(512),
});

const SendVerificationBody = z.object({
  verifyUrl: TokenizedUrl.optional(),
});

/** Same body as above plus the address, since there is no session to read it from. */
const ResendVerificationBody = z.object({
  email: z.string().email().max(254),
  verifyUrl: TokenizedUrl.optional(),
});

const MagicLinkRequestBody = z.object({
  email: z.string().email().max(254),
  signInUrl: TokenizedUrl.optional(),
});

const MagicLinkVerifyBody = z.object({
  token: z.string().min(1).max(512),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

const EmailCodeStartBody = z.object({ email: z.string().email().max(254) });

const EmailCodeVerifyBody = z.object({
  email: z.string().email().max(254),
  code: z.string().min(1).max(16),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

const PasskeyAuthStartBody = z.object({
  email: z.string().email().max(254).optional(),
});

const PasskeyAuthCompleteBody = z.object({
  // We accept the entire WebAuthn AuthenticationResponseJSON as an opaque
  // record; SimpleWebAuthn's verifier validates the shape.
  response: z.record(z.unknown()),
  expectedChallenge: z.string().min(1).max(1024),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

const PasskeyRegisterCompleteBody = z.object({
  response: z.record(z.unknown()),
  expectedChallenge: z.string().min(1).max(1024),
  deviceName: z.string().min(1).max(120).optional(),
});

const ResetPasswordBody = z.object({
  token: z.string().min(1).max(512),
  newPassword: z.string().min(1).max(256),
});

const ChangePasswordBody = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(256),
});

const MfaVerifyBody = z.object({
  mfaChallengeToken: z.string().min(1).max(2048),
  code: z.string().min(1).max(64),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

export function shapeAuthResult(result: import('./auth.service.js').AuthResult): {
  mfaRequired: false;
  endUser: import('./auth.service.js').PublicEndUser;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
  deviceId: string | null;
  isNewUser: boolean;
} {
  return {
    mfaRequired: false,
    endUser: result.endUser,
    accessToken: result.accessToken,
    accessTokenExpiresAt: result.accessTokenExpiresAt.toISOString(),
    refreshToken: result.refreshToken,
    refreshTokenExpiresAt: result.refreshTokenExpiresAt.toISOString(),
    deviceId: result.deviceId,
    isNewUser: result.isNewUser,
  };
}

/**
 * Shape a sign-in outcome for the wire. The discriminator `mfaRequired`
 * tells SDKs whether to treat the response as a finished session or to
 * prompt for the second factor and POST to /auth/mfa-verify.
 *
 * Exported so OAuth callback and any future flows (magic link, passkey)
 * shape responses identically.
 */
export function shapeSignInOutcome(
  outcome: import('./auth.service.js').SignInOutcome,
): Record<string, unknown> {
  if (outcome.mfaRequired) {
    return {
      mfaRequired: true,
      endUser: outcome.endUser,
      mfaChallengeToken: outcome.mfaChallengeToken,
      mfaChallengeExpiresAt: outcome.mfaChallengeExpiresAt.toISOString(),
    };
  }
  return {
    ...shapeAuthResult(outcome),
    ...(outcome.mfaEnrollmentRequired && { mfaEnrollmentRequired: true }),
  };
}

/**
 * EndUser **public-bootstrap** auth endpoints (sign-up, sign-in, magic link,
 * passkey authenticate, refresh, password reset).
 *
 * Gated by `requirePublishableOrSecretKey`, NOT `requireApiKey`. These are the
 * routes a browser-only app must reach before any user token exists, so they
 * accept the Application's **publishable** key (`rp_pub_…`) as well as a
 * server-side secret key. The key only says *which Application* is calling; the
 * user still proves their own identity per route (password, passkey assertion,
 * or an emailed single-use token).
 *
 * The authenticated half of the end-user auth surface, sessions, token
 * revocation, password change, MFA enrollment, lives in
 * `authenticatedAuthRoutes` below. It takes the same two key kinds and adds
 * `requireUserSession`, which is the actual authorizer there. Passkey ENROLLMENT
 * additionally demands a step-up proof from publishable callers (`lib/step-up.ts`).
 */
export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Public-bootstrap auth surface (sign-up, sign-in, magic-link, passkey
  // authenticate, refresh, password-reset). These are the routes a browser-only
  // app must call before any user token exists, so they accept the Application's
  // publishable key (`rp_pub_*`) as well as a server secret key. The credential
  // only identifies the app, the user still proves identity (password/passkey/
  // emailed token) per route.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  // All routes in this plugin mutate auth state (create users, mint sessions,
  // change passwords). Require `auth:write` (which the `*` mint default
  // also satisfies via SCOPE_IMPLICATIONS; publishable requests are
  // pre-authorized by route membership).
  app.addHook('onRequest', requireScope('auth:write'));
  await emailChangeConfirmRoutes(app);

  app.post(
    '/sign-up',
    {
      bodyLimit: SIGN_UP_BODY_LIMIT,
      // 10 a minute per (Application, visitor address), or per secret key at
      // RATE_LIMIT_SIGN_UP_KEY_MAX when the key names no visitor: each account
      // is a fresh identity budget, so an uncapped sign-up let one caller
      // multiply its allowance.
      config: { rateLimit: signUpRateLimit(10, env.RATE_LIMIT_SIGN_UP_KEY_MAX ?? DEFAULT_SIGN_UP_KEY_MAX) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Create an end-user via email + password',
        description:
          'Creates a new EndUser in the calling Application and issues a JWT. ' +
          'Email is unique per Application, not globally. Unless the Application turns ' +
          '`authConfig.sendVerificationEmailOnSignUp` off, the verification link goes out ' +
          'alongside the welcome mail, both are best-effort and neither can fail the sign-up. ' +
          'With `authConfig.requireEmailVerification` on this returns 403 `EMAIL_NOT_VERIFIED` ' +
          'instead of a session: the account IS created and the link IS sent (that switch ' +
          'overrides the send setting), but no token is issued until the address is confirmed. ' +
          'A publishable-key sign-up for an address that already has an account gets that same ' +
          '403, creates nothing, and the owner of the address is emailed instead.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            password: { type: 'string', minLength: 1, maxLength: 256 },
            metadata: {
              type: 'object',
              additionalProperties: true,
              description: 'Free-form per-app metadata (display name, avatar, custom fields).',
            },
            emailVerified: {
              type: 'boolean',
              description:
                'Secret key only. `true` says your server has already confirmed this person owns the ' +
                'address: the account is created verified and no verification email is sent. Leave it ' +
                'out otherwise. An account that stays unverified loses its password, passkeys and ' +
                'linked providers the first time someone proves the mailbox by magic link, social ' +
                'sign-in or password reset.',
            },
            verifyUrl: {
              type: 'string',
              maxLength: 2048,
              description:
                'Where the confirmation email links, with `{token}` replaced by the token. Must be on an ' +
                "origin the Application has registered or inside its own hosted portal, as for " +
                '/auth/resend-verification. Left out, the link goes to the default verification page.',
            },
            invitationToken: {
              type: 'string',
              minLength: 1,
              maxLength: 512,
              description:
                'The token of an organization invitation sent to this same address. While the invitation ' +
                'can be accepted, the account is created even when `authConfig.signupMode` is closed to ' +
                'this caller, and joins the organization at the invited role in the same transaction. The ' +
                'token from the emailed link also marks the address verified; the one from the ' +
                'create-invitation response does not. A token that is unknown, expired, revoked, used or ' +
                'for another address is ignored, so the sign-up is answered as if none was sent.',
            },
            device: DEVICE_BODY_SCHEMA,
            client: CLIENT_BODY_SCHEMA,
          },
        },
        response: {
          201: ok(ref('AuthResult'), 'The created end-user plus a fresh session.'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400:
              'AUTH_METHOD_DISABLED: password sign-up is disabled for this Application; or ' +
              'PASSWORD_TOO_SHORT: shorter than `authConfig.passwordMinLength`; or ' +
              'PASSWORD_BREACHED: the password appears in a known breach corpus; or ' +
              'METADATA_TOO_LARGE: `metadata` exceeds the 16KB limit; or ' +
              'METADATA_KEY_RESERVED: a publishable caller set the reserved `metadata.oidc` key; or ' +
              'AUTH_URL_INVALID / AUTH_URL_NOT_ALLOWED: `verifyUrl` is not a URL, or not on a registered ' +
              'origin or the hosted portal. Nothing is created.' +
              DEVICE_ERRORS_400,
            403:
              BOOTSTRAP_403 +
              DEVICE_ERRORS_403 +
              ' Also: SIGNUP_DISABLED: public sign-up is off for this Application and no usable ' +
              '`invitationToken` came with the request; or ' +
              'EMAIL_VERIFIED_REQUIRES_SECRET_KEY: a publishable caller sent `emailVerified: true`; or ' +
              'SIGNUP_REQUIRES_SECRET_KEY: the Application only allows creating end-users with ' +
              "a secret key; or TENANT_QUOTA_EXCEEDED: the workspace's end-user limit is " +
              'reached; or EMAIL_NOT_VERIFIED: `authConfig.requireEmailVerification` is on, so ' +
              'no session is issued (for a new address the account IS created and the ' +
              'verification email IS sent; a publishable key gets the identical answer for an ' +
              'address that already has an account).',
            409:
              'EMAIL_ALREADY_EXISTS: another end-user in this Application already uses that email. ' +
              'A secret key always gets this. A publishable key gets it only while ' +
              '`authConfig.requireEmailVerification` is off; with it on, a taken address answers ' +
              'the same 403 EMAIL_NOT_VERIFIED as a new one and the owner is emailed instead.',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = SignUpBody.parse(req.body);
      const result = await authService.signUp({
        application: req.application!,
        email: body.email,
        password: body.password,
        ...(body.metadata !== undefined && { metadata: body.metadata }),
        ...(body.emailVerified !== undefined && { emailVerified: body.emailVerified }),
        ...(body.verifyUrl !== undefined && { verifyUrl: body.verifyUrl }),
        ...(body.invitationToken !== undefined && { invitationToken: body.invitationToken }),
        device: deviceContext(req, body.device, body.client),
        // Signup policy: a `secret_only` app refuses creation via a pub key.
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      recordEndUserEvent(req, 'user.signed_up', result.endUser.id);
      return reply.status(201).send({ success: true, data: shapeAuthResult(result) });
    },
  );

  app.post(
    '/sign-in',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Authenticate an existing end-user with email + password',
        description:
          'Verifies the password and issues a JWT. Returns 401 INVALID_CREDENTIALS for ' +
          'any auth failure (wrong email, wrong password, or sign-up via different method), ' +
          'we never disclose which. When the Application sets ' +
          '`authConfig.requireEmailVerification`, a correct password on an unconfirmed ' +
          'address returns 403 EMAIL_NOT_VERIFIED instead, so your app can prompt the user ' +
          'to check their inbox rather than re-enter a password that is already right.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            password: { type: 'string', minLength: 1, maxLength: 256 },
            device: DEVICE_BODY_SCHEMA,
            client: CLIENT_BODY_SCHEMA,
          },
        },
        response: {
          200: ok(
            ref('SignInOutcome'),
            'A finished session, or an MFA challenge when the user has a second factor enrolled.',
          ),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400: 'AUTH_METHOD_DISABLED: password sign-in is disabled for this Application.' + DEVICE_ERRORS_400,
            401:
              BOOTSTRAP_401 +
              ' Or INVALID_CREDENTIALS: the email or password is wrong (we never disclose which).',
            403:
              BOOTSTRAP_403 +
              ' Or EMAIL_NOT_VERIFIED: the password was correct but the address is unconfirmed.' +
              DEVICE_ERRORS_403,
            429:
              RATE_LIMITED +
              ' Or TOO_MANY_FAILED_ATTEMPTS: this (Application, email) pair is locked out after ' +
              'repeated failures; see `retryAfterSeconds`.',
            503:
              'PASSWORD_VERIFY_BUSY: too many password checks were already queued on this ' +
              'server, so this one was never attempted. No verdict was reached: the password ' +
              'was neither accepted nor rejected, and nothing was counted against the account, ' +
              'so this must NOT be shown to the user as a wrong password. Retry after the ' +
              '`Retry-After` header (mirrored as `retryAfterSeconds`).',
          }),
        },
      },
    },
    async (req) => {
      const body = SignInBody.parse(req.body);
      const outcome = await authService.signIn({
        application: req.application!,
        email: body.email,
        password: body.password,
        device: deviceContext(req, body.device, body.client),
      });
      if (!outcome.mfaRequired) {
        recordEndUserEvent(req, 'user.signed_in', outcome.endUser.id, { via: 'password' });
      }
      return { success: true, data: shapeSignInOutcome(outcome) };
    },
  );

  app.post(
    '/mfa-verify',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Exchange an MFA challenge token + TOTP/backup code for a session',
        description:
          'Used after /sign-in or OAuth callback returns `mfaRequired: true`. The challenge token is short-lived (5 minutes) and bound to (endUser, application). On success returns the same shape as /sign-in when MFA is not required.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['mfaChallengeToken', 'code'],
          properties: {
            mfaChallengeToken: { type: 'string', minLength: 1, maxLength: 2048 },
            code: { type: 'string', minLength: 1, maxLength: 64 },
            device: DEVICE_BODY_SCHEMA,
            client: CLIENT_BODY_SCHEMA,
          },
        },
        response: {
          200: ok(ref('AuthResult'), 'A finished session.'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400: 'VALIDATION_ERROR: the body failed schema validation.' + DEVICE_ERRORS_400,
            401:
              BOOTSTRAP_401 +
              ' Or MFA_CHALLENGE_INVALID: the challenge token is invalid or expired; or ' +
              'MFA_CHALLENGE_WRONG_APPLICATION: issued for a different Application; or ' +
              'MFA_CODE_INVALID: the TOTP/backup code did not verify; or ' +
              'MFA_CODE_REUSED: the TOTP code was already accepted, wait for the next one; or ' +
              'MFA_BACKUP_CODE_USED: that backup code was already spent, use another one; or ' +
              'MFA_CHALLENGE_USED: the challenge token already completed a sign-in, sign in again.',
            403: BOOTSTRAP_403 + DEVICE_ERRORS_403,
          }),
        },
      },
    },
    async (req) => {
      const body = MfaVerifyBody.parse(req.body);
      const result = await authService.verifyMfaChallenge({
        application: req.application!,
        mfaChallengeToken: body.mfaChallengeToken,
        code: body.code,
        device: deviceContext(req, body.device, body.client),
      });
      recordEndUserEvent(req, 'user.signed_in', result.endUser.id, { via: 'mfa' });
      return { success: true, data: shapeAuthResult(result) };
    },
  );

  app.post(
    '/refresh',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      schema: {
        tags: ['Public · Auth'],
        summary: 'Exchange a refresh token for a new {access, refresh} pair',
        description:
          'The presented refresh token is revoked atomically with issuing the replacement. ' +
          'A token that was already rotated is refused. Presented again within the reuse window ' +
          '(REFRESH_TOKEN_REUSE_WINDOW_SECONDS) while its replacement is still unused, it is ' +
          'REFRESH_TOKEN_RACED and nothing is revoked: another request (a second tab, a retry) ' +
          'rotated it moments ago. Otherwise it is treated as a replay, REFRESH_TOKEN_REUSED, and ' +
          'every session for the user is revoked. A token revoked without being rotated (a ' +
          'sign-out, a revoked session) is REFRESH_TOKEN_REVOKED.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['refreshToken'],
          properties: {
            refreshToken: { type: 'string', minLength: 1, maxLength: 512 },
            device: DEVICE_BODY_SCHEMA,
          },
        },
        response: {
          200: ok(ref('AuthResult'), 'A fresh {access, refresh} pair.'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            401:
              BOOTSTRAP_401 +
              ' Or REFRESH_TOKEN_INVALID: the token is unknown or not a session-kind token; or ' +
              'REFRESH_TOKEN_REUSED: a rotated-out token was replayed (every session for this ' +
              'user has been revoked as a precaution); or REFRESH_TOKEN_RACED, the token was ' +
              'rotated moments ago by another request and its successor is unused (nothing was ' +
              'revoked; use the successor or sign in again); or REFRESH_TOKEN_REVOKED: this session ' +
              'was revoked, or its device was refused after the token was spent (`details.reason`); ' +
              'or REFRESH_TOKEN_EXPIRED: the token has expired; or ' +
              'REFRESH_TOKEN_WRONG_APPLICATION: the token belongs to a different Application; or ' +
              'REFRESH_TOKEN_DEVICE_MISMATCH: the session is bound to a different device than ' +
              'the one presenting it (every session for this user has been revoked as a precaution); ' +
              'or SESSION_DEVICE_RELEASED: the device this session is bound to was released since.',
            403:
              BOOTSTRAP_403 +
              ' Or EMAIL_NOT_VERIFIED: re-checked on every refresh.' +
              ' Or DEVICE_BLOCKED: an operator blocked the device this session is bound to.',
            410: 'END_USER_ERASED: this end-user was erased (GDPR) since the token was issued.',
          }),
        },
      },
    },
    async (req) => {
      const body = RefreshBody.parse(req.body);
      const result = await authService.refresh(
        req.application!,
        body.refreshToken,
        deviceContext(req, body.device),
      );
      return { success: true, data: shapeAuthResult(result) };
    },
  );

  app.post(
    '/sign-out',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      schema: {
        tags: ['Public · Auth'],
        summary: 'Revoke a refresh token',
        description:
          'Idempotent. Returns 200 even for unknown tokens, we don\'t disclose whether the token existed.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['refreshToken'],
          properties: { refreshToken: { type: 'string', minLength: 1, maxLength: 512 } },
        },
        response: {
          200: ok(
            { type: 'object', properties: { signedOut: { type: 'boolean', enum: [true] } }, required: ['signedOut'] },
            'Always {signedOut: true}, we do not disclose whether the token existed.',
          ),
          ...errs({ ...BOOTSTRAP_ERRORS }),
        },
      },
    },
    async (req) => {
      const body = SignOutBody.parse(req.body);
      await authService.signOut(body.refreshToken);
      return { success: true, data: { signedOut: true } };
    },
  );

  // -- Password reset (no user JWT, the whole point is the user can't sign in) ----

  app.post(
    '/forgot-password',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Request a password-reset token for an email',
        description:
          'Always returns 200 with `{ delivered: boolean, emailSent: boolean, resetToken: string|null }`. ' +
          'A **publishable-key** caller always gets the same body, so it never learns whether the ' +
          'email exists. A **secret-key** caller is told the truth (`delivered: false` for an unknown ' +
          'email), because it may need the token and runs on your own server. When the Application has email transport ' +
          'configured (BYO Resend or RESEND_DEFAULT_*), the email is sent and `resetToken` is null. ' +
          'Otherwise the legacy contract applies, caller forwards `resetToken` via their own provider.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            resetUrl: { type: 'string', maxLength: 2048 },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              description:
                'Constant for a publishable-key caller, so it never discloses whether the email exists; ' +
                'a secret-key caller gets `delivered: false` for an unknown email. `resetToken` is non-null only when the ' +
                'Application has no email transport configured (legacy contract), a publishable ' +
                'caller never receives it.',
              properties: {
                delivered: { type: 'boolean' },
                emailSent: { type: 'boolean' },
                resetToken: { type: 'string', nullable: true },
              },
              required: ['delivered', 'emailSent', 'resetToken'],
            },
            'Always 200; see field semantics.',
          ),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            ...EMAIL_REQUEST_ERRORS,
            400: 'AUTH_METHOD_DISABLED: password sign-in is disabled for this Application.',
          }),
        },
      },
    },
    async (req) => {
      const body = ForgotPasswordBody.parse(req.body);
      const result = await authService.requestPasswordReset({
        application: req.application!,
        email: body.email,
        ...(body.resetUrl !== undefined && { resetUrl: body.resetUrl }),
        // Gates the raw-token fallback: a publishable key must never receive it.
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/magic-link/request',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Request a magic-link sign-in email for an address',
        description:
          'Enumeration-safe: returns the same shape whether the email exists or not. ' +
          'When the Application has email transport configured, the link is sent and ' +
          '`magicLinkToken` is null. Otherwise the raw token is returned for the caller ' +
          'to forward via their own provider. Honours `authConfig.signupEnabled`, when ' +
          'disabled, magic links for new emails are silently refused (same enumeration-safe shape).',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            signInUrl: { type: 'string', maxLength: 2048 },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              description:
                'Enumeration-safe: same shape whether the email exists or not. `magicLinkToken` ' +
                'is non-null only when the Application has no email transport configured, a ' +
                'publishable caller never receives it (it IS a session).',
              properties: {
                delivered: { type: 'boolean' },
                emailSent: { type: 'boolean' },
                magicLinkToken: { type: 'string', nullable: true },
              },
              required: ['delivered', 'emailSent', 'magicLinkToken'],
            },
            'Always 200; see field semantics.',
          ),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            ...EMAIL_REQUEST_ERRORS,
            400: 'AUTH_METHOD_DISABLED: magic-link sign-in is disabled for this Application.',
          }),
        },
      },
    },
    async (req) => {
      const body = MagicLinkRequestBody.parse(req.body);
      const result = await authService.requestMagicLink({
        application: req.application!,
        email: body.email,
        ...(body.signInUrl !== undefined && { signInUrl: body.signInUrl }),
        // Signup policy: gates new-user link issuance under `secret_only`.
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/magic-link/verify',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Consume a magic-link token + complete sign-in',
        description:
          'Single-use, 15-minute lifetime. Returns the same `SignInOutcome` shape as ' +
          '/sign-in, MFA-enrolled users get a challenge token; otherwise a full session. ' +
          'For tokens issued when the email had no account yet, the EndUser is created ' +
          'atomically with the consume (sign-up must be enabled on the Application).',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['token'],
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 512 },
            device: DEVICE_BODY_SCHEMA,
            client: CLIENT_BODY_SCHEMA,
          },
        },
        response: {
          200: ok(ref('SignInOutcome'), 'A finished session, or an MFA challenge.'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400: 'AUTH_METHOD_DISABLED: magic-link sign-in is disabled for this Application.' + DEVICE_ERRORS_400,
            401:
              BOOTSTRAP_401 +
              ' Or MAGIC_LINK_INVALID: the token is unknown; or MAGIC_LINK_USED: already ' +
              'consumed; or MAGIC_LINK_EXPIRED: the 15-minute window passed; or ' +
              'MAGIC_LINK_WRONG_APPLICATION: issued for a different Application; or ' +
              'MAGIC_LINK_STALE: the account email changed since the token was issued.',
            403:
              BOOTSTRAP_403 +
              ' Also (new-user tokens only): SIGNUP_DISABLED: public sign-up is off; or ' +
              'SIGNUP_REQUIRES_SECRET_KEY: this Application only allows creating end-users ' +
              "with a secret key; or TENANT_QUOTA_EXCEEDED: the workspace's end-user limit is reached.",
          }),
        },
      },
    },
    async (req) => {
      const body = MagicLinkVerifyBody.parse(req.body);
      const outcome = await authService.verifyMagicLink({
        application: req.application!,
        token: body.token,
        device: deviceContext(req, body.device, body.client),
        // Signup policy: refuse creation via a pub key in `secret_only` apps.
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      if (!outcome.mfaRequired) {
        recordEndUserEvent(req, 'user.signed_in', outcome.endUser.id, { via: 'magic_link' });
      }
      return { success: true, data: shapeSignInOutcome(outcome) };
    },
  );

  app.post(
    '/email-code/start',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Email a six-digit sign-in code to an address',
        description:
          'The magic link for a desktop app, or for someone who opens their mail on another device. ' +
          'Governed by the same `magic_link` method switch and sign-up mode. Enumeration-safe: a ' +
          'publishable key gets the same body whether the address has an account, may create one, or ' +
          'neither. The code works once, for 10 minutes; five wrong tries end it, and a new request ' +
          'replaces it. It is never returned in the response.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email'],
          properties: { email: { type: 'string', format: 'email', maxLength: 254 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                emailSent: {
                  type: 'boolean',
                  description:
                    'Always true for a publishable key, whatever happened. A secret key is told whether ' +
                    'a code went out.',
                },
                expiresInSeconds: { type: 'integer', description: 'How long a code that was sent works.' },
              },
              required: ['emailSent', 'expiresInSeconds'],
            },
            'Always 200; see field semantics.',
          ),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            ...EMAIL_REQUEST_ERRORS,
            400: 'AUTH_METHOD_DISABLED: the `magic_link` method, which sign-in codes share, is off for this Application.',
          }),
        },
      },
    },
    async (req) => {
      const body = EmailCodeStartBody.parse(req.body);
      const result = await startEmailCodeSignIn({
        application: req.application!,
        email: body.email,
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/email-code/verify',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Exchange an emailed sign-in code for a session',
        description:
          'Returns the same `SignInOutcome` shape as /magic-link/verify: MFA-enrolled users get a ' +
          'challenge token; otherwise a full session. An address with no account gets one, when the ' +
          'sign-up mode lets this caller create it. Every code that does not work, and every address ' +
          'that was never sent one, gets the same 401.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email', 'code'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            code: { type: 'string', minLength: 1, maxLength: 16, description: 'The six digits from the email.' },
            device: DEVICE_BODY_SCHEMA,
            client: CLIENT_BODY_SCHEMA,
          },
        },
        response: {
          200: ok(ref('SignInOutcome'), 'A finished session, or an MFA challenge.'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400:
              'AUTH_METHOD_DISABLED: the `magic_link` method, which sign-in codes share, is off for this Application.' +
              DEVICE_ERRORS_400,
            401:
              BOOTSTRAP_401 +
              ' Or SIGN_IN_CODE_INVALID: the code is wrong, expired, used, replaced by a newer one, ended by ' +
              'five wrong tries, or was never sent.',
            403:
              BOOTSTRAP_403 +
              DEVICE_ERRORS_403 +
              ' Or END_USER_BANNED: an operator suspended the account. Also (new users only): SIGNUP_DISABLED: ' +
              'public sign-up is off; or SIGNUP_REQUIRES_SECRET_KEY: this Application only allows creating ' +
              "end-users with a secret key; or TENANT_QUOTA_EXCEEDED: the workspace's end-user limit is reached.",
            503: 'DEPENDENCY_UNAVAILABLE: the code store (Redis) is unreachable. Answered for every address alike.',
          }),
        },
      },
    },
    async (req) => {
      const body = EmailCodeVerifyBody.parse(req.body);
      const outcome = await verifyEmailCodeSignIn({
        application: req.application!,
        email: body.email,
        code: body.code,
        device: deviceContext(req, body.device, body.client),
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      if (!outcome.mfaRequired) {
        recordEndUserEvent(req, 'user.signed_in', outcome.endUser.id, { via: 'email_code' });
      }
      return { success: true, data: shapeSignInOutcome(outcome) };
    },
  );

  // ---------- Passkey authentication (unauthenticated; pairs with /sign-in) ----------
  app.post(
    '/passkey/authenticate/start',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: passkeyStartRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Begin a passkey authentication ceremony',
        description:
          'Returns `{ options, expectedChallenge }`. Forward `options` to the browser ' +
          '(`navigator.credentials.get(...)`), persist `expectedChallenge` server-side ' +
          'in the customer app session (cookie / Redis), and send both back to ' +
          '/passkey/authenticate/complete. Usernameless when `email` is omitted; ' +
          'email-first when supplied (allowCredentials scoped to that user).',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          properties: { email: { type: 'string', format: 'email', maxLength: 254 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { options: WEBAUTHN_OPTIONS, expectedChallenge: { type: 'string' } },
              required: ['options', 'expectedChallenge'],
            },
            'Forward `options` to `navigator.credentials.get(...)`; persist `expectedChallenge` and send both to /passkey/authenticate/complete.',
          ),
          ...errs({ ...BOOTSTRAP_ERRORS }),
        },
      },
    },
    async (req) => {
      const body = PasskeyAuthStartBody.parse(req.body ?? {});
      const result = await authService.passkeyAuthenticateStart({
        application: req.application!,
        ...(body.email !== undefined && { email: body.email }),
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/passkey/authenticate/complete',
    {
      bodyLimit: WEBAUTHN_BODY_LIMIT,
      schema: {
        tags: ['Public · Auth'],
        summary: 'Complete a passkey authentication and mint a session',
        description:
          'Verifies the browser response against `expectedChallenge` from /start. ' +
          'On success returns the same `SignInOutcome` shape as /sign-in, passkeys ' +
          'bypass MFA challenge (the passkey itself is a strong factor).',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['response', 'expectedChallenge'],
          properties: {
            response: { type: 'object' },
            expectedChallenge: { type: 'string', minLength: 1, maxLength: 1024 },
            device: DEVICE_BODY_SCHEMA,
            client: CLIENT_BODY_SCHEMA,
          },
        },
        response: {
          200: ok(ref('SignInOutcome'), 'A finished session (passkeys bypass the MFA challenge).'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400: 'WEBAUTHN_AUTH_INVALID: the response is missing a credential id.' + DEVICE_ERRORS_400,
            401:
              BOOTSTRAP_401 +
              ' Or WEBAUTHN_AUTH_INVALID: the credential is unknown to this Application, the ' +
              'challenge was stale, or the assertion did not verify.',
            403: BOOTSTRAP_403 + ' Or EMAIL_NOT_VERIFIED: the account email is unconfirmed.',
          }),
        },
      },
    },
    async (req) => {
      const body = PasskeyAuthCompleteBody.parse(req.body);
      const outcome = await authService.passkeyAuthenticateComplete({
        application: req.application!,
        expectedChallenge: body.expectedChallenge,
        response: body.response as never,
        device: deviceContext(req, body.device, body.client),
      });
      if (!outcome.mfaRequired) {
        recordEndUserEvent(req, 'user.signed_in', outcome.endUser.id, { via: 'passkey' });
      }
      return { success: true, data: shapeSignInOutcome(outcome) };
    },
  );

  app.post(
    '/verify-email',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      schema: {
        tags: ['Public · Auth'],
        summary: 'Consume an email-verification token; marks `emailVerified: true`',
        description:
          'Single-use token, 24-hour lifetime. Refuses if the email on the token differs ' +
          'from the current account email (e.g. user changed email after the token was issued).',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['token'],
          properties: { token: { type: 'string', minLength: 1, maxLength: 512 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { ok: { type: 'boolean', enum: [true] }, endUser: ref('EndUser') },
              required: ['ok', 'endUser'],
            },
            'The email is now verified.',
          ),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            401:
              BOOTSTRAP_401 +
              ' Or EMAIL_VERIFICATION_TOKEN_INVALID: the token is unknown; or ' +
              'EMAIL_VERIFICATION_TOKEN_USED: already consumed; or ' +
              'EMAIL_VERIFICATION_TOKEN_EXPIRED: the 24-hour window passed; or ' +
              'EMAIL_VERIFICATION_TOKEN_WRONG_APPLICATION: issued for a different Application; ' +
              'or EMAIL_VERIFICATION_STALE: the account email changed since the token was issued.',
          }),
        },
      },
    },
    async (req) => {
      const body = VerifyEmailBody.parse(req.body);
      const result = await authService.verifyEmail({
        application: req.application!,
        token: body.token,
      });
      recordEndUserEvent(req, 'user.email_verified', result.endUser.id);
      return { success: true, data: result };
    },
  );

  // The sessionless sibling of `/send-verification` (which needs one). It
  // exists because `requireEmailVerification` refuses the very session that
  // route demands, so without this a user whose mail never arrived had no
  // self-service way back. Rate-limited exactly like `/forgot-password`, same
  // surface, same cap, and enumeration-safe by construction; see
  // `authService.resendVerificationEmail`.
  app.post(
    '/resend-verification',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Re-send an email-verification link to an address (no session required)',
        description:
          'For a user blocked by `authConfig.requireEmailVerification`, who by definition ' +
          'has no session and so cannot call /auth/send-verification.\n\n' +
          'Always returns 200 with `{ emailSent: boolean, verificationToken: string|null }` ' +
          'and never discloses whether the address exists, is already verified, or was ' +
          'delivered to, a **publishable**-key caller gets one constant body whatever ' +
          'happened. A secret-key caller gets the real outcome, and the raw token when the ' +
          'Application has no email transport configured (the same contract /forgot-password ' +
          'uses).\n\n' +
          'Nothing is sent when no verification link can be built, pass `verifyUrl`, set ' +
          'the Product URL (Panel → your product → Settings → Sign-in methods) or turn on the hosted portal. An already-verified address is ' +
          'a no-op rather than an error.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            // No `format: uri`, see /send-verification for why.
            verifyUrl: { type: 'string', maxLength: 2048 },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              description:
                'Never discloses whether the address exists, is already verified, or was ' +
                'delivered to. A publishable caller always gets the same constant body.',
              properties: {
                emailSent: { type: 'boolean' },
                verificationToken: { type: 'string', nullable: true },
              },
              required: ['emailSent', 'verificationToken'],
            },
            'Always 200; see field semantics.',
          ),
          ...errs({ ...BOOTSTRAP_ERRORS, ...EMAIL_REQUEST_ERRORS }),
        },
      },
    },
    async (req) => {
      const body = ResendVerificationBody.parse(req.body);
      const result = await authService.resendVerificationEmail({
        application: req.application!,
        email: body.email,
        ...(body.verifyUrl !== undefined && { verifyUrl: body.verifyUrl }),
        // Gates the raw-token fallback: a publishable key must never receive it.
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/reset-password',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Consume a reset token + set a new password',
        description:
          'Single-use token; consumed atomically. On success, every refresh token for ' +
          'this end-user is revoked, anyone holding a session via the compromised credential is signed out.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['token', 'newPassword'],
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 512 },
            newPassword: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
        response: {
          200: okFlag('Password changed; every refresh token for this end-user was revoked.'),
          ...errs({
            ...BOOTSTRAP_ERRORS,
            400:
              'PASSWORD_TOO_SHORT: shorter than `authConfig.passwordMinLength`; or ' +
              'PASSWORD_BREACHED: the password appears in a known breach corpus.',
            401:
              BOOTSTRAP_401 +
              ' Or PASSWORD_RESET_TOKEN_INVALID: the token is unknown; or ' +
              'PASSWORD_RESET_TOKEN_USED: already consumed; or PASSWORD_RESET_TOKEN_EXPIRED: ' +
              'expired; or PASSWORD_RESET_TOKEN_WRONG_APPLICATION: issued for a different Application.',
          }),
        },
      },
    },
    async (req) => {
      const body = ResetPasswordBody.parse(req.body);
      const result = await authService.resetPassword({
        application: req.application!,
        token: body.token,
        newPassword: body.newPassword,
      });
      recordEndUserEvent(req, 'user.password_reset', null);
      return { success: true, data: result };
    },
  );
}

/**
 * Authenticated auth-management routes, separate plugin so the user-session
 * middleware can be added once via `addHook` without affecting the
 * public-bootstrap routes above. Registered at the SAME `/api/v1/auth` prefix;
 * Fastify encapsulation is what keeps the two hook sets apart.
 *
 * Credential: an Application **publishable or secret** key AND the end-user
 * JWT. The JWT is the authorizer, every route here acts solely on
 * `req.endUser`, so a browser-only client can reach these with `rp_pub_…`.
 *
 * Passkey ENROLLMENT (`passkey/register/{start,complete}`) is reachable on the
 * same terms, but a **publishable** caller must additionally step up, see
 * `lib/step-up.ts`. A passkey bypasses the MFA challenge at sign-in, and neither
 * a password change nor sign-out-everywhere removes one, so a stolen access
 * token alone must not be able to enroll it. The step-up is enforced at
 * `/start`; `/complete` inherits it via the single-use challenge.
 *
 * This used to be secret-key-only. That was traded for step-up deliberately:
 * refusing the whole route made enrollment unreachable from a browser-only app
 * while doing nothing about the stolen-token case on a server-side one.
 */
export async function authenticatedAuthRoutes(app: FastifyInstance): Promise<void> {
  // Accepts the publishable key, like the pre-user siblings (`passkey/
  // authenticate/*`, `verify-email`, `forgot-password`, `reset-password`).
  // `requireUserSession` is the authorizer here, every route acts solely on
  // `req.endUser`, and change-password additionally requires the current
  // password. Secret-only meant a browser could sign in with a passkey but
  // never enroll one, and consume a verification token but never request one.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  // Reading your own sessions and passkeys needs `auth:read`, as reading your
  // own record and devices does; every change needs `auth:write`.
  app.addHook('onRequest', requireScopeByMethod({ read: 'auth:read', write: 'auth:write' }));
  app.addHook('onRequest', requireUserSession);
  await accountCredentialRoutes(app);

  app.post(
    '/change-password',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // Checks a secret inside a session, so it gets the credential tier's
      // 10/min per (account, IP), not the 600/min identity budget. See
      // test/credential-guess-rate-limits.test.ts.
      config: { rateLimit: authRateLimit(10) },
      preHandler: refuseWhileImpersonating("change this account's password"),
      schema: {
        tags: ['Public · Auth'],
        summary: 'Change the current user\'s password',
        description:
          'Requires the current password. On success, revokes every refresh token for this user, ' +
          'other devices are signed out. Access tokens minted before this call are refused on their next use, whatever their expiry.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          required: ['currentPassword', 'newPassword'],
          properties: {
            currentPassword: { type: 'string', minLength: 1, maxLength: 256 },
            newPassword: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
        response: {
          200: okFlag('Password changed; every other refresh token for this end-user was revoked.'),
          ...errs({
            ...AUTHENTICATED_ERRORS,
            400:
              'PASSWORD_TOO_SHORT: shorter than `authConfig.passwordMinLength`; or ' +
              'PASSWORD_BREACHED: the password appears in a known breach corpus.',
            401: USER_SESSION_401 + ' Or INVALID_CREDENTIALS: the current password is wrong.',
            403: IMPERSONATION_403,
          }),
        },
      },
    },
    async (req) => {
      const body = ChangePasswordBody.parse(req.body);
      const result = await authService.changePassword({
        application: req.application!,
        endUserId: req.endUser!.id,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
      });
      recordEndUserEvent(req, 'user.password_changed', req.endUser!.id);
      return { success: true, data: result };
    },
  );

  app.post(
    '/send-verification',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // Sends an email on every call; same tier as /resend-verification.
      // Answers before MFA enrolment: setting up MFA needs a confirmed address.
      config: { rateLimit: authRateLimit(10), allowWithoutMfaEnrollment: true },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Send (or re-send) an email-verification link to the current user',
        description:
          'Mints a 24-hour single-use verification token bound to (user, application, email). ' +
          'If email transport is configured (BYO Resend or RESEND_DEFAULT_*), we send the email ' +
          'and `verificationToken` is null. Otherwise a secret-key caller gets the raw token to ' +
          'forward via their own provider; a publishable (browser) caller never does.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          // No `format: uri` here, Ajv's strict URI check rejects URLs
          // containing `{token}` placeholders. Zod handles the URL parse
          // (WHATWG, permissive) inside the handler.
          properties: { verifyUrl: { type: 'string', maxLength: 2048 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                emailSent: { type: 'boolean' },
                verificationToken: {
                  type: 'string',
                  nullable: true,
                  description: 'Non-null only for a secret-key caller when the Application has no email transport configured.',
                },
              },
              required: ['emailSent', 'verificationToken'],
            },
            'Verification link (re)sent.',
          ),
          ...errs({
            ...AUTHENTICATED_ERRORS,
            400: 'EMAIL_ALREADY_VERIFIED: no further action is needed.',
          }),
        },
      },
    },
    async (req) => {
      const body = SendVerificationBody.parse(req.body ?? {});
      const result = await authService.sendVerificationEmail({
        application: req.application!,
        endUserId: req.endUser!.id,
        ...(body.verifyUrl !== undefined && { verifyUrl: body.verifyUrl }),
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: result };
    },
  );

  // ---------- Passkey registration + management (authenticated) ----------
  app.post(
    '/passkey/register/start',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // The step-up below checks the password or an MFA code.
      config: { rateLimit: authRateLimit(10) },
      // Refused outright for an impersonating operator: a passkey enrolled
      // during a 5-minute support session is a permanent sign-in credential on
      // somebody else's account, and the step-up below does not stop it, an
      // operator can hold the user's password (they can set one) without ever
      // being the user.
      preHandler: refuseWhileImpersonating('enroll a passkey on this account'),
      // Reachable from a browser, but only behind a STEP-UP.
      //
      // Enrolling a passkey is a persistent-takeover primitive: a passkey is a
      // strong factor that BYPASSES the MFA challenge (see
      // `authService.passkeyAuthenticateComplete`), so an attacker who enrolled
      // one could
      // sign in later with no password and no second factor. Neither
      // change-password nor sign-out-everywhere removes it, the victim would
      // have to notice a stranger's row in GET /passkeys.
      //
      // This used to be secret-key-only for that reason, which was the safe
      // holding position but not a fix: it made passkey enrollment unreachable
      // from a browser-only app while doing nothing about a stolen token on a
      // server-side one. lib/step-up.ts is the actual control, a publishable
      // caller must re-prove identity with the account password or a current
      // authenticator code, neither of which the access token carries.
      schema: {
        tags: ['Public · Auth'],
        summary: 'Begin a passkey registration ceremony for the current user',
        description:
          'Returns `{ options, expectedChallenge }`. Forward `options` to ' +
          '`navigator.credentials.create(...)` and POST the result back to ' +
          '/passkey/register/complete along with the same `expectedChallenge`.\n\n' +
          'A **publishable**-key caller must also send a step-up proof: `password` ' +
          '(the account password) or `code` (a current authenticator or unused ' +
          'backup code). A passkey bypasses the MFA challenge at sign-in, so a ' +
          'stolen access token alone must not be able to enroll one. Secret-key ' +
          'callers are not required to step up, the customer backend is the gate.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          properties: {
            password: { type: 'string', minLength: 1, maxLength: 200 },
            code: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { options: WEBAUTHN_OPTIONS, expectedChallenge: { type: 'string' } },
              required: ['options', 'expectedChallenge'],
            },
            'Forward `options` to `navigator.credentials.create(...)`; POST the result to /passkey/register/complete along with `expectedChallenge`.',
          ),
          ...errs({
            ...AUTHENTICATED_ERRORS,
            400:
              'STEP_UP_UNAVAILABLE: a publishable caller has no password and no MFA enrolled, ' +
              'so there is no second factor to step up with.',
            401:
              USER_SESSION_401 +
              ' Or STEP_UP_REQUIRED: a publishable caller did not send a valid `password` or `code`.' +
              ' Or MFA_CODE_REUSED: the authenticator code was already accepted, wait for the next one.',
            403: IMPERSONATION_403 + UNVERIFIED_403,
          }),
        },
      },
      // `password`/`code` are optional, so a secret-key caller may POST no body.
      // Fastify validates a missing body against the schema and answers 400
      // "body must be object", the same trap that broke mfa/disable.
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) req.body = {};
      },
    },
    async (req) => {
      assertVerifiedForCredential(req.endUser!, 'register a passkey');
      if (req.authKind === 'publishable') {
        const proof = (req.body ?? {}) as { password?: unknown; code?: unknown };
        await assertStepUp({
          endUserId: req.endUser!.id,
          action: 'enroll a passkey',
          proof: {
            ...(typeof proof.password === 'string' && { password: proof.password }),
            ...(typeof proof.code === 'string' && { code: proof.code }),
          },
          verifyMfaCode: (a) => mfaService.check(a),
        });
      }
      const result = await authService.passkeyRegisterStart({
        application: req.application!,
        endUserId: req.endUser!.id,
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/passkey/register/complete',
    {
      bodyLimit: WEBAUTHN_BODY_LIMIT,
      preHandler: refuseWhileImpersonating('enroll a passkey on this account'),
      // Same credentials as the rest of this plugin (publishable or secret key
      // + the user's token), no extra route-level hook.
      //
      // No step-up here, and that is not an oversight: the step-up happens at
      // /passkey/register/start, and `consumeChallenge` binds this ceremony to it.
      // The challenge is single-use and scoped to (application, endUserId), so a
      // caller cannot invent one or replay somebody else's, it must have come
      // from a start call that already proved identity. Demanding a second factor
      // again here would only ask the user to re-enter a code mid-ceremony.
      schema: {
        tags: ['Public · Auth'],
        summary: 'Complete a passkey registration; stores the credential',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          required: ['response', 'expectedChallenge'],
          properties: {
            response: { type: 'object' },
            expectedChallenge: { type: 'string', minLength: 1, maxLength: 1024 },
            deviceName: { type: 'string', minLength: 1, maxLength: 120 },
          },
        },
        response: {
          // NOT `ref('Passkey')`: `authService.passkeyRegisterComplete` returns only
          // `{credentialId, deviceName}` (auth.service.ts), it never fetches `id`, `lastUsedAt`,
          // or `createdAt`, all of which `Passkey` requires. Modelled inline rather than forcing
          // a component that would over-promise fields this handler does not send.
          200: ok(
            {
              type: 'object',
              properties: {
                credentialId: { type: 'string' },
                deviceName: { type: 'string', nullable: true },
              },
              required: ['credentialId', 'deviceName'],
            },
            'The stored passkey.',
          ),
          ...errs({
            ...AUTHENTICATED_ERRORS,
            401: USER_SESSION_401 + ' Or WEBAUTHN_REGISTRATION_FAILED: the ceremony did not verify.',
            403: IMPERSONATION_403 + UNVERIFIED_403,
            409: 'WEBAUTHN_ALREADY_REGISTERED: this passkey is already registered.',
          }),
        },
      },
    },
    async (req) => {
      const body = PasskeyRegisterCompleteBody.parse(req.body);
      const result = await authService.passkeyRegisterComplete({
        application: req.application!,
        endUserId: req.endUser!.id,
        expectedChallenge: body.expectedChallenge,
        response: body.response as never,
        ...(body.deviceName !== undefined && { deviceName: body.deviceName }),
      });
      recordEndUserEvent(req, 'user.passkey_added', req.endUser!.id, {
        credentialId: result.credentialId,
      });
      return { success: true, data: result };
    },
  );

  app.get(
    '/passkeys',
    {
      schema: {
        tags: ['Public · Auth'],
        summary: 'List the current user\'s registered passkeys',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          // `authService.listPasskeys` selects exactly `{id, credentialId, deviceName,
          // lastUsedAt, createdAt}`, matches the corrected `Passkey` component field-for-field.
          200: okPage(ref('Passkey'), "A page of the current user's registered passkeys."),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...AUTHENTICATED_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await authService.listPasskeys(req.endUser!.id, { take, skip });
      return {
        success: true,
        data: paged(
          items.map((r) => ({
            id: r.id,
            credentialId: r.credentialId,
            deviceName: r.deviceName,
            lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
            createdAt: r.createdAt.toISOString(),
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.delete(
    '/passkeys/:id',
    {
      // Removing a factor is a credential change too: an operator who strips
      // the user's passkeys leaves them signing in with less than they chose.
      preHandler: refuseWhileImpersonating("remove this account's passkeys"),
      schema: {
        tags: ['Public · Auth'],
        summary: 'Remove a passkey from the current user',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(
            {
              type: 'object',
              properties: { deleted: { type: 'boolean' } },
              required: ['deleted'],
              description: '`deleted: false` when the id did not match any of this user\'s passkeys.',
            },
            'Deletion outcome.',
          ),
          ...errs({ ...AUTHENTICATED_ERRORS, 403: IMPERSONATION_403 }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
      const result = await authService.deletePasskey({
        application: req.application!,
        endUserId: req.endUser!.id,
        credentialRowId: params.id,
      });
      if (result.deleted) {
        recordEndUserEvent(req, 'user.passkey_removed', req.endUser!.id, {
          credentialRowId: params.id,
        });
      }
      return { success: true, data: result };
    },
  );

  app.get(
    '/sessions',
    {
      schema: {
        tags: ['Public · Auth'],
        summary: 'List the current user\'s active sessions (live refresh tokens)',
        description:
          'Returns active sessions ordered newest-first, with the User-Agent + IP captured ' +
          'at issue time. Use the returned `id` to revoke individual sessions via DELETE /sessions/:id. ' +
          '`current` marks the session the presented user token belongs to.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                createdAt: { type: 'string', format: 'date-time' },
                expiresAt: { type: 'string', format: 'date-time' },
                userAgent: { type: 'string', nullable: true },
                ip: { type: 'string', nullable: true },
                deviceId: {
                  type: 'string',
                  nullable: true,
                  description: 'The device this session is bound to, when the client sent a fingerprint.',
                },
                current: {
                  type: 'boolean',
                  description: 'True for the session the presented user token was minted from. At most one row is current.',
                },
              },
              required: ['id', 'createdAt', 'expiresAt', 'userAgent', 'ip', 'deviceId', 'current'],
            },
            "A page of the current user's active sessions (live refresh tokens), newest first.",
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...AUTHENTICATED_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await authService.listSessions(req.endUser!.id, { take, skip });
      return {
        success: true,
        data: paged(
          items.map((r) => ({
            id: r.id,
            createdAt: r.createdAt.toISOString(),
            expiresAt: r.expiresAt.toISOString(),
            userAgent: r.userAgent,
            ip: r.ip,
            deviceId: r.deviceId,
            current: req.userSessionId !== undefined && r.sessionId === req.userSessionId,
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.delete(
    '/sessions/:id',
    {
      schema: {
        tags: ['Public · Auth'],
        summary: 'Revoke one session by id. Idempotent.',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(
            {
              type: 'object',
              properties: { revoked: { type: 'boolean' } },
              required: ['revoked'],
              description: '`revoked: false` when the id did not match any active session for this user.',
            },
            'Revocation outcome.',
          ),
          ...errs({ ...AUTHENTICATED_ERRORS }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
      const result = await authService.revokeSession({
        application: req.application!,
        endUserId: req.endUser!.id,
        sessionId: params.id,
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/sign-out-everywhere',
    {
      // Takes no body at all, so the cap only decides how many bytes Fastify
      // reads before ignoring them. Its sibling /sign-out is capped; leaving
      // this one on the global 1 MiB would let a holder of any valid user
      // token push a megabyte per call at the parser.
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { allowWithoutMfaEnrollment: true },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Revoke every refresh token for the current user',
        description:
          'Used for "sign out of all devices" / suspected compromise. The caller\'s ' +
          'access token paired with it is refused on its next use; clear it client-side too.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(
            {
              type: 'object',
              properties: { revokedCount: { type: 'integer' } },
              required: ['revokedCount'],
            },
            'Every refresh token for this end-user was revoked.',
          ),
          ...errs({ ...AUTHENTICATED_ERRORS }),
        },
      },
    },
    async (req) => {
      const result = await authService.signOutEverywhere(req.endUser!.id);
      recordEndUserEvent(req, 'user.sessions_revoked', req.endUser!.id, {
        revokedCount: result.revokedCount,
      });
      return { success: true, data: result };
    },
  );
}
