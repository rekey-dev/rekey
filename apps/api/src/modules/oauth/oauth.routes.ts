/**
 * Public OAuth endpoints, used by the customers' apps to sign their
 * end-users in via Google / GitHub / etc.
 *
 *   POST /api/v1/auth/oauth/:provider/start    { state, ... }
 *     → { authorizationUrl }
 *     The customer's app redirects the browser to authorizationUrl. The
 *     `state` is the CSRF guard the customer must round-trip.
 *
 *   POST /api/v1/auth/oauth/:provider/callback { code }
 *     → { endUser, accessToken, refreshToken, ... }
 *     The customer's server hits this with the `code` query param it
 *     received at its registered redirectUri. We exchange + match-or-create
 *     + issue tokens.
 *
 * Admin endpoints (under /api/v1/tenant/applications/:id/oauth-config) live
 * in tenant-applications.routes.ts.
 */

import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ClientHintSchema, CLIENT_PLATFORMS, DeviceBindingRequestSchema } from '@rekey.dev/shared-types';
import { requestClient } from '../../lib/client-platform.js';
import { websiteClaim } from '../../lib/website-caller.js';
import { oauthService } from './oauth.service.js';
import {
  requirePublishableOrSecretKey,
  requireScope,
  requireScopeByMethod,
} from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { shapeSignInOutcome } from '../auth/auth.routes.js';
import { ok, okArray, errs, ref } from '../../lib/openapi.js';
import { CREDENTIAL_BODY_LIMIT, TOKEN_BODY_LIMIT } from '../../lib/body-limits.js';
import { authRateLimit } from '../../lib/rate-limit.js';
import { assertVerifiedForCredential } from '../auth/user-lifecycle.js';

const ProviderParam = z.object({ provider: z.string().min(1).max(40) });
const CODE_CHALLENGE_PATTERN = '^[A-Za-z0-9_-]{43}$';
const CODE_VERIFIER_PATTERN = '^[A-Za-z0-9._~-]{43,128}$';
const StartBody = z.object({
  state: z.string().min(1).max(512),
  redirectUri: z.string().min(1).max(2048).optional(),
  codeChallenge: z.string().regex(new RegExp(CODE_CHALLENGE_PATTERN)).optional(),
});
const CallbackBody = z.object({
  code: z.string().min(1).max(4096),
  redirectUri: z.string().min(1).max(2048).optional(),
  codeVerifier: z.string().regex(new RegExp(CODE_VERIFIER_PATTERN)).optional(),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});
/** One bucket per (caller, token): see the route's `rateLimit` config. */
function tokenExchangeRateLimitKey(req: FastifyRequest): string {
  const token = (req.body as { accessToken?: unknown } | undefined)?.accessToken;
  const subject = typeof token === 'string' ? createHash('sha256').update(token).digest('hex').slice(0, 32) : '-';
  return `auth:${req.apiKey?.id ?? req.application?.id ?? 'anon'}:token:${subject}`;
}

const TokenExchangeBody = z.object({
  // Printable ASCII: what a bearer token is, and nothing that can break out of
  // the Authorization header it is forwarded in.
  accessToken: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
  device: DeviceBindingRequestSchema.optional(),
  client: ClientHintSchema.optional(),
});

/**
 * Errors from `requirePublishableOrSecretKey` + `requireScope('auth:write')`,
 * every route in this module runs both as `onRequest` hooks.
 */
const KEY_ERRORS = {
  401:
    'API_KEY_MISSING: no `Authorization: Bearer` header; or API_KEY_INVALID: the secret ' +
    'key is unknown, revoked, or expired; or PUBLISHABLE_KEY_INVALID: the publishable key ' +
    'is unknown or was rotated out.',
  403:
    'IP_NOT_ALLOWED: caller IP is outside the secret key\'s IP allowlist; or ' +
    'ORIGIN_NOT_ALLOWED: the browser `Origin` is outside the publishable key\'s CORS ' +
    'allowlist; or API_KEY_SCOPE_INSUFFICIENT: the secret key lacks the `auth:write` scope.',
  429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.',
} as const;

/**
 * Additionally required by `oauthLinkRoutes`, `requireUserSession` runs after the key hooks.
 * The scope there is `auth:read` for GET and `auth:write` for the rest.
 */
const REDIRECT_URI_PROPERTY = {
  type: 'string',
  minLength: 1,
  maxLength: 2048,
  description:
    "Where the provider sends the browser back, in place of the redirect URI configured for it: one of the provider's " +
    "`additionalRedirectUris`, compared exactly, or this Application's hosted portal sign-in page " +
    '(`<PUBLIC_PORTAL_URL>/<slug>/oauth/callback`, or `https://<verified custom domain>/oauth/callback`) when the ' +
    "provider's `hostedPortal` is on. The provider console must list it too. Pass the same value when you start " +
    'the flow and when you send the code. Left out, the configured one is used. An `http` address on this ' +
    'computer also needs PKCE (`codeChallenge`, then `codeVerifier`).',
} as const;

const CODE_CHALLENGE_PROPERTY = {
  type: 'string',
  pattern: CODE_CHALLENGE_PATTERN,
  description:
    'PKCE: the base64url SHA-256 hash of a random `codeVerifier` your app keeps. Required when `redirectUri` is an ' +
    '`http` address on this computer, optional otherwise.',
} as const;

const CODE_VERIFIER_PROPERTY = {
  type: 'string',
  pattern: CODE_VERIFIER_PATTERN,
  description: 'PKCE: the `codeVerifier` whose hash was sent as `codeChallenge` when the flow started.',
} as const;

const REDIRECT_URI_400 =
  "; or OAUTH_REDIRECT_URI_NOT_ALLOWED: `redirectUri` is not one of the provider's `additionalRedirectUris`; or " +
  'OAUTH_PROVIDER_NOT_IN_PORTAL: it is the hosted portal page, but the operator has not turned on `hostedPortal` ' +
  'for this provider; or OAUTH_PKCE_REQUIRED: `redirectUri` is an `http` address on this computer and the PKCE ' +
  'field is missing';

const START_400 =
  REDIRECT_URI_400 +
  '; or OAUTH_PKCE_UNSUPPORTED: `codeChallenge` was sent and the OpenID Connect issuer does not support PKCE.';
const CODE_400 =
  REDIRECT_URI_400 + '; or OAUTH_CODE_VERIFIER_MISMATCH: the code was not started with this `codeVerifier`.';

const USER_SESSION_ERRORS = {
  401:
    `${KEY_ERRORS[401]}; or USER_TOKEN_MISSING: no \`X-Rekey-User-Token\` header; or ` +
    'USER_TOKEN_INVALID: the user token is invalid, expired, or wrongly signed; or ' +
    'USER_TOKEN_WRONG_APPLICATION: the token was issued by a different Application; or ' +
    'IMPERSONATION_SESSION_ENDED: the impersonation session behind this token has ended.',
  403: KEY_ERRORS[403].replace('the secret key lacks the `auth:write` scope.', 'the secret key lacks the scope the method needs (`auth:read` for GET, `auth:write` for every other method).'),
  429: KEY_ERRORS[429],
} as const;

export async function oauthRoutes(app: FastifyInstance): Promise<void> {
  // Pre-user OAuth login (start + callback), part of the public-bootstrap
  // surface, so a browser-only app reaches it with the publishable key. The
  // account-linking routes below also accept it: they are authorized by the
  // signed-in user's JWT (`requireUserSession`), not by the key tier.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireScope('auth:write'));

  app.post(
    '/:provider/start',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      schema: {
        tags: ['Public · OAuth'],
        summary: 'Get the authorization URL for an OAuth provider',
        description:
          'Returns the URL the browser should be redirected to. Pass an unguessable `state` to round-trip; verify it on callback before calling /callback here.',
        params: { type: 'object', properties: { provider: { type: 'string' } }, required: ['provider'] },
        body: {
          type: 'object',
          required: ['state'],
          properties: {
            state: { type: 'string', minLength: 1, maxLength: 512 },
            redirectUri: REDIRECT_URI_PROPERTY,
            codeChallenge: CODE_CHALLENGE_PROPERTY,
          },
        },
        security: [{ apiKey: [] }, { publishableKey: [] }],
        response: {
          // No redirect happens here, this route returns JSON. It is the
          // *customer's* app that redirects the end-user's browser to
          // `authorizationUrl`; the API never issues a 3xx itself.
          200: ok(
            {
              type: 'object',
              properties: { authorizationUrl: { type: 'string', format: 'uri' } },
              required: ['authorizationUrl'],
            },
            'The URL to redirect the browser to.',
          ),
          ...errs({
            400:
              'BAD_REQUEST: `state` is missing or too long; or OAUTH_PROVIDER_NOT_CONFIGURED: ' +
              'this Application has no config (or no client secret) for this provider' +
              START_400,
            ...KEY_ERRORS,
            404: 'OAUTH_PROVIDER_UNKNOWN: the provider is not registered (use google or github).',
          }),
        },
      },
    },
    async (req) => {
      const { provider } = ProviderParam.parse(req.params);
      const body = StartBody.parse(req.body);
      const url = await oauthService.buildAuthUrl({
        application: req.application!,
        providerName: provider,
        state: body.state,
        ...(body.redirectUri !== undefined && { redirectUri: body.redirectUri }),
        ...(body.codeChallenge !== undefined && { codeChallenge: body.codeChallenge }),
      });
      return { success: true, data: { authorizationUrl: url } };
    },
  );

  app.post(
    '/:provider/callback',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      schema: {
        tags: ['Public · OAuth'],
        summary: 'Exchange an OAuth code for a Rekey session',
        description:
          'Pass the `code` query param from the provider callback. Returns a fresh access+refresh pair for the matched-or-created EndUser. Verify state CSRF *before* calling.',
        params: { type: 'object', properties: { provider: { type: 'string' } }, required: ['provider'] },
        body: {
          type: 'object',
          required: ['code'],
          properties: {
            code: { type: 'string', minLength: 1, maxLength: 4096 },
            redirectUri: REDIRECT_URI_PROPERTY,
            codeVerifier: CODE_VERIFIER_PROPERTY,
            device: {
              type: 'object',
              required: ['fingerprint'],
              description:
                'Bind the session to a device (docs/devices.md). Optional unless the Application ' +
                'sets `authConfig.deviceBinding = "required"`.',
              properties: {
                fingerprint: { type: 'string', minLength: 8, maxLength: 256 },
                label: { type: 'string', minLength: 1, maxLength: 120 },
              },
            },
            client: {
              type: 'object',
              description: 'What the client is, recorded on the session. See docs/analytics.md.',
              properties: {
                platform: { type: 'string', enum: [...CLIENT_PLATFORMS] },
                appVersion: { type: 'string', pattern: '^[\\w.+-]{1,32}$' },
              },
            },
          },
        },
        security: [{ apiKey: [] }, { publishableKey: [] }],
        response: {
          // No redirect, this route returns JSON (a session, or an MFA
          // challenge). The customer's *server* calls it after their app
          // already received `code` at their own registered redirect URI.
          200: ok(
            ref('SignInOutcome'),
            'Either a finished session, or `mfaRequired: true` + a challenge token to ' +
              'exchange at POST /api/v1/auth/mfa-verify.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR: `code` is missing or too long; or ' +
              'OAUTH_PROVIDER_NOT_CONFIGURED: this Application has no config (or no client ' +
              'secret) for this provider; or OAUTH_NO_EMAIL: the provider did not return an ' +
              'email, so a new user cannot be created' +
              CODE_400,
            401:
              `${KEY_ERRORS[401]}; or OAUTH_IDENTITY_WRONG_APPLICATION: defence-in-depth, ` +
              'should be unreachable via normal flows; or OAUTH_EMAIL_NOT_VERIFIED: the ' +
              'provider did not verify the email and a local account with that email already ' +
              'exists (sign in with it, then link this provider explicitly instead).',
            403:
              `${KEY_ERRORS[403]}; or SIGNUP_DISABLED: this Application does not allow new ` +
              'sign-ups; or SIGNUP_REQUIRES_SECRET_KEY: OAuth-first sign-up needs a ' +
              'secret-key caller on this Application; or TENANT_QUOTA_EXCEEDED: the ' +
              "workspace's end-user limit would be exceeded by creating this user.",
            404: 'OAUTH_PROVIDER_UNKNOWN: the provider is not registered (use google or github).',
            429: KEY_ERRORS[429],
          }),
        },
      },
    },
    async (req) => {
      const { provider } = ProviderParam.parse(req.params);
      const body = CallbackBody.parse(req.body);
      const client = requestClient(req, body.client);
      const outcome = await oauthService.handleCallback({
        application: req.application!,
        providerName: provider,
        code: body.code,
        ...(body.redirectUri !== undefined && { redirectUri: body.redirectUri }),
        ...(body.codeVerifier !== undefined && { codeVerifier: body.codeVerifier }),
        device: {
          userAgent: client.userAgent,
          ip: req.ip || null,
          fingerprint: body.device?.fingerprint ?? null,
          label: body.device?.label ?? null,
          client,
          internalCaller: req.internalCaller,
          website: websiteClaim(req),
        },
        // Signup policy: refuse OAuth-first user creation via a pub key in
        // `secret_only` apps (and entirely in `invite_only`).
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: shapeSignInOutcome(outcome) };
    },
  );

  app.post(
    '/:provider/token-exchange',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      // Every call makes Rekey ask the issuer, so one token gets the tight
      // auth cap. Keyed on the token, not the caller: the caller is usually a
      // backend signing in all of its users from one address with one key, and
      // a per-caller cap would be a cap on the whole Application. Different
      // tokens stay bounded by the per-Application auth ceiling.
      config: { rateLimit: { ...authRateLimit(10), keyGenerator: tokenExchangeRateLimitKey, allowList: () => false } },
      schema: {
        tags: ['Public · OAuth'],
        summary: "Exchange the identity provider's access token for a Rekey session",
        description:
          'For an app that signed its user in against the identity provider directly and holds that ' +
          "provider's access token. Rekey asks the provider's UserInfo endpoint whose token it is and signs " +
          'that identity in, on the same account a code sign-in reaches. Off unless the operator set ' +
          '`tokenExchangeAudiences` for the provider. A token is accepted once. Send it in the body only.',
        params: { type: 'object', properties: { provider: { type: 'string' } }, required: ['provider'] },
        body: {
          type: 'object',
          required: ['accessToken'],
          properties: {
            accessToken: {
              type: 'string',
              minLength: 1,
              maxLength: 4096,
              pattern: '^[\\x21-\\x7e]+$',
              description: 'Printable ASCII, no spaces.',
            },
            device: {
              type: 'object',
              required: ['fingerprint'],
              description:
                'Bind the session to a device (docs/devices.md). Optional unless the Application ' +
                'sets `authConfig.deviceBinding = "required"`.',
              properties: {
                fingerprint: { type: 'string', minLength: 8, maxLength: 256 },
                label: { type: 'string', minLength: 1, maxLength: 120 },
              },
            },
            client: {
              type: 'object',
              properties: {
                platform: { type: 'string', enum: [...CLIENT_PLATFORMS] },
                appVersion: { type: 'string', pattern: '^[\\w.+-]{1,32}$' },
              },
            },
          },
        },
        security: [{ apiKey: [] }, { publishableKey: [] }],
        response: {
          200: ok(
            ref('SignInOutcome'),
            'Either a finished session, or `mfaRequired: true` + a challenge token to ' +
              'exchange at POST /api/v1/auth/mfa-verify.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR: `accessToken` is missing, too long or not printable ASCII; or ' +
              'OAUTH_PROVIDER_NOT_CONFIGURED: this Application has no config for this provider; or ' +
              'OAUTH_TOKEN_EXCHANGE_UNSUPPORTED: the issuer publishes no UserInfo endpoint.',
            401:
              `${KEY_ERRORS[401]}; or OAUTH_ACCESS_TOKEN_REJECTED: the provider did not accept the token; or ` +
              'OAUTH_ACCESS_TOKEN_AUDIENCE: the token was not issued to a listed party; or ' +
              'OAUTH_ACCESS_TOKEN_REUSED: the token was already exchanged; or OAUTH_EMAIL_NOT_VERIFIED: the ' +
              'provider did not vouch for the email and this identity is not yet known; or ' +
              'OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY: the account with this email is linked to a different ' +
              'account at the same provider.',
            403:
              `${KEY_ERRORS[403]}; or OAUTH_TOKEN_EXCHANGE_DISABLED: the operator has not enabled the ` +
              'exchange for this provider; or SIGNUP_DISABLED / SIGNUP_REQUIRES_SECRET_KEY / ' +
              'TENANT_QUOTA_EXCEEDED, as for /callback.',
            404: 'OAUTH_PROVIDER_UNKNOWN: the provider is not registered.',
            429: KEY_ERRORS[429],
            502:
              'OAUTH_USERINFO_FAILED: the provider could not be asked. Retry; or OAUTH_ID_TOKEN_INVALID: the ' +
              'provider accepted the token but its answer carried no subject.',
            503: 'The single-use store could not be reached, so the token was not accepted. Retry.',
          }),
        },
      },
    },
    async (req) => {
      const { provider } = ProviderParam.parse(req.params);
      const body = TokenExchangeBody.parse(req.body);
      const client = requestClient(req, body.client);
      const outcome = await oauthService.exchangeAccessToken({
        application: req.application!,
        providerName: provider,
        accessToken: body.accessToken,
        device: {
          userAgent: client.userAgent,
          ip: req.ip || null,
          fingerprint: body.device?.fingerprint ?? null,
          label: body.device?.label ?? null,
          client,
          internalCaller: req.internalCaller,
          website: websiteClaim(req),
        },
        ...(req.authKind !== undefined && { authKind: req.authKind }),
      });
      return { success: true, data: shapeSignInOutcome(outcome) };
    },
  );
}

/**
 * Authenticated OAuth account-linking surface.
 *
 *   GET    /api/v1/auth/oauth/identities
 *     List the providers linked to the current end-user.
 *
 *   POST   /api/v1/auth/oauth/:provider/link/start    { state }
 *     Same as unauthenticated /start but the customer's app should track
 *     the state in the user's session so they know to call /link/complete
 *     (rather than /callback) on return.
 *
 *   POST   /api/v1/auth/oauth/:provider/link/complete { code }
 *     Attach the provider identity to the *currently authenticated*
 *     user. Refuses on unverified emails (account-takeover guard) or
 *     when the provider account is already linked to a different user.
 *
 *   DELETE /api/v1/auth/oauth/:provider
 *     Remove the link. Refuses if it would leave the account with no
 *     sign-in method (no password + no other OAuth), lockout guard.
 */
export async function oauthLinkRoutes(app: FastifyInstance): Promise<void> {
  // Same credential tier as the `/:provider/start` + `/callback` sign-in
  // siblings. `requireUserSession` is the gate: linking always targets
  // `req.endUser`, so OAuth sign-in and OAuth linking are reachable from the
  // same browser client instead of only the former.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  // Listing your own linked providers needs `auth:read`; linking and
  // unlinking need `auth:write`.
  app.addHook('onRequest', requireScopeByMethod({ read: 'auth:read', write: 'auth:write' }));
  app.addHook('onRequest', requireUserSession);

  app.get(
    '/identities',
    {
      schema: {
        tags: ['Public · OAuth'],
        summary: 'List OAuth providers linked to the current user',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          // Bounded by construction, the set of OAuth providers a deployment
          // registers, not tenant data. A bare array is correct here.
          200: okArray(
            {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                providerAccountId: { type: 'string' },
                email: { type: 'string', format: 'email', nullable: true },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: ['provider', 'providerAccountId', 'email', 'createdAt'],
            },
            'The OAuth identities linked to the current user.',
          ),
          ...errs(USER_SESSION_ERRORS),
        },
      },
    },
    async (req) => ({
      success: true,
      data: (await oauthService.listIdentities(req.endUser!.id)).map((i) => ({
        ...i,
        createdAt: i.createdAt.toISOString(),
      })),
    }),
  );

  app.post(
    '/:provider/link/start',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      schema: {
        tags: ['Public · OAuth'],
        summary: 'Begin an OAuth link flow for the current user',
        params: { type: 'object', properties: { provider: { type: 'string' } }, required: ['provider'] },
        body: {
          type: 'object',
          required: ['state'],
          properties: {
            state: { type: 'string', minLength: 1, maxLength: 512 },
            redirectUri: REDIRECT_URI_PROPERTY,
            codeChallenge: CODE_CHALLENGE_PROPERTY,
          },
        },
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          // No redirect, returns JSON, same contract as the unauthenticated
          // /:provider/start above.
          200: ok(
            {
              type: 'object',
              properties: { authorizationUrl: { type: 'string', format: 'uri' } },
              required: ['authorizationUrl'],
            },
            'The URL to redirect the browser to.',
          ),
          ...errs({
            400:
              'BAD_REQUEST: `state` is missing or too long; or OAUTH_PROVIDER_NOT_CONFIGURED: ' +
              'this Application has no config (or no client secret) for this provider' +
              START_400,
            ...USER_SESSION_ERRORS,
            404: 'OAUTH_PROVIDER_UNKNOWN: the provider is not registered (use google or github).',
          }),
        },
      },
    },
    async (req) => {
      const { provider } = ProviderParam.parse(req.params);
      const body = StartBody.parse(req.body);
      assertVerifiedForCredential(req.endUser!, 'link a sign-in provider');
      const url = await oauthService.buildLinkAuthUrl({
        application: req.application!,
        providerName: provider,
        state: body.state,
        ...(body.redirectUri !== undefined && { redirectUri: body.redirectUri }),
        ...(body.codeChallenge !== undefined && { codeChallenge: body.codeChallenge }),
      });
      return { success: true, data: { authorizationUrl: url } };
    },
  );

  // Linking and unlinking change which credentials can sign the end-user in
  // later, so an impersonated session is refused, like password, MFA and
  // passkey changes. A provider identity the operator controls, linked during
  // a 5-minute impersonation, would sign in as the end-user indefinitely.
  app.post(
    '/:provider/link/complete',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      preHandler: refuseWhileImpersonating('link a sign-in provider to this account'),
      schema: {
        tags: ['Public · OAuth'],
        summary: 'Complete an OAuth link: attaches the provider identity to the current user',
        params: { type: 'object', properties: { provider: { type: 'string' } }, required: ['provider'] },
        body: {
          type: 'object',
          required: ['code'],
          properties: {
            code: { type: 'string', minLength: 1, maxLength: 4096 },
            redirectUri: REDIRECT_URI_PROPERTY,
            codeVerifier: CODE_VERIFIER_PROPERTY,
          },
        },
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                providerAccountId: { type: 'string' },
                alreadyLinked: {
                  type: 'boolean',
                  description: 'True when this provider account was already linked to this same user (idempotent).',
                },
              },
              required: ['provider', 'providerAccountId', 'alreadyLinked'],
            },
            'The link result.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR: `code` is missing or too long; or ' +
              'OAUTH_PROVIDER_NOT_CONFIGURED: this Application has no config (or no client ' +
              'secret) for this provider' +
              CODE_400,
            401:
              `${USER_SESSION_ERRORS[401]}; or OAUTH_EMAIL_NOT_VERIFIED: the provider did ` +
              'not verify the email; refusing to link.',
            403: USER_SESSION_ERRORS[403],
            404: 'OAUTH_PROVIDER_UNKNOWN: the provider is not registered (use google or github).',
            409: 'OAUTH_IDENTITY_TAKEN: this provider account is already linked to a different user.',
            429: USER_SESSION_ERRORS[429],
          }),
        },
      },
    },
    async (req) => {
      const { provider } = ProviderParam.parse(req.params);
      const body = CallbackBody.parse(req.body);
      assertVerifiedForCredential(req.endUser!, 'link a sign-in provider');
      const result = await oauthService.linkIdentity({
        application: req.application!,
        providerName: provider,
        code: body.code,
        ...(body.redirectUri !== undefined && { redirectUri: body.redirectUri }),
        ...(body.codeVerifier !== undefined && { codeVerifier: body.codeVerifier }),
        endUserId: req.endUser!.id,
      });
      return { success: true, data: result };
    },
  );

  app.delete(
    '/:provider',
    {
      preHandler: refuseWhileImpersonating('remove a sign-in provider from this account'),
      schema: {
        tags: ['Public · OAuth'],
        summary: 'Remove an OAuth provider from the current user. Refuses if it would lock the account out.',
        params: { type: 'object', properties: { provider: { type: 'string' } }, required: ['provider'] },
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                unlinked: {
                  type: 'boolean',
                  description: 'False when this provider was not linked to begin with.',
                },
              },
              required: ['unlinked'],
            },
            'The unlink result.',
          ),
          ...errs({
            ...USER_SESSION_ERRORS,
            404: 'END_USER_NOT_FOUND: the current user no longer exists in this Application.',
            409:
              'OAUTH_UNLINK_WOULD_LOCK_OUT: removing this provider would leave the account ' +
              'with no way to sign in (no password and no other linked provider).',
          }),
        },
      },
    },
    async (req) => {
      const { provider } = ProviderParam.parse(req.params);
      const result = await oauthService.unlinkIdentity({
        application: req.application!,
        providerName: provider,
        endUserId: req.endUser!.id,
      });
      return { success: true, data: result };
    },
  );
}
