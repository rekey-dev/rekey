/**
 * Tenant-scoped admin endpoints.
 *
 * These are the routes the panel calls day-to-day. Same operations as
 * /api/v1/admin/applications/* but scoped to the operator's active workspace,
 * they only see / mutate Applications that belong to their Tenant.
 *
 * Implementation strategy: lean on the existing services
 * (`applicationsService`, `apiKeysService`, `plansService`,
 * `couponsService`) and just enforce the tenant-ownership guard at the
 * route layer. We deliberately don't duplicate service logic.
 */

import { contactsForExport } from '../contacts/contact-erasure.service.js';
import { personAddresses } from './end-user-erasure.service.js';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { applicationsService } from '../applications/applications.service.js';
import { buildTokenUrl, defaultAuthLinkPage } from '../../lib/app-url.js';
import { portalDomainRecord, verifyPortalDomain } from '../applications/portal-domain.js';
import {
  APPLICATION_LIST_SORTS,
  APPLICATION_LIST_STATUSES,
  ApplicationListFilterQuery,
  applicationSummaries,
  listApplications,
  type ApplicationSummary,
  type RowSet,
} from '../applications/application-list.js';
import { apiKeysService } from '../api-keys/api-keys.service.js';
import { assertMayMintScopes } from '../api-keys/elevated-scopes.js';
import { serializePlans, withPrices } from '../plans/plan-dto.js';
import { plansService } from '../plans/plans.service.js';
import { PLAN_PRICE_JSON_SCHEMA, PlanPriceBody, assertNoRemovedPlanFields } from '../plans/plan-body.js';
import { PLAN_LOCAL_PRICES, PLAN_LOCAL_PRICES_DESCRIPTION, PlanLocalPricesBody } from '../plans/local-prices.js';
import { couponsTenantRoutes } from '../coupons/coupons.tenant.routes.js';
import { referralsTenantRoutes } from '../referrals/referrals.tenant.routes.js';
import {
  billingCredentialsService,
  type BillingProviderName,
} from '../billing/credentials.service.js';
import {
  refreshWebhookAfterEdit,
  registerProviderWebhook,
  webhookStateBeforeEdit,
  type WebhookRefresh,
} from '../billing/webhook-registration.js';
import {
  providerNameSchema,
  registryNames,
  getModule,
  credentialDataSchema,
  providerDescriptor,
} from '../billing/providers/registry.js';
import { billingStatsService } from '../billing/stats.service.js';
import { subscriptionOwnPrice } from '../billing/subscription-price.js';
import { unappliedPaymentsService } from '../billing/unapplied-payments.service.js';
import { oauthService } from '../oauth/oauth.service.js';
import { assertAppleConfig } from '../oauth/providers/apple.js';
import { licensesService } from '../licenses/licenses.service.js';
import { subscriptionEndedAmong } from '../licenses/licence-ends-with-subscription.js';
import { emailLicenceKey } from '../licenses/licence-ready-email.js';
import { usageService } from '../usage/usage.service.js';
import { creditsService } from '../credits/credits.service.js';
import { logCreditsGranted } from '../billing/money-events.js';
import { prisma } from '../../lib/prisma.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { TENANT_PAYMENT_JSON_SCHEMA, TENANT_PAYMENT_SELECT, toTenantPayments } from '../billing/tenant-payments.js';
import { listApiRequests } from '../../lib/request-log.js';
import type { LicenseKind } from '@prisma/client';
import { isSupportGrantRole, AppEnvironmentSchema, AuthConfigSchema, BillingConfigSchema, BillingProviderSchema, GrantCreditsRequestSchema, ProductTemplateSchema, ONBOARDING_STATUSES, SIGNUP_DOMAIN_LIST_MAX, SUPPORT_CREDIT_GRANT_MAX, SignupRestrictionsSchema, OAUTH_ADDITIONAL_REDIRECT_URIS_MAX, OAuthRedirectUriSchema, WEBSITE_ORIGINS_MAX, WebsiteOriginSchema } from '@rekey.dev/shared-types';
import { RekeyError } from '../../lib/error.js';
import { refuseUnsafePortalBranding } from '../../lib/branding.js';
import { isPlainHttp, plainHttpRefused, urlNotHttps } from '../../lib/ssrf-guard.js';
import { hashPassword } from '../../lib/passwords.js';
import { assertMetadataWithinLimit } from '../../lib/metadata-limit.js';
import { assertEndUserQuota } from '../../lib/tenant-limits.js';
import { entitlementOverridesService } from '../billing/entitlement-overrides.service.js';
import { reconcileSeatsForSubscription } from '../billing/seat-reconciler.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import { mfaService } from '../mfa/mfa.service.js';
import { enqueueUserUpdated, userSnapshot } from '../auth/user-lifecycle.js';
import { applicationRolesService } from '../application-roles/application-roles.service.js';
import { organizationRolesService } from '../organization-roles/organization-roles.service.js';
import { organizationsService } from '../organizations/organizations.service.js';
import { entitlementsService } from '../billing/entitlements.service.js';
import { requireTenantRole } from '../../middleware/tenant-session.js';
import { requireSessionOrOptedInToken } from '../../middleware/operator-auth.js';
import {
  ensureAppAccess,
  appAccessScope,
  redactApplicationForBilling,
  withBillingDefaults,
  applicationPayload,
  supportApplicationPayload,
  type AppAccess,
} from '../../lib/app-access.js';
import { PasskeySettingsSchema } from '../../lib/passkey-settings.js';
import {
  accessContextFromRequest,
  effectiveApplicationScopes,
  scopeDenied,
} from '../../lib/access-context.js';
import { recordSecurityEvent, requestContext, withActorEmails } from '../../lib/security-events.js';
import { refreshCorsOrigins } from '../../lib/cors-origins.js';
import { mcpIssuer } from '../mcp/oauth.service.js';
import { mcpResourceSettingsRoutes } from '../mcp/mcp-resources.routes.js';
import { portalBaseOrigin } from '../../lib/portal-origins.js';
import { eraseEndUser } from './end-user-erasure.service.js';
import { withoutBanReason } from '../end-user-bans/end-user-bans.service.js';
import { operatorActorOf } from '../end-user-bans/end-user-bans.routes.js';
import { operatorSupportActor } from '../support-cases/support-case-writes.js';
import { deleteEndUserRows } from '../end-users/delete-end-user.js';
import { billingService } from '../billing/billing.service.js';
import { subscriptionGrantsService } from '../billing/grant.service.js';
import { isApplyStale, subscriptionImportService } from '../billing/import.service.js';
import { env } from '../../config/env.js';
import {
  clearFailures,
  euLoginLockScope,
  getScopeLockState,
  LOGIN_POLICY,
} from '../../lib/brute-force.js';
import {
  listActiveSessions,
  revokeAllForEndUser,
  revokeSessionForEndUser,
} from '../../lib/refresh-tokens.js';
import { authService, deliverVerificationEmail } from '../auth/auth.service.js';
import { authRateLimit, globalRateLimitMax } from '../../lib/rate-limit.js';
import { positiveBoundedInt } from '../../lib/bounded-int.js';
import { ok, okPage, okArray, errs, ref, type JsonSchema } from '../../lib/openapi.js';
import { CREDENTIAL_BODY_LIMIT } from '../../lib/body-limits.js';
import { endUserListOrder } from '../end-users/list-order.js';
import { END_USER_LIST_SELECT, endUserListRow } from '../end-users/list-rows.js';
import { listDunningCases } from '../billing/dunning-cases.js';
import { mayReadRawIps, operatorIpProjection } from '../../lib/ip-mask.js';
import { END_USER_LIST_FILTER_JSON_SCHEMA, EndUserListFilterQuery, endUserListWhere } from '../end-users/list-filters.js';
import { billingEventsForExport } from '../billing-log/index.js';
import { authEmailCappedError } from '../email/auth-email-caps.js';
import { assertOperatorVerifiedForCredential } from '../tenant-auth/operator-claim.js';

const ImportRunBody = z.object({
  provider: z.string().min(1).max(40),
  matchStrategy: z.enum(['email', 'email_or_create']).default('email'),
});

/** One import run, as the routes return it. */
const IMPORT_RUN: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    applicationId: { type: 'string' },
    provider: { type: 'string' },
    mode: { type: 'string', enum: ['dry_run', 'applied'] },
    status: {
      type: 'string',
      enum: ['queued', 'running', 'ready', 'applying', 'applied', 'failed'],
    },
    matchStrategy: { type: 'string', enum: ['email', 'email_or_create'] },
    startedBy: { type: 'string' },
    counts: { type: 'object', additionalProperties: true },
    error: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    completedAt: { type: 'string', format: 'date-time', nullable: true },
    heartbeatAt: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description: 'Last sign of life from the apply working on this run.',
    },
    stale: {
      type: 'boolean',
      description:
        '`applying` with no heartbeat for five minutes: the apply was interrupted. Applying the run ' +
        'again resumes it from the rows not yet applied.',
    },
  },
  required: ['id', 'applicationId', 'provider', 'mode', 'status', 'matchStrategy', 'createdAt', 'stale'],
};

const IMPORT_ITEM: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    externalId: { type: 'string' },
    email: { type: 'string', nullable: true },
    planRef: { type: 'string', nullable: true },
    outcome: {
      type: 'string',
      enum: ['match', 'create', 'skip_no_plan', 'skip_active', 'skip_invalid', 'error'],
    },
    endUserId: { type: 'string', nullable: true },
    planSlug: { type: 'string', nullable: true },
    subscriptionId: { type: 'string', nullable: true },
    detail: {
      type: 'object',
      additionalProperties: true,
      description: 'Why this row was decided the way it was, the refusal, and what to do about it.',
    },
  },
  required: ['id', 'externalId', 'outcome', 'detail'],
};

const IMPORT_RUN_WITH_ITEMS: JsonSchema = {
  type: 'object',
  properties: {
    run: IMPORT_RUN,
    items: {
      type: 'object',
      properties: {
        items: { type: 'array', items: IMPORT_ITEM },
        page: { type: 'object', additionalProperties: true },
      },
      required: ['items', 'page'],
    },
  },
  required: ['run', 'items'],
};

/**
 * Why an operator did something to somebody. Optional on the verification
 * re-send, required on the password reset: both put mail in a real inbox that
 * nobody asked for, and at the recipient's end that is indistinguishable from
 * an attacker who reached the panel, but a reset mail is the one that actually
 * hands over an account, so it does not go out unexplained.
 */
const SupportReasonBody = z.object({ reason: z.string().min(1).max(280).optional() });
const SupportReasonRequiredBody = z.object({ reason: z.string().min(1).max(280) });

/**
 * One live refresh token, as an operator sees it. Same shape the end-user's own
 * `GET /auth/sessions` returns, one session is one concept, and two surfaces
 * describing it differently is how an operator and a customer end up comparing
 * screens that disagree.
 */
const END_USER_SESSION: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    createdAt: { type: 'string', format: 'date-time' },
    expiresAt: { type: 'string', format: 'date-time' },
    userAgent: { type: 'string', nullable: true },
    ip: {
      type: 'string',
      nullable: true,
      description: 'In full only for OWNER or ADMIN holding `activity:read`; otherwise masked to the /24 (IPv4) or /48 (IPv6) network, for example `203.0.113.0/24`.',
    },
    deviceId: {
      type: 'string',
      nullable: true,
      description: 'The device this session is bound to, when the client sent a fingerprint.',
    },
  },
  required: ['id', 'createdAt', 'expiresAt', 'userAgent', 'ip', 'deviceId'],
};

/**
 * Operator subscription grant. The subscriber is the path's end-user, so
 * unlike the super-admin route there is no `endUserId`-xor-`email` to settle:
 * the URL already answered "who".
 *
 * `currentPeriodEnd` stays a string here and is converted at the call site,
 * the service takes a Date, and parsing it in two places is how the two
 * disagree about time zones.
 */
const GrantSubscriptionBody = z.object({
  planSlug: z.string().min(1).max(40),
  organizationId: z.string().min(1).max(64).optional(),
  currentPeriodEnd: z.string().datetime().optional(),
  note: z.string().max(500).optional(),
  currency: z.string().length(3).optional(),
});

/**
 * Cancel defaults to period end, matching what the end-user's own self-service
 * path does to the same row. Two operator-visible cancels disagreeing about
 * the same subscription is a bug this codebase has already had once.
 */
const CancelSubscriptionBody = z.object({
  atPeriodEnd: z.boolean().optional(),
});

/**
 * Same shape and the same 201/200 split as the super-admin grant route. The row
 * reads ACTIVE either way, so the status code and `activated` are the only two
 * things telling a retrying caller "I did this" from "it was already so", and
 * two grant routes disagreeing about which code means which would make both
 * useless.
 */
const GRANT_RESULT: JsonSchema = {
  type: 'object',
  properties: {
    subscription: ref('Subscription'),
    activated: {
      type: 'boolean',
      description: 'True when THIS call activated the subscription and emitted `subscription.activated`.',
    },
  },
  required: ['subscription', 'activated'],
};

/**
 * OpenAPI/Fastify body schema for the auth-config patch.
 *
 * Deliberately a SECOND declaration alongside `AUTH_CONFIG_PATCH_BODY`, not a
 * generated view of it: this one carries the prose that documents each switch
 * for anyone reading the published spec, and zod carries the validation. What
 * they must not do is disagree about which fields EXIST.
 *
 * They did. This schema omitted `hostedAuthorizeUrl` while the zod body
 * accepted it, and there is no `additionalProperties: false` here, so the
 * field worked perfectly and was invisible in `openapi.json`, undiscoverable
 * to every generated client. That is the same failure that was reported from
 * outside when the organization-role catalog shipped against a stale spec: a
 * feature nobody can call from a generated client is not shipped.
 *
 * Exported so the parity test can compare its keys against the zod body.
 */
export const AUTH_CONFIG_PATCH_BODY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    methods: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 40 } },
    passwordMinLength: { type: 'integer', minimum: 8, maximum: 128 },
    redirectUrls: { type: 'array', items: { type: 'string', format: 'uri' } },
    appUrl: {
      // `nullable: true`, not `type: ['string', 'null']`. The draft-07
      // type-array form is not valid OpenAPI 3.0 (what this document
      // declares), so it made the published openapi.json fail every
      // real validator. Fastify's ajv treats the two identically at
      // runtime, so this is a spelling change, not a contract change.
      type: 'string',
      nullable: true,
      description:
        "Base URL of your own application, what transactional emails link back to " +
        '(the welcome mail CTA, and the base for reset/verify/magic-link URLs when the ' +
        'SDK call does not supply one). Send null or "" to clear it. When unset, and ' +
        'nothing else resolves (first redirectUrl origin, then DEFAULT_APP_URL), emails ' +
        'render WITHOUT the call-to-action button rather than with a broken link.',
    },
    hostedAuthorizeUrl: {
      // `nullable: true`, for the same OpenAPI 3.0 reason as `appUrl` above.
      type: 'string',
      nullable: true,
      description:
        "Where to send the browser for the sign-in half of this application's OpenID " +
        'Connect flow, instead of the built-in email + password page. Send null or "" ' +
        'to turn delegation off. The API refuses to delegate to its own authorize ' +
        'endpoint, so a misconfiguration cannot loop the browser.',
    },
    organizationsEnabled: { type: 'boolean' },
    passwordBreachCheckEnabled: { type: 'boolean', description: 'HIBP Pwned-Passwords breach check at sign-up/reset/change. Default true.' },
    sendVerificationEmailOnSignUp: {
      type: 'boolean',
      description:
        'Send the email-verification link automatically on password sign-up, alongside the welcome mail. Default true. Delivery is best-effort, a failed send never fails the sign-up.',
    },
    requireEmailVerification: {
      type: 'boolean',
      description:
        'Refuse password sign-in with 403 EMAIL_NOT_VERIFIED until the end-user confirms their address. Default false; turning it on applies to existing unverified accounts immediately.',
    },
    welcomeEmail: {
      type: 'string',
      enum: ['on_signup', 'on_verified', 'off'],
      description:
        'When a new account gets the welcome mail. on_signup (default): at creation, except that with requireEmailVerification on an unverified address waits for its first verification. on_verified: always waits for a verified address. off: never.',
    },
    signupEnabled: { type: 'boolean', description: 'Legacy alias for signupMode (false ⇔ invite_only). Prefer signupMode.' },
    signupMode: {
      type: 'string',
      enum: ['public', 'secret_only', 'invite_only'],
      description:
        'Who may create end-users: public (any key), secret_only (server-side secret key only, publishable key refused with SIGNUP_REQUIRES_SECRET_KEY), or invite_only (no public sign-up).',
    },
    signupRestrictions: {
      type: 'object',
      nullable: true,
      description:
        'Which email domains may self sign-up (password sign-up, a magic link for a new ' +
        'address, a first OAuth sign-in). Replaces the stored rules as a whole; null removes ' +
        'them. A refused address gets 403 SIGNUP_EMAIL_DOMAIN_NOT_ALLOWED, and the magic-link ' +
        'request answers as if it sent. Operator-created and imported users are not checked. ' +
        'Entries are lowercased and internationalised names stored as punycode.',
      properties: {
        allowedDomains: {
          type: 'array',
          maxItems: SIGNUP_DOMAIN_LIST_MAX,
          items: { type: 'string', maxLength: 260 },
          description:
            'When non-empty, only these domains may sign up. `example.com` matches that domain ' +
            'only; `*.example.com` matches its subdomains and not the domain itself.',
        },
        blockedDomains: {
          type: 'array',
          maxItems: SIGNUP_DOMAIN_LIST_MAX,
          items: { type: 'string', maxLength: 260 },
          description: 'Domains that may never sign up, same matching rules. Wins over allowedDomains.',
        },
        blockDisposable: {
          type: 'boolean',
          description:
            'Refuse throwaway-inbox domains (and their subdomains) from the list vendored with ' +
            'this release.',
        },
      },
    },
    mfa: { type: 'string', enum: ['off', 'optional', 'required'], description: 'End-user 2FA policy.' },
    mcpEnabled: { type: 'boolean', description: 'Expose a hosted MCP server + OAuth AS for this app.' },
    oidcEnabled: {
      type: 'boolean',
      description:
        'Act as an OpenID Connect provider: serve /.well-known/openid-configuration, ' +
        'issue an id_token when the openid scope is granted, and expose /oauth/userinfo. ' +
        'Independent of mcpEnabled. The `email` scope additionally needs ' +
        'requireEmailVerification, Rekey will not assert an address nobody proved.',
    },
    dynamicClientRegistration: {
      type: 'boolean',
      description:
        'Allow anyone to register an OAuth client with POST /oauth/register (RFC 7591 ' +
        'open registration). Default true, MCP clients self-register and there is no ' +
        'operator-side client-creation surface yet. Turn it off once your relying ' +
        'parties are registered: open registration on a public IdP lets anyone put a ' +
        "password prompt on this deployment's issuer origin.",
    },
    deviceAuthorizationEnabled: {
      type: 'boolean',
      description:
        'Let a CLI, a TV or any app that cannot open a browser sign a user in with a code ' +
        'typed on another device (RFC 8628). Default false. Needs mcpEnabled or oidcEnabled.',
    },
    tokenAlg: {
      type: 'string',
      enum: ['HS256', 'RS256'],
      description:
        'Signature alg for NEW end-user access tokens. RS256 tokens verify offline ' +
        'against GET /.well-known/jwks.json; HS256 (default) requires the API. ' +
        'Switching never breaks outstanding tokens, the API verifies both.',
    },
    deviceBinding: {
      type: 'string',
      enum: ['optional', 'required'],
      description:
        'Whether primary sign-in flows must carry a `device` binding. `optional` (default) ' +
        'records a device when the client sends one; `required` refuses password, OAuth, ' +
        'magic-link, passkey and MFA sign-in without one (DEVICE_FINGERPRINT_REQUIRED). ' +
        'Refresh is never gated. See docs/devices.md.',
    },
    deviceRelease: {
      type: 'string',
      enum: ['self_service', 'server_only'],
      description:
        'Who may release a device to free its slot. `self_service` (default) lets the ' +
        'end-user release their own with DELETE /users/me/devices/:id. `server_only` refuses ' +
        'that call from a publishable key (DEVICE_SELF_RELEASE_DISABLED), so a release goes ' +
        'through the operator panel or a secret key. Only meaningful with deviceBinding ' +
        '`required`. See docs/devices.md.',
    },
    deviceOverLimit: {
      type: 'string',
      enum: ['keep', 'release_oldest', 'release_newest'],
      description:
        'What happens to the ACTIVE devices an end-user holds beyond `max_devices` once that ' +
        'limit drops below their count. `keep` (default) leaves them signed in and only ' +
        'refuses new ones. `release_oldest` and `release_newest` release the surplus, ordered ' +
        'by when each device was first seen, the next time any of the end-user\'s devices ' +
        'signs in or refreshes. See docs/devices.md.',
    },
    websiteOrigins: {
      type: 'array',
      maxItems: WEBSITE_ORIGINS_MAX,
      items: { type: 'string', maxLength: 300 },
      description:
        'Websites whose own server may sign users in without a device while deviceBinding is `required`. ' +
        'The server calls with the secret key and names its site in `X-Rekey-Website`. The session holds no ' +
        'device slot and works only from that kind of request. Each entry is scheme, host and optional port, ' +
        'https unless it is localhost. Empty (default): no website is exempt. Replaces the whole list. ' +
        'See docs/devices.md.',
    },
    accountDeletion: {
      type: 'string',
      enum: ['self_service', 'server_only', 'off'],
      description:
        'Who may erase an account with DELETE /users/me. `self_service` (default): the end-user ' +
        'from a browser (with a password or MFA code) or your backend with a secret key. ' +
        '`server_only`: only a secret key, so your backend confirms in its own way. `off`: refused ' +
        'for every key (ACCOUNT_SELF_DELETION_DISABLED); only an operator erasure removes an account.',
    },
    webauthn: {
      type: 'object',
      nullable: true,
      description:
        'Turns passkey sign-in on for end-users. `rpId` is the domain passkeys belong to, such as ' +
        '`example.com`; `rpOrigins` lists the pages that may use them, each on that domain or a ' +
        'subdomain of it and https unless it is localhost. `null` turns passkeys off; ones already ' +
        'registered stay stored and work again when the same `rpId` is set.',
      properties: {
        rpId: { type: 'string', minLength: 1, maxLength: 253 },
        rpOrigins: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', maxLength: 300 } },
        rpName: { type: 'string', minLength: 1, maxLength: 120 },
      },
      required: ['rpId', 'rpOrigins'],
    },
  },
} as const;

/**
 * Body of `PATCH /tenant/applications/:id/auth-config`.
 *
 * `.strict()`, matching the billing-config patch. Every key is optional, so a
 * non-strict object accepted `{"mfaa":"required","tokenAlgorithm":"none"}`,
 * dropped both, and answered 200 with an unchanged authConfig, a
 * one-character typo silently no-opping this Application's MFA policy and
 * token signing algorithm while telling the caller it worked. A patch body
 * whose keys are ALL optional has no shape left to fail on except the key
 * names, so those have to be the check. Unknown keys surface as 400
 * VALIDATION_ERROR naming the offender (see the ZodError branch in
 * lib/error.ts).
 *
 * EXPORTED, and at module scope, so the operator MCP tool that writes the same
 * configuration can be checked against it mechanically rather than by someone
 * remembering. `.strict()` means a field declared on `AuthConfigSchema` but
 * missing HERE is refused however well it is declared there, and that failure
 * is silent until a caller hits it: the panel sent `hostedAuthorizeUrl` and got
 * "Unrecognized key(s)" in production. The same thing then happened again on
 * the MCP tool, which was missing four of these. See the parity test in
 * test/auth-config-surface-parity.test.ts.
 */
export const AUTH_CONFIG_PATCH_BODY = z
  .object({
    methods: z.array(z.string().min(1).max(40)).optional(),
    passwordMinLength: z.number().int().min(8).max(128).optional(),
    redirectUrls: z.array(z.string().url()).optional(),
    // A URL, or null/'' to clear. Validated here rather than left to the
    // AuthConfigSchema merge so a bad value is a 400 with a field path
    // instead of a confusing schema error on an unrelated key.
    appUrl: z.union([z.string().url(), z.literal(''), z.null()]).optional(),
    // Same shape as `appUrl`, and for the same reason: '' or null clears it,
    // which is how an operator turns the delegation back off without needing
    // a second endpoint.
    hostedAuthorizeUrl: z.union([z.string().url(), z.literal(''), z.null()]).optional(),
    organizationsEnabled: z.boolean().optional(),
    passwordBreachCheckEnabled: z.boolean().optional(),
    sendVerificationEmailOnSignUp: z.boolean().optional(),
    requireEmailVerification: z.boolean().optional(),
    welcomeEmail: z.enum(['on_signup', 'on_verified', 'off']).optional(),
    signupEnabled: z.boolean().optional(),
    signupMode: z.enum(['public', 'secret_only', 'invite_only']).optional(),
    signupRestrictions: SignupRestrictionsSchema.nullable().optional(),
    mfa: z.enum(['off', 'optional', 'required']).optional(),
    mcpEnabled: z.boolean().optional(),
    oidcEnabled: z.boolean().optional(),
    dynamicClientRegistration: z.boolean().optional(),
    deviceAuthorizationEnabled: z.boolean().optional(),
    tokenAlg: z.enum(['HS256', 'RS256']).optional(),
    deviceBinding: z.enum(['optional', 'required']).optional(),
    deviceRelease: z.enum(['self_service', 'server_only']).optional(),
    deviceOverLimit: z.enum(['keep', 'release_oldest', 'release_newest']).optional(),
    websiteOrigins: z.array(WebsiteOriginSchema).max(WEBSITE_ORIGINS_MAX).optional(),
    accountDeletion: z.enum(['self_service', 'server_only', 'off']).optional(),
    webauthn: PasskeySettingsSchema.nullable().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Shared error groups
//
// Every route in this file sits behind `requireTenantSession` (the `onRequest`
// hook registered below), so TENANT_SESSION_{MISSING,INVALID} (401) and
// TENANT_MEMBERSHIP_REVOKED (403) are possible on every operation. Most routes
// additionally call `ensureAppAccess(req, id, need)` (see lib/app-access.ts),
// which adds APPLICATION_NOT_FOUND (404, also the non-disclosure response for
// "no grant on this app") and, for 'write'/'billing-write' needs, a 403 that is
// either the legacy TENANT_ROLE_INSUFFICIENT (grant-less MEMBER) or the
// grant-aware APP_ACCESS_DENIED (MEMBER with an insufficient grant role).
// ---------------------------------------------------------------------------

/** Every route: the `requireTenantSession` onRequest hook. */
const TENANT_SESSION_ERRORS = {
  401:
    'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
    'the token is invalid, expired, or the operator account no longer exists.',
  403: 'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace.',
} as const;

/** `EndUser.createdVia`, with a row created before it was recorded read as `unknown`. */
const CREATED_VIA_JSON_SCHEMA = {
  type: 'string',
  description:
    'How the account was created: password, magic_link, oauth:<provider>, passkey, operator, import or billing. ' +
    '`unknown` for accounts created before this was recorded.',
} as const;

/** Routes calling `ensureAppAccess(req, id, 'read')`. */
const APP_READ_ERRORS = {
  ...TENANT_SESSION_ERRORS,
  404:
    'APPLICATION_NOT_FOUND: no application with that id in this workspace (also returned to a ' +
    'MEMBER with per-app grants who holds no grant on it, so its existence is not disclosed).',
} as const;

/** Cached dashboard reads: the app-read errors plus the compute budget. */
const DASHBOARD_READ_ERRORS = {
  ...APP_READ_ERRORS,
  503:
    'ANALYTICS_BUSY: the numbers are being computed for other requests (honour Retry-After); or ' +
    'ANALYTICS_TIMEOUT: the computation exceeded its statement budget.',
} as const;

/** Routes calling `ensureAppAccess(req, id, 'write')`. */
const APP_WRITE_ERRORS = {
  401: TENANT_SESSION_ERRORS[401],
  403:
    'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
    'TENANT_ROLE_INSUFFICIENT: a legacy MEMBER (zero application grants) attempted a write; ' +
    "or APP_ACCESS_DENIED: the operator's grant on this Application (below APP_ADMIN) does " +
    'not permit this action.',
  404: APP_READ_ERRORS[404],
} as const;

/** Routes calling `ensureAppAccess(req, id, 'billing-write')`. */
const APP_BILLING_WRITE_ERRORS = {
  401: TENANT_SESSION_ERRORS[401],
  403:
    'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
    'TENANT_ROLE_INSUFFICIENT: a legacy MEMBER (zero application grants) attempted a billing ' +
    "write; or APP_ACCESS_DENIED: the operator's grant on this Application (needs APP_BILLING " +
    'or APP_ADMIN) does not permit this action.',
  404: APP_READ_ERRORS[404],
} as const;

/**
 * Routes gated by `requireTenantRole(['OWNER'])`, the workspace lifecycle tier.
 *
 * Stricter than every other tier in this file, including OWNER_ADMIN_ONLY, and
 * deliberately so. These three routes change what the workspace as a whole is
 * running: promotion consumes a production slot permanently and cannot be
 * undone, and disable takes a live product offline. Both are workspace-level
 * consequences reached through a single application, so they answer to the
 * workspace owner rather than to whoever administers that one application.
 *
 * No grant unlocks these, and ADMIN does not either.
 */
const OWNER_ONLY_ERRORS = {
  401: TENANT_SESSION_ERRORS[401],
  403:
    'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
    'TENANT_ROLE_INSUFFICIENT: the operator is an ADMIN or MEMBER. This route requires the ' +
    'workspace OWNER; no application grant and no admin role unlocks it.',
  404: APP_READ_ERRORS[404],
} as const;

/** Routes additionally gated by `requireTenantRole(['OWNER','ADMIN'])` before any app-access check. */
const OWNER_ADMIN_ONLY_ERRORS = {
  401: TENANT_SESSION_ERRORS[401],
  403:
    'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
    'TENANT_ROLE_INSUFFICIENT: the operator is a MEMBER (this route requires OWNER or ADMIN, ' +
    'no grant unlocks it).',
} as const;

// Per-route access control: `ensureAppAccess(req, appId, need)` replaces the
// old `ensureAppInTenant` helper. It both confirms the Application belongs to
// the active workspace (404 otherwise, same non-disclosure posture) AND
// enforces per-application grants for workspace MEMBERs. Needs in this file:
//   'read'         , every GET surface
//   'billing-write', plans, plan entitlements, coupons, manual credit grants
//                     (APP_BILLING or APP_ADMIN grant, or OWNER/ADMIN)
//   'write'        , every other mutation (APP_ADMIN grant, or OWNER/ADMIN)
// Extra-sensitive routes (request log, DSAR export, impersonation) addition-
// ally keep requireTenantRole(['OWNER','ADMIN']), no grant unlocks those.
// See lib/app-access.ts for the full matrix.

/**
 * Live failed-sign-in / lockout state for one end-user, in the shape the
 * operator surfaces have always published.
 *
 * These two fields used to be read straight off `EndUser.{failedSignInAttempts,
 * lockedUntil}`. Lockout moved to the Redis brute-force limiter and nothing has
 * written those columns since, so the end-user detail page reported "Lockout:
 * none" for an account that was demonstrably locked, an operator investigating
 * a "I can't sign in" complaint was shown the opposite of the truth. The
 * columns are gone now; both fields are sourced from the lock itself.
 *
 * `failedSignInAttempts` is honest but blunt, and it is worth knowing why:
 * `registerFailure` DELETES the failure counter at the instant it sets the
 * lock, so there is no surviving count for a locked account. Below the
 * threshold we report the real counter. Once locked, the only true statement
 * left is "at least `threshold` failures", so we report the threshold, the
 * same convention `adminMetricsService.lockedAccounts` already uses, and a
 * documented floor rather than an invented number.
 *
 * `lockedUntil` is reconstructed from the key's remaining TTL, so it drifts by
 * at most a second against the value the limiter will actually enforce.
 */
async function endUserLockState(
  applicationId: string,
  email: string,
): Promise<{ failedSignInAttempts: number; lockedUntil: string | null }> {
  const state = await getScopeLockState(euLoginLockScope(applicationId, email));
  // `null` = the store could not be read. Report no lock rather than 503-ing a
  // whole detail page; sign-in itself is failing closed during the same outage,
  // so nobody is getting in on the strength of this badge. See
  // `getScopeLockState` for the full rationale.
  if (state === null) return { failedSignInAttempts: 0, lockedUntil: null };
  if (state.lockedForSec === null) {
    return { failedSignInAttempts: state.failuresInWindow, lockedUntil: null };
  }
  return {
    failedSignInAttempts: LOGIN_POLICY.threshold,
    lockedUntil: new Date(Date.now() + state.lockedForSec * 1000).toISOString(),
  };
}

// ---- request shapes (mirror the admin routes) ----

const AppParam = z.object({ id: z.string().min(1) });

/**
 * `.strict()`, matching the other body schemas here: an unknown key on a
 * disable request is far more likely to be a caller who thinks they are
 * passing something meaningful (a duration, a notify flag) than a harmless
 * typo, and silently dropping it would let them believe it took effect.
 */
const DisableAppBody = z.object({ reason: z.string().min(1).max(500).optional() }).strict();

const SubscriptionParam = z.object({ id: z.string().min(1), subId: z.string().min(1) });

/**
 * A sparse map of `KIND:key` to the value this subscription should get.
 *
 * Deliberately loose HERE and strict in the service: `entitlementOverridesService`
 * knows which kinds accept which value shapes and, more importantly, can say in
 * the `fix` why a rejected value would have been silently discarded at resolve
 * time. A zod union at the edge could only say "invalid".
 *
 * `null` is meaningful, it removes an override, so it is not stripped.
 */
const OverridePatchBody = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);
const KeyIdParam = z.object({ id: z.string().min(1), keyId: z.string().min(1) });
const PlanSlugParam = z.object({ id: z.string().min(1), slug: z.string().min(1) });

const CreateAppBody = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(40),
  environment: AppEnvironmentSchema.optional(),
  billingProvider: BillingProviderSchema.optional(),
  enableBilling: z.boolean().optional(),
  productTemplate: ProductTemplateSchema.optional(),
});

const CreateKeyBody = z.object({
  name: z.string().min(1).max(120),
  scopes: z.array(z.string()).default([]),
  expiresAt: z.string().datetime().optional(),
});

const CreatePlanBody = z.object({
  slug: z.string().min(1).max(40),
  name: z.string().min(1).max(120),
  price: PlanPriceBody.optional(),
  interval: z.enum(['MONTH', 'YEAR']).optional(),
  kind: z.enum(['SUBSCRIPTION', 'LICENSE', 'USAGE', 'CREDIT']).optional(),
  licenseKind: z.enum(['PERPETUAL', 'TIMED', 'SEATS']).optional(),
  licenseSeatsAllowed: positiveBoundedInt().optional(),
  licenseDurationDays: positiveBoundedInt().optional(),
  licenseUpdateDays: positiveBoundedInt().optional(),
  licenseTrialDays: z.number().int().min(1).max(365).optional(),
  meterSlug: z.string().min(1).max(40).optional(),
  creditsAmount: positiveBoundedInt().optional(),
  // Free trial length. Bounded at a year: a "trial" longer than that is a free
  // plan wearing a trial's name, and the bound stops a typo (365000) becoming
  // a subscription nobody ever gets charged for.
  trialDays: z.number().int().min(1).max(365).optional(),
  priority: z.number().int().min(0).max(1_000_000).nullable().optional(),
  requiresPlan: z.string().min(1).max(40).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
})
  .refine((b) => b.trialDays === undefined || (b.kind ?? 'SUBSCRIPTION') === 'SUBSCRIPTION', {
    // A trial converts into a recurring charge. A credit pack or a perpetual
    // licence has nothing to convert into, so a trial on one is not a
    // restriction worth explaining after the fact, it is a mistake.
    message: 'trialDays applies to SUBSCRIPTION plans only.',
    path: ['trialDays'],
  });
/**
 * Plan edit. Every field optional, at least one required, this used to accept
 * `{ active }` and nothing else, which left a plan the provider had refused
 * with no repair at all: the slug was taken, so it could not be re-created, and
 * nothing on it could be corrected.
 *
 * `price` and `interval` are accepted HERE and refused in the service when the plan is
 * already registered (`PLAN_PRICE_IMMUTABLE`), the rule depends on stored
 * state, so it cannot live in a body schema.
 */
const UpdatePlanBody = z
  .object({
    active: z.boolean().optional(),
    name: z.string().min(1).max(120).optional(),
    price: PlanPriceBody.nullable().optional(),
    interval: z.enum(['MONTH', 'YEAR']).optional(),
    // 0 removes the trial; null would need a different encoding through the
    // JSON schema, and "no trial" and "zero days of trial" are the same thing.
    trialDays: z.number().int().min(0).max(365).optional(),
    // Null takes the plan out of the ranking.
    priority: z.number().int().min(0).max(1_000_000).nullable().optional(),
    // Null goes back to every release.
    licenseUpdateDays: positiveBoundedInt().nullable().optional(),
    // Null withdraws the offer. Trials already started run to their end.
    licenseTrialDays: z.number().int().min(1).max(365).nullable().optional(),
    localPrices: PlanLocalPricesBody.optional(),
    requiresPlan: z.string().min(1).max(40).nullable().optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Send at least one field to change.',
  });

const REQUIRES_PLAN_JSON_SCHEMA = {
  type: 'string',
  nullable: true,
  minLength: 1,
  maxLength: 40,
  description:
    'Slug of another plan in this Application that a buyer must currently hold before checkout ' +
    'sells this one (BILLING_REQUIRED_PLAN_NOT_HELD otherwise). Null sells it to anyone. Use it to ' +
    'sell steps of a number feature: numbers take the highest value a subject holds, they never add ' +
    'up. Checked by checkout and by the self-serve free tier; operator grants, imports and external ' +
    'billing are not gated by it. The Application\'s default plan cannot have one ' +
    '(DEFAULT_PLAN_HAS_REQUIREMENT). A plan may require an archived plan, and is then sold only to ' +
    'buyers who already hold that one.',
} as const;

/** Mounted under /api/v1/tenant/applications. */

/**
 * Refuse organization-role writes on an Application that has organizations
 * turned off.
 *
 * Reads are deliberately NOT gated: the catalog is seeded on every Application,
 * so a panel can show the vocabulary, and the enable prompt, before the
 * feature is switched on. Writes are gated because authoring org roles for an
 * Application that cannot hold an organization is meaningless, and because this
 * refusal is the signal the panel and the MCP tools turn into "enable
 * organizations first" rather than a silent no-op.
 *
 * The `fix` names both routes to it, since the caller may be a human in the
 * panel or an agent over MCP.
 */
async function requireOrganizationsEnabled(applicationId: string): Promise<void> {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { authConfig: true },
  });
  const config = AuthConfigSchema.parse(app?.authConfig ?? {});
  if (!config.organizationsEnabled) {
    throw new RekeyError({
      statusCode: 400,
      code: 'ORGANIZATIONS_NOT_ENABLED',
      message: 'Organizations are not enabled for this Application, so it has no use for custom organization roles.',
      fix: 'Enable them first: Panel → your product → Settings → Sign-in methods → Team accounts, or PATCH /api/v1/tenant/applications/:id/auth-config with `{"organizationsEnabled": true}` (MCP: update_auth_config).',
    });
  }
}

export async function tenantApplicationsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireSessionOrOptedInToken);
  await mcpResourceSettingsRoutes(app);

  // ---------- Applications ----------

  app.get(
    '/',
    {
      config: { access: { open: true }, operatorToken: true },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List Applications in the active workspace',
        description:
          'Every filter is optional and they combine. Without `status` the page holds running and ' +
          'disabled Applications alike. `include=summary` adds a `summary` object to each row, ' +
          'computed in one query for the whole page.',
        querystring: {
          type: 'object',
          properties: {
            ...paginationJsonSchema,
            status: {
              type: 'string',
              enum: [...APPLICATION_LIST_STATUSES],
              description: '`active` for running Applications, `disabled` for frozen ones.',
            },
            environment: { type: 'string', enum: ['PRODUCTION', 'STAGING', 'DEVELOPMENT'] },
            q: {
              type: 'string',
              maxLength: 80,
              description: 'Case-insensitive match anywhere in the name or the slug.',
            },
            sort: {
              type: 'string',
              enum: [...APPLICATION_LIST_SORTS],
              description:
                '`created` (default) is newest first, `name` is A to Z, `activity` is most recently ' +
                'active first, never-active last.',
            },
            include: {
              type: 'string',
              enum: ['summary'],
              description:
                '`summary` adds `activeApiKeys` (needs `developer:read` on the row) and ' +
                '`lastActiveOn`, the last UTC day an end-user was active or a key was used ' +
                '(needs `overview:read`). A field the caller may not read is left out.',
            },
          },
        },
        response: {
          200: okPage(
            ref('Application'),
            'A page of Applications in the active workspace. A MEMBER with per-app grants sees ' +
              'only granted Applications (APP_BILLING entries redacted).',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `limit`, `offset` or a filter is out of range.',
            ...TENANT_SESSION_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const query = PaginationQuery.merge(ApplicationListFilterQuery).parse(req.query);
      const { take, skip } = parsePagination(query);
      // MEMBERs with per-app grants only see their granted Applications,
      // this single filter also scopes the panel sidebar + command palette,
      // which are both fed by this endpoint. The total is counted through the
      // same scope: a MEMBER told there are 40 Applications when they may
      // read 3 has been handed an existence oracle, not a page count.
      const scope = await appAccessScope(req);
      const ctx = await accessContextFromRequest(req);
      const unrestrictedLevel: AppAccess['level'] = req.tenantRole === 'MEMBER' ? 'legacy-member' : 'workspace-admin';
      const levelFor = (appId: string): AppAccess['level'] =>
        scope.restricted ? scope.roleByApplicationId.get(appId)! : unrestrictedLevel;
      const mayRead = (appId: string, need: 'overview:read' | 'developer:read'): boolean =>
        effectiveApplicationScopes(ctx, levelFor(appId)).has(need);
      const ids = scope.restricted ? scope.applicationIds : undefined;
      const rowsWith = (need: 'overview:read' | 'developer:read'): RowSet =>
        scope.restricted
          ? { all: false, ids: scope.applicationIds.filter((id) => mayRead(id, need)) }
          : effectiveApplicationScopes(ctx, unrestrictedLevel).has(need)
            ? { all: true }
            : { all: false, ids: [] };
      const activity = { overview: rowsWith('overview:read'), developer: rowsWith('developer:read') };
      const { items: apps, total } = await listApplications({
        tenantId: req.tenantId!,
        ids,
        filter: query,
        take,
        skip,
        activity,
      });
      const summaries =
        query.include === 'summary' ? await applicationSummaries(apps.map((a) => a.id), activity) : null;
      const summaryFor = (appId: string): ApplicationSummary | undefined => {
        const s = summaries?.get(appId);
        if (!s) return undefined;
        return {
          ...(mayRead(appId, 'developer:read') && { activeApiKeys: s.activeApiKeys }),
          ...(mayRead(appId, 'overview:read') && { lastActiveOn: s.lastActiveOn }),
        };
      };
      return {
        success: true,
        // Secrets stripped for EVERY audience; sign-in config projected on
        // the auth-config scope on top. Each row carries the caller's access
        // on it, so the sidebar and the command palette offer only what will
        // not 403.
        data: paged(
          apps.map((a) => {
            const level = levelFor(a.id);
            const scopes = effectiveApplicationScopes(ctx, level);
            const summary = summaryFor(a.id);
            const row = { ...withBillingDefaults(a), access: { level, scopes: [...scopes].sort() }, ...(summary && { summary }) };
            if (isSupportGrantRole(level)) return supportApplicationPayload(row);
            return applicationPayload(
              scopes.has('auth-config:read') ? row : redactApplicationForBilling(row),
            );
          }),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.get(
    '/check-slug',
    {
      config: { access: { open: true } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Check if an Application slug is available',
        description:
          'Used by the "Create application" form for live availability feedback. ' +
          'Returns the same shape regardless, never leaks WHICH tenant owns a taken slug.',
        querystring: {
          type: 'object',
          required: ['slug'],
          properties: { slug: { type: 'string', minLength: 1, maxLength: 40 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                slug: { type: 'string' },
                available: { type: 'boolean' },
                reason: {
                  type: 'string',
                  enum: ['invalid', 'taken'],
                  description: 'Present only when `available` is false.',
                },
              },
              required: ['slug', 'available'],
            },
            'Slug availability. Never discloses which tenant owns a taken slug.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `slug` missing or outside 1-40 chars.',
            ...TENANT_SESSION_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { slug } = z.object({ slug: z.string().min(1).max(40) }).parse(req.query);
      const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
      if (!SLUG_RE.test(slug)) {
        return {
          success: true,
          data: { slug, available: false, reason: 'invalid' as const },
        };
      }
      const existing = await prisma.application.findUnique({
        where: { slug },
        select: { id: true },
      });
      return {
        success: true,
        data: existing
          ? { slug, available: false, reason: 'taken' as const }
          : { slug, available: true },
      };
    },
  );

  app.get(
    '/:id',
    {
      config: { access: { project: 'application' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Get one Application (must belong to the active workspace)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(
            {
              allOf: [
                {
                  allOf: [
                    ref('Application'),
                    {
                      type: 'object',
                      properties: {
                        access: {
                          type: 'object',
                          description:
                            'How the caller reached this Application, and their effective scopes on it. ' +
                            'The panel renders navigation from `scopes`; a section whose scope is absent ' +
                            'is not shown rather than shown and refused.',
                          properties: {
                            level: { type: 'string' },
                            scopes: { type: 'array', items: { type: 'string' } },
                          },
                          required: ['level', 'scopes'],
                        },
                      },
                      required: ['access'],
                    },
                  ],
                },
                {
                  type: 'object',
                  properties: {
                    mcpUrl: {
                      type: 'string',
                      description:
                        'Externally-reachable hosted MCP server URL, derived from ' +
                        'PUBLIC_WEBHOOK_BASE_URL/API_URL (not the in-cluster REKEY_URL).',
                    },
                  },
                  required: ['mcpUrl'],
                },
                {
                  type: 'object',
                  properties: {
                    portalBaseUrl: {
                      type: 'string',
                      nullable: true,
                      description:
                        "Origin of this deployment's hosted customer portal (the API's " +
                        'PUBLIC_PORTAL_URL), or null when it runs none. The shared portal URL ' +
                        'of this Application is this plus `/<slug>`, and only while ' +
                        '`hostedPortalEnabled` is true.',
                    },
                    portalDomainTxtRecord: {
                      type: 'object',
                      nullable: true,
                      description:
                        'The DNS TXT record that proves control of `portalDomain`, or null when none is set. ' +
                        'Publish it, then POST `/portal/domain/verify`.',
                      properties: { name: { type: 'string' }, value: { type: 'string' } },
                      required: ['name', 'value'],
                    },
                  },
                  required: ['portalBaseUrl', 'portalDomainTxtRecord'],
                },
              ],
            },
            'The application. An operator holding only the APP_BILLING grant gets authConfig ' +
              'and oauthConfig redacted to {}.',
          ),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      const access = await ensureAppAccess(req, id, 'read');
      const application = await applicationsService.get(id, { tenantId: req.tenantId! });
      // Surface the PUBLIC MCP URL (derived from PUBLIC_WEBHOOK_BASE_URL/API_URL
      // on the API side) so the panel shows the externally-reachable host, not
      // its own in-cluster REKEY_URL (e.g. http://api:3030).
      const data = {
        ...withBillingDefaults(application),
        mcpUrl: mcpIssuer(application.slug),
        portalBaseUrl: portalBaseOrigin(),
        portalDomainTxtRecord: application.portalDomain ? portalDomainRecord(id, application.portalDomain) : null,
        // The capabilities the panel renders from. Computed from what the gate
        // already resolved, so it cannot disagree with what the gate enforces.
        access: { level: access.level, scopes: [...access.scopes].sort() },
      };
      // Sign-in config is projected on the auth-config scope. This is the old
      // "billing managers see money, not sign-in" rule, APP_BILLING's preset
      // excludes auth-config, now driven by the scope instead of the literal
      // role, so a member restricted by scopes gets the same redaction.
      return {
        success: true,
        data: applicationPayload(
          access.scopes.has('auth-config:read') ? data : redactApplicationForBilling(data),
        ),
      };
    },
  );

  app.get(
    '/:id/stats',
    {
      config: { access: { scope: 'overview:read' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Dashboard stats for one Application (Overview tiles)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'End-user totals + 30-day sign-up trend, security-events summary, billing snapshot, ' +
          'a usage/credits roll-up, and daily/weekly/monthly active end users with a 30-day series. ' +
          'Scoped to the active workspace.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                users: {
                  type: 'object',
                  properties: {
                    total: { type: 'integer' },
                    verified: { type: 'integer' },
                    newLast7d: { type: 'integer' },
                    newLast30d: { type: 'integer' },
                    signupTrend: {
                      type: 'array',
                      description: 'One entry per day for the last 30 days (oldest first), gap-filled with zeroes.',
                      items: {
                        type: 'object',
                        properties: {
                          date: { type: 'string', format: 'date' },
                          count: { type: 'integer' },
                        },
                        required: ['date', 'count'],
                      },
                    },
                  },
                  required: ['total', 'verified', 'newLast7d', 'newLast30d', 'signupTrend'],
                },
                security: {
                  type: 'object',
                  properties: {
                    eventsLast30d: { type: 'integer' },
                    signInsLast30d: { type: 'integer' },
                    signUpsLast30d: { type: 'integer' },
                  },
                  required: ['eventsLast30d', 'signInsLast30d', 'signUpsLast30d'],
                },
                billing: {
                  type: 'object',
                  properties: {
                    enabled: { type: 'boolean' },
                    activeSubscriptions: { type: 'integer' },
                    plansActive: { type: 'integer' },
                    plansTotal: { type: 'integer' },
                  },
                  required: ['enabled', 'activeSubscriptions', 'plansActive', 'plansTotal'],
                },
                usage: {
                  type: 'object',
                  properties: {
                    creditsOutstanding: { type: 'integer' },
                    usageLast30d: { type: 'number' },
                  },
                  required: ['creditsOutstanding', 'usageLast30d'],
                },
                activeUsers: {
                  type: 'object',
                  description:
                    'Distinct end users active today, in the last 7 and in the last 30 UTC days. Active means ' +
                    'a sign-in or a session refresh that day. See docs/analytics.md.',
                  properties: {
                    d1: { type: 'integer' },
                    d7: { type: 'integer' },
                    d30: { type: 'integer' },
                  },
                  required: ['d1', 'd7', 'd30'],
                },
                activitySeries: {
                  type: 'array',
                  description: 'Active end users per UTC day for the last 30 days (oldest first), gap-filled.',
                  items: {
                    type: 'object',
                    properties: {
                      date: { type: 'string', format: 'date' },
                      count: { type: 'integer' },
                    },
                    required: ['date', 'count'],
                  },
                },
              },
              required: ['users', 'security', 'billing', 'usage', 'activeUsers', 'activitySeries'],
            },
            'Overview-tile dashboard stats for one Application.',
          ),
          ...errs(DASHBOARD_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await applicationsService.stats(id) };
    },
  );

  app.get(
    '/:id/requests',
    {
      config: { access: { scope: 'activity:read' } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Recent inbound API requests for an Application',
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\nRequires **read** access to ' +
          'this Application, OWNER/ADMIN, or a MEMBER holding any grant on it (grant-less ' +
          'legacy members keep workspace-wide read).\n\n' +
          "Requests made to this Application's public API with its secret key, newest " +
          'first (status, route, duration, IP). Recorded best-effort by a global ' +
          'response hook; the table is capped per app by a periodic pruner, so this is ' +
          'a convenience tail, not a billing-grade audit trail. Paginated via ?limit&offset.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          // `page.total` is what the pruner has left for this Application, not
          // every request it has ever served, the description says so. It is
          // still the honest answer to "is there another page", which the old
          // `{requests: [...]}` wrapper could not give at all.
          200: okPage(
            ref('ApiRequestLog'),
            "A page of recent inbound requests to this Application's public API, newest first.",
          ),
          ...errs({ ...OWNER_ADMIN_ONLY_ERRORS, 404: APP_READ_ERRORS[404] }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await listApiRequests({ applicationId: id, take, skip });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.post(
    '/',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Create an Application in the active workspace',
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\n' +
          'The Application is the isolation boundary in Rekey, every row carries its ' +
          '`applicationId`. Create a separate Application per environment rather than ' +
          'mixing real and rehearsal data in one.\n\n' +
          '`environment` set here can later be raised to PRODUCTION exactly once, via ' +
          'POST /api/v1/tenant/applications/:id/promote. It can never be lowered.',
        body: {
          type: 'object',
          required: ['name', 'slug'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            slug: { type: 'string', minLength: 1, maxLength: 40 },
            environment: {
              type: 'string',
              enum: ['PRODUCTION', 'STAGING', 'DEVELOPMENT'],
              default: 'DEVELOPMENT',
              description:
                'What this Application is. Defaults to DEVELOPMENT. A PRODUCTION app mints ' +
                'rp_live_ keys, others mint rp_test_, the prefix is descriptive. Environment ' +
                'does NOT restrict which billing credentials the app may hold.\n\n' +
                'Creating it PRODUCTION consumes a production slot immediately. Creating it ' +
                'DEVELOPMENT or STAGING costs nothing and can be promoted to PRODUCTION later ' +
                '(one-way, once-only) via POST /:id/promote, so it is the safer default when ' +
                'you are not sure yet.',
            },
            billingProvider: { type: 'string', enum: registryNames },
            enableBilling: {
              type: 'boolean',
              description: 'Create with the billing surface enabled. Defaults false.',
            },
            productTemplate: {
              type: 'string',
              enum: ProductTemplateSchema.options,
              description:
                'What the owner sells: `desktop`, `mobile`, `web` or `blank`. Recorded so the panel ' +
                'can show the matching setup checklist. Changes no setting on its own.',
            },
          },
        },
        response: {
          201: ok(ref('Application'), 'The created application.'),
          ...errs({
            400:
              'VALIDATION_ERROR: a field failed schema validation; or ' +
              'APPLICATION_SLUG_INVALID: the slug is not URL-safe.',
            ...OWNER_ADMIN_ONLY_ERRORS,
            403:
              OWNER_ADMIN_ONLY_ERRORS[403] +
              ' Or TENANT_QUOTA_EXCEEDED: creating a PRODUCTION application would exceed ' +
              "the workspace's `maxProductionApps`.",
            409: 'APPLICATION_SLUG_TAKEN: another application already uses that slug (slugs are unique deployment-wide).',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = CreateAppBody.parse(req.body);
      const created = await applicationsService.create({
        tenantId: req.tenantId!,
        name: body.name,
        slug: body.slug,
        ...(body.environment !== undefined && { environment: body.environment }),
        ...(body.billingProvider !== undefined && { billingProvider: body.billingProvider }),
        ...(body.enableBilling !== undefined && { enableBilling: body.enableBilling }),
        ...(body.productTemplate !== undefined && { productTemplate: body.productTemplate }),
      });
      return reply
        .status(201)
        .send({ success: true, data: applicationPayload(created) });
    },
  );

  // ---------- Lifecycle: promote to production, disable / enable ----------
  //
  // See docs/specs/app-lifecycle.md. These three are the only endpoints that
  // move an Application between lifecycle states, and the only writers of
  // `environment` after create.

  app.post(
    '/:id/promote',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER']),
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Promote an Application to the production environment',
        description:
          'Requires the **workspace OWNER** role. An ADMIN cannot promote, and no application ' +
          'grant unlocks it: promotion permanently consumes one of the workspace\'s production ' +
          'slots, which is a workspace-level commitment made through a single application.\n\n' +
          'Moves a DEVELOPMENT or STAGING Application to PRODUCTION. **One-way and ' +
          'once-only**: there is no endpoint that moves an Application back out of ' +
          'production, and calling this again returns 409.\n\n' +
          'Consumes one of the workspace\'s production slots, so it fails with ' +
          '`TENANT_QUOTA_EXCEEDED` when `maxProductionApps` is already met. Read the ' +
          'current figure from `GET /api/v1/tenant/workspace/limits` before offering this ' +
          'to a user, and note that a *disabled* production application does not hold a ' +
          'slot.\n\n' +
          'Existing API keys are **not** touched. Keys minted before the promotion keep ' +
          'their `rp_test_` prefix and keep working, the prefix is a label, not a ' +
          'capability. Mint a `rp_live_` key and retire the old one when convenient.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(ref('Application'), 'The promoted application, now in the production environment.'),
          ...errs({
            ...OWNER_ONLY_ERRORS,
            403:
              OWNER_ONLY_ERRORS[403] +
              ' Or TENANT_QUOTA_EXCEEDED: the workspace is already running its ' +
              '`maxProductionApps` limit. Disabling a production application frees its slot.',
            409:
              'ALREADY_PROMOTED: the application is already in the production environment; or ' +
              'APPLICATION_DISABLED: the application is disabled and must be enabled before ' +
              'it can be promoted.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const promoted = await applicationsService.promote(id, req.tenantUser?.id ?? null);
      void recordSecurityEvent({
        type: 'app.promoted',
        actorType: 'operator',
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { slug: promoted.slug },
      });
      return { success: true, data: applicationPayload(promoted) };
    },
  );

  app.post(
    '/:id/disable',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER']),
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Disable an Application',
        description:
          'Requires the **workspace OWNER** role. An ADMIN cannot disable, and no application ' +
          'grant unlocks it: taking a live product offline is a workspace-level decision.\n\n' +
          'Rekey has no Application delete; this is the reversible substitute. A disabled ' +
          'Application refuses every end-user-facing request (403 `APPLICATION_DISABLED` on ' +
          'both the secret-key and publishable-key surfaces), serves no hosted portal, and ' +
          'dispatches no outbound webhook, transactional email or dunning escalation. Its ' +
          'dunning clock is paused rather than advanced.\n\n' +
          '**Nothing is deleted and no session is revoked.** End-user access tokens issued ' +
          'before the freeze are still valid after it is lifted. Every operator surface, ' +
          'this API and the panel, stays fully readable while disabled.\n\n' +
          'A disabled PRODUCTION Application does **not** hold a production slot, so this ' +
          'frees capacity under `maxProductionApps`. Re-enabling therefore requires a free ' +
          'slot and can be refused. Never fails on quota, and disabling an ' +
          'already-disabled Application is a no-op that preserves the original timestamp ' +
          'and reason.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          properties: {
            reason: {
              type: 'string',
              maxLength: 500,
              description:
                'Your own note about why, shown in the panel alongside the disabled state. ' +
                'Never shown to an end-user and never sent anywhere.',
            },
          },
        },
        response: {
          200: ok(ref('Application'), 'The disabled application.'),
          ...errs({ 400: 'VALIDATION_ERROR: `reason` failed schema validation.', ...OWNER_ONLY_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = DisableAppBody.parse(req.body ?? {});
      const disabled = await applicationsService.disable(id, {
        ...(body.reason !== undefined && { reason: body.reason }),
        actorId: req.tenantUser?.id ?? null,
      });
      void recordSecurityEvent({
        type: 'app.disabled',
        actorType: 'operator',
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        // The reason is the operator's own note and may name a customer or an
        // incident; the security log records THAT one was given, not what it said.
        metadata: { slug: disabled.slug, reasonGiven: body.reason !== undefined },
      });
      return { success: true, data: applicationPayload(disabled) };
    },
  );

  app.delete(
    '/:id/disable',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER']),
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Re-enable a disabled Application',
        description:
          'Requires the **workspace OWNER** role, the same as disabling. Re-enabling a ' +
          'production application re-takes a production slot, so it is the same workspace-level ' +
          'commitment as promoting one.\n\n' +
          'Lifts the freeze and restores the Application to exactly the state it was frozen ' +
          'in. Idempotent on an Application that is not disabled.\n\n' +
          '**Can be refused.** A disabled PRODUCTION Application holds no production slot, ' +
          'so re-enabling one consumes a slot and fails with `TENANT_QUOTA_EXCEEDED` when ' +
          'the workspace is already running its `maxProductionApps` limit. Free a slot by ' +
          'disabling a different production application, or raise the limit: on a ' +
          'self-hosted deployment a super-admin sets it with ' +
          '`PUT /api/v1/admin/tenants/:id/limits`; on Rekey Cloud it comes from the ' +
          "workspace's plan. DEVELOPMENT and STAGING Applications " +
          'hold no slot and always enable.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(ref('Application'), 'The re-enabled application.'),
          ...errs({
            ...OWNER_ONLY_ERRORS,
            403:
              OWNER_ONLY_ERRORS[403] +
              ' Or TENANT_QUOTA_EXCEEDED: re-enabling this production application would ' +
              "exceed the workspace's `maxProductionApps`.",
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const enabled = await applicationsService.enable(id);
      void recordSecurityEvent({
        type: 'app.enabled',
        actorType: 'operator',
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { slug: enabled.slug },
      });
      return { success: true, data: applicationPayload(enabled) };
    },
  );


  // ---------- Per-subscription entitlement overrides ----------
  //
  // The write path for `Subscription.entitlementOverrides`, which decides what
  // a subscription actually grants and which nothing in the product could
  // write before this. See docs/specs/entitlement-overrides.md.

  app.patch(
    '/:id/subscriptions/:subId/entitlement-overrides',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: "Adjust what one subscription grants, without minting a private plan",
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.\n\n' +
          'Sells a bespoke deal to one customer by deviating from their plan, rather than ' +
          'creating a plan for one buyer. The overrides are merged over the plan\'s ' +
          'entitlements on every resolve, so what the customer is ENTITLED to changes ' +
          'immediately and everywhere, `GET /billing/entitlements`, feature gates and usage ' +
          'allowances.\n\n' +
          '**Already-materialised grants are not retroactive.** CREDIT is granted once per ' +
          'period against an idempotency anchor, so raising a credit allowance mid-period ' +
          'applies at the next renewal rather than topping up now. FEATURE and USAGE are read ' +
          'live and take effect at once.\n\n' +
          '**A SEATS quantity DOES reach a live licence.** The pool\'s ceiling is reconciled ' +
          'from every entitling subscription funding it, so raising a seat count applies ' +
          'immediately without re-issuing the key. Lowering one does not revoke activations ' +
          'already in use; the next activation past the new ceiling is refused instead.\n\n' +
          '**Sparse.** Keys you do not mention are left alone, so raising one allowance never ' +
          'requires restating the rest of the deal. Send `null` as a value to REMOVE that ' +
          'override and revert the entitlement to whatever the plan says.\n\n' +
          '**Only FEATURE keys may introduce an entitlement the plan does not carry.** A ' +
          'CREDIT, LICENSE or USAGE override replaces a quantity on an entitlement that must ' +
          'already exist, because the resolver has nothing to attach it to otherwise, add it ' +
          'to the plan first.\n\n' +
          'Emits `subscription.entitlements_updated` when the resolved entitlements actually ' +
          'change. Subscribe to that if you project entitlements onto state of your own: a ' +
          'status-only subscriber never hears about a deal being adjusted.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, subId: { type: 'string' } },
          required: ['id', 'subId'],
        },
        body: {
          type: 'object',
          minProperties: 1,
          // Values are a union of string / number / boolean / null, which is
          // wider than the OpenAPI 3.0 `type` keyword can express in one go.
          // Left unconstrained here and enforced in the service, where the
          // refusal can explain WHY a given value would have sold nothing.
          additionalProperties: true,
          description:
            'Map of `KIND:key` to the value this subscription should get. KIND is FEATURE, ' +
            'CREDIT, LICENSE or USAGE. Example: `{"FEATURE:max_production_apps": 5, ' +
            '"FEATURE:beta_access": null}` raises one allowance and removes one override.',
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                entitlements: {
                  type: 'array',
                  items: {
                    type: 'object',
                    // A RESOLVED entitlement, not a stored row: it has no `id`
                    // or `createdAt`, because a FEATURE an override introduced
                    // exists only in the merge and was never a table row.
                    properties: {
                      kind: { type: 'string', enum: ['FEATURE', 'CREDIT', 'LICENSE', 'USAGE'] },
                      key: { type: 'string', nullable: true },
                      valueType: { type: 'string', enum: ['BOOL', 'INT', 'STRING'], nullable: true },
                      value: { type: 'string', nullable: true },
                      quantity: { type: 'integer', nullable: true },
                      creditsPerUnit: { type: 'integer', nullable: true },
                      licenseKind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'], nullable: true },
                      rollover: { type: 'boolean' },
                    },
                    required: ['kind', 'rollover'],
                  },
                  description:
                    'What this subscriber now holds, the plan\'s entitlements with these ' +
                    'overrides already merged. Deliberately not the stored override blob: the ' +
                    'blob is the mechanism, and the question an operator is asking is what the ' +
                    'customer gets.',
                },
                changed: {
                  type: 'boolean',
                  description:
                    'Whether the resolved entitlements actually differ from before this call. ' +
                    'False for a write that restated the current deal, no webhook is emitted ' +
                    'in that case.',
                },
              },
              required: ['entitlements', 'changed'],
            },
            'The subscription\'s entitlements after the merge.',
          ),
          ...errs({
            400:
              'ENTITLEMENT_OVERRIDE_INVALID: a key is malformed, a quantity-kind key names an ' +
              'entitlement the plan does not carry, a value would be discarded at resolve ' +
              'time, or a quantity names a licence that has no seats (only a SEATS licence ' +
              'has a seat count). The `fix` names which. Or VALIDATION_ERROR: the body is empty.',
            ...APP_BILLING_WRITE_ERRORS,
            404:
              APP_BILLING_WRITE_ERRORS[404] +
              ' Or SUBSCRIPTION_NOT_FOUND: no subscription with that id on this application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, subId } = SubscriptionParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const patch = OverridePatchBody.parse(req.body);

      const result = await entitlementOverridesService.patch({
        applicationId: id,
        subscriptionId: subId,
        patch,
      });

      // After the transaction committed, never inside it: these are network
      // sends, and a rollback would otherwise have announced a change that
      // never landed.
      kickDeliveries(result.deliveryIds);

      // Make a seat count that was just SOLD reach the licence (#488).
      //
      // Here rather than in `provision` for the reason the reconciler's
      // docblock gives: this write path never provisions, and `grant.service`
      // returns early for an already-entitling subscription, so a
      // provider-less subscription would never reconcile at all, which is
      // every Rekey Cloud subscription. Awaited so the response is not sent
      // before the licence agrees with what was announced, and non-throwing so
      // a bookkeeping failure cannot fail a write that already committed.
      await reconcileSeatsForSubscription(subId, req.log);

      void recordSecurityEvent({
        type: 'app.subscription_entitlements_overridden',
        actorType: 'operator',
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        // The KEYS touched, never the values. "Who changed this customer's deal
        // and when" is the security question; the values are commercial terms,
        // already readable through the billing view, and a security log is not
        // the place to duplicate them.
        metadata: {
          subscriptionId: subId,
          keys: Object.keys(patch),
          changed: result.changed,
        },
      });

      return {
        success: true,
        data: { entitlements: result.entitlements, changed: result.changed },
      };
    },
  );

  // ---------- Auth config (which methods are enabled) ----------

  app.patch(
    '/:id/auth-config',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Patch the auth configuration for an Application',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Toggle which auth methods are enabled (`password`, `magic_link`, …), set ' +
          '`signupEnabled=false` for invite-only apps, set the password minimum length, ' +
          'or update the redirect URL allowlist. OAuth provider availability is implicit ' +
          'from the per-provider oauth-config endpoints.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: AUTH_CONFIG_PATCH_BODY_JSON_SCHEMA,
        response: {
          200: ok(
            { type: 'object', properties: { authConfig: ref('AuthConfig') }, required: ['authConfig'] },
            'The Application, patched auth configuration.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
            409:
              'EMAIL_EVENT_REQUIRED_BY_AUTH_CONFIG: the change needs an email that is switched ' +
              'off; or EMAIL_VERIFICATION_URL_REQUIRED: a verified email would be required with ' +
              'no Application URL, http(s) redirect URL or hosted portal to build the verification link on.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = AUTH_CONFIG_PATCH_BODY.parse(req.body ?? {});
      // The email coupling is enforced inside `updateAuthConfig` rather than
      // here: the operator MCP tool calls that service directly, so a check on
      // this route alone would leave the walk-around it exists to close wide
      // open through the other door.
      const updated = await applicationsService.updateAuthConfig({
        applicationId: id,
        patch: body,
        actorTenantUserId: req.tenantUser!.id,
      });
      // Audit the auth-config mutation, security-sensitive (toggles auth
      // methods, signup, MFA policy, and the token signing alg). Record the
      // exact fields touched (incl. a tokenAlg switch) for forensics.
      void recordSecurityEvent({
        type: 'app.auth_config_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: {
          changed: Object.keys(body),
          ...(body.tokenAlg !== undefined && { tokenAlg: body.tokenAlg }),
          ...(body.deviceRelease !== undefined && { deviceRelease: body.deviceRelease }),
          ...(body.deviceOverLimit !== undefined && { deviceOverLimit: body.deviceOverLimit }),
          ...(body.websiteOrigins !== undefined && { websiteOrigins: body.websiteOrigins }),
          ...(body.accountDeletion !== undefined && { accountDeletion: body.accountDeletion }),
          ...(body.webauthn !== undefined && { passkeyDomain: body.webauthn?.rpId ?? null }),
        },
      });
      return { success: true, data: { authConfig: updated.authConfig } };
    },
  );

  app.patch(
    '/:id/billing-config',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Change the billing settings of an Application',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          '`enabled` is the master switch. When disabled, the public billing API (checkout, ' +
          'subscriptions, coupons) returns 403 BILLING_DISABLED and the panel hides ' +
          'the Billing group. Default off for new apps.\n\n' +
          'A change to `localPrices` or `onUnavailableCurrency` is written to the billing log as ' +
          '`settings.local_prices_changed` or `settings.unavailable_currency_changed`, with the value ' +
          'before and after. Sending the value a setting already has changes nothing and logs nothing.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            dunningEnabled: { type: 'boolean', description: 'Failed-payment recovery: reminders (day 0/3/7) + day-14 auto-cancel for PAST_DUE subscriptions. Off by default; opt in per app.' },
            billingSubject: { type: 'string', enum: ['user', 'org'], description: 'Bill the individual end-user or their organization (owner+beneficiary).' },
            localPrices: {
              type: 'string',
              enum: ['trusted', 'any'],
              description:
                "Which buyers a plan's local-currency price is offered to. `trusted` (the " +
                'default) needs a country a secret key declared or a trusted proxy vouched for. ' +
                '`any` also accepts a country the browser states, which lets a buyer choose ' +
                'their price.',
            },
            onUnavailableCurrency: {
              type: 'string',
              enum: ['fallback', 'refuse'],
              description:
                'What a checkout does when the server names a `currency` no provider it can use is ' +
                'able to charge, for a request that sends no `onUnavailableCurrency` of its own. ' +
                "`fallback` (the default) charges the plan's default price and logs it. `refuse` " +
                'answers BILLING_NO_PROVIDER_FOR_CURRENCY. A request that sends its own value wins. ' +
                "It changes nothing else: a local price selected by the buyer's country always falls " +
                'back, a subscriber is never moved off the currency they pay in, and a default price ' +
                'nobody can charge is refused either way.',
            },
            trialPolicy: {
              type: 'string',
              enum: ['once_per_application', 'once_per_plan', 'unlimited'],
              description:
                'How many free trials one billing subject may take. `once_per_application` (the ' +
                'default) counts across every plan, because trialling two plans is two free ' +
                'months of the product. `once_per_plan` counts within the plan. `unlimited` ' +
                'takes no reservation and restores the pre-2.2 behaviour.',
            },
            defaultPlanSlug: {
              // See the note on `appUrl` in the auth-config route above.
              type: 'string',
              nullable: true,
              description:
                'Free-tier fallback. Slug of an active plan costing nothing (`isFree` true) ' +
                'whose FEATURE flags and included ' +
                'usage quota apply on top of what a subscription grants: withheld for a key a ' +
                'per-subscription entitlement override names, and otherwise able only to raise ' +
                'a value, never to replace one. A SUBSCRIPTION or USAGE plan suppresses it ' +
                'entirely.',
            },
            pastDueGraceDays: {
              type: 'integer',
              minimum: 0,
              maximum: 365,
              nullable: true,
              description:
                'Days a subscription keeps granting access after its payment fails (default 14). The ' +
                'subscription stays PAST_DUE, and a payment that arrives later restores access at once. ' +
                '`null` is no limit. Applied as a subscription goes past due; setting `null` also lifts ' +
                'the limit from those already past due.',
            },
            stripeTax: {
              type: 'string',
              enum: ['off', 'inclusive'],
              description:
                'Whether Stripe works out the tax inside the price (default `off`). `inclusive` turns Stripe Tax ' +
                'on for checkouts opened from then on: the buyer pays the listed price, and each payment records ' +
                'the tax in it. Requires Stripe Tax to be set up in the Stripe account. Other providers ignore it.',
            },
            guestCheckout: {
              type: 'boolean',
              description:
                'Whether one-time licence plans can be bought without signing in, through ' +
                '`POST /api/v1/billing/checkout/guest` (default `false`). The account is found or created from the ' +
                'address the payment provider reports once the payment is confirmed.',
            },
            externalExpiryGraceDays: {
              type: 'integer',
              minimum: 0,
              maximum: 365,
              nullable: true,
              description:
                'Days a subscription activated by the external billing provider keeps entitling after the ' +
                'period end that system last sent. `null` (the default) is never: only its ' +
                '`subscription.canceled` ends access. `0` ends access at the period end. Applied when an ' +
                'activation is received, so a change reaches each subscription with its next activation. ' +
                'Hosted providers are unaffected.',
            },
          },
        },
        response: {
          200: ok(
            { type: 'object', properties: { billingConfig: ref('BillingConfig') }, required: ['billingConfig'] },
            'The Application, patched billing configuration.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR: an unknown key or a field failed schema validation; or ' +
              'DEFAULT_PLAN_NOT_FOUND: `defaultPlanSlug` does not match an active plan on this Application.',
            ...APP_WRITE_ERRORS,
            409:
              'BILLING_SUBJECT_CHANGE_BLOCKED: live subscriptions would be stranded by the new ' +
              '`billingSubject`; or BILLING_FREE_PLAN_NOT_FREE: `defaultPlanSlug` names a plan ' +
              'that is not free (`isFree` false: it has a price, or it is a USAGE plan); or ' +
              'DEFAULT_PLAN_HAS_REQUIREMENT: `defaultPlanSlug` names a plan that has a `requiresPlan`.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      // `.strict()`, not the zod default. Every key here is optional, so a
      // non-strict object accepted `{ dunningEnabld: true }`, silently dropped
      // it, and answered 200, an operator turning dunning on, being told it
      // worked, and getting nothing. A patch body whose keys are all optional
      // has no shape left to fail on except the key names, so those have to be
      // the check. Unknown keys now surface as 400 VALIDATION_ERROR naming the
      // offender (see the ZodError branch in lib/error.ts).
      const body = z
        .object({
          enabled: z.boolean().optional(),
          dunningEnabled: z.boolean().optional(),
          billingSubject: z.enum(['user', 'org']).optional(),
          trialPolicy: z.enum(['once_per_application', 'once_per_plan', 'unlimited']).optional(),
          localPrices: z.enum(['trusted', 'any']).optional(),
          onUnavailableCurrency: z.enum(['fallback', 'refuse']).optional(),
          defaultPlanSlug: z.string().min(1).nullable().optional(),
          externalExpiryGraceDays: z.number().int().min(0).max(365).nullable().optional(),
          pastDueGraceDays: z.number().int().min(0).max(365).nullable().optional(),
          stripeTax: z.enum(['off', 'inclusive']).optional(),
          guestCheckout: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      // Changing the billing subject under live subscriptions strands every
      // one of them on the wrong side of the setting (#431).
      //
      // A personal subscription in an org-subject Application cannot be
      // reached through the org path, does not appear in the org's portal, and
      // keeps being charged; an org subscription in a user-subject one is the
      // same story pointed the other way. Rekey cannot decide who should own
      // those rows instead, that is a commercial decision about whose money
      // it is, so it refuses and says how many are in the way rather than
      // silently reassigning them.
      //
      // Only when the value actually CHANGES. Patching the config for an
      // unrelated reason must not be blocked by a subject that is staying put.
      if (body.billingSubject !== undefined) {
        const current = await applicationsService.get(id, { tenantId: req.tenantId! });
        const currentSubject =
          BillingConfigSchema.parse(current.billingConfig).billingSubject ?? 'user';
        if (body.billingSubject !== currentSubject) {
          // Terminal rows are history and cannot be stranded: nothing bills
          // them and nothing resolves them.
          const stranded = await prisma.subscription.count({
            where: {
              applicationId: id,
              status: { notIn: ['CANCELED', 'EXPIRED'] },
              ...(body.billingSubject === 'org'
                ? { beneficiaryOrgId: null }
                : { beneficiaryOrgId: { not: null } }),
            },
          });
          if (stranded > 0) {
            const kind = body.billingSubject === 'org' ? 'personal' : 'organization';
            throw new RekeyError({
              statusCode: 409,
              code: 'BILLING_SUBJECT_CHANGE_BLOCKED',
              message: `${stranded} live ${kind} subscription${stranded === 1 ? '' : 's'} would be stranded by changing the billing subject.`,
              fix: `Cancel or migrate the ${stranded} ${kind} subscription${stranded === 1 ? '' : 's'} first. They are listed under Payments and on each customer's page. The subject can be changed freely once none are live.`,
            });
          }
        }
      }
      const updated = await applicationsService.updateBillingConfig({
        applicationId: id,
        patch: body,
        operatorId: req.tenantUser!.id,
      });
      // Turning the lease off has to take effect now. A lease is stored on
      // the row when an activation arrives, so without this the rows already
      // carrying one would go on expiring until each was activated again,
      // which is not what an operator switching it off mid-incident expects.
      if (body.pastDueGraceDays === null) {
        await prisma.subscription.updateMany({
          where: { applicationId: id, pastDueAccessEndsAt: { not: null } },
          data: { pastDueAccessEndsAt: null },
        });
      }
      if (body.externalExpiryGraceDays === null) {
        await prisma.subscription.updateMany({
          where: { applicationId: id, accessEndsAt: { not: null } },
          data: { accessEndsAt: null },
        });
      }
      void recordSecurityEvent({
        type: 'app.billing_toggled',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        // Audit every field the operator actually changed, the route now
        // patches enabled / dunningEnabled / billingSubject / trialPolicy /
        // localPrices / onUnavailableCurrency / defaultPlanSlug.
        metadata: { changed: Object.keys(body), ...body },
      });
      return { success: true, data: { billingConfig: updated.billingConfig } };
    },
  );

  // ---------- API keys ----------

  app.get(
    '/:id/api-keys',
    {
      config: { access: { scope: 'developer:read' } },
      schema: {
        tags: ['Tenant · API Keys'],
        security: [{ tenantSession: [] }],
        summary: 'List active API keys for an application',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          // Bounded by construction: `create()` refuses a 26th active key
          // (API_KEY_LIMIT_REACHED, cap 25), so this cannot grow unbounded.
          200: okArray(ref('ApiKey'), 'Active (non-revoked) API keys for this Application.'),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await apiKeysService.listForApplication(id) };
    },
  );

  app.post(
    '/:id/api-keys',
    {
      // Generic Idempotency-Key header support (scoped to the workspace), a
      // retried mint would otherwise create a second key whose rawKey nobody saw.
      config: { access: { scope: 'developer:write' }, idempotency: true },
      schema: {
        tags: ['Tenant · API Keys'],
        security: [{ tenantSession: [] }],
        summary: 'Mint an API key (raw shown once)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          "The key's prefix follows the Application's `environment`: PRODUCTION mints " +
          '`rp_live_…`, STAGING/DEVELOPMENT mint `rp_test_…`. It is not selectable.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            scopes: { type: 'array', items: { type: 'string' } },
            expiresAt: { type: 'string', format: 'date-time' },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                apiKey: ref('ApiKey'),
                rawKey: { type: 'string', description: 'Shown exactly once, store it now.' },
                warning: { type: 'string' },
              },
              required: ['apiKey', 'rawKey', 'warning'],
            },
            'The minted key metadata plus the raw secret (shown once).',
          ),
          ...errs({
            400:
              'API_KEY_EXPIRY_IN_PAST: `expiresAt` is not in the future; or ' +
              'API_KEY_LIMIT_REACHED: the Application already has 25 active keys; or ' +
              'API_KEY_SCOPE_UNKNOWN: `scopes` names a scope no route enforces; or ' +
              'VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = CreateKeyBody.parse(req.body);
      const minter = await accessContextFromRequest(req);
      await assertMayMintScopes(minter, id, body.scopes);
      const result = await apiKeysService.create({
        applicationId: id,
        name: body.name,
        scopes: body.scopes,
        revealsEndUserIps: mayReadRawIps(minter.role, minter.scopes),
        createdByTenantUserId: req.tenantUser!.id,
        ...(body.expiresAt !== undefined && { expiresAt: new Date(body.expiresAt) }),
      });
      void recordSecurityEvent({
        type: 'app.api_key.created',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { apiKeyId: result.apiKey.id, name: body.name, scopes: body.scopes },
      });
      return reply.status(201).send({
        success: true,
        data: {
          apiKey: result.apiKey,
          rawKey: result.rawKey,
          warning:
            'Store this rawKey now. It is shown exactly once and cannot be recovered. Treat it like a database password.',
        },
      });
    },
  );

  app.delete(
    '/:id/api-keys/:keyId',
    {
      config: { access: { scope: 'developer:write' } },
      schema: {
        tags: ['Tenant · API Keys'],
        security: [{ tenantSession: [] }],
        summary: 'Revoke an API key',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, keyId: { type: 'string' } },
          required: ['id', 'keyId'],
        },
        response: {
          200: ok(ref('ApiKey'), 'The revoked key.'),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'API_KEY_NOT_FOUND: no key with that id on this Application; or ' + APP_WRITE_ERRORS[404],
          }),
        },
      },
    },
    async (req) => {
      const { id, keyId } = KeyIdParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const key = await apiKeysService.revoke(id, keyId);
      void recordSecurityEvent({
        type: 'app.api_key.revoked',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { apiKeyId: keyId },
      });
      return { success: true, data: key };
    },
  );

  // ---------- Plans ----------

  app.get(
    '/:id/plans',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List Plans',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Each plan carries a `checkout` object saying whether a buyer would actually get a ' +
          'checkout for it. A plan created before this Application had provider credentials was ' +
          'never registered and has no price behind it, and connecting the provider afterwards ' +
          'does not repair it, `checkout.blockers` names the provider and the repair. A plan whose ' +
          'only blocker is `PROVIDER_INBOUND_ONLY` is sold through an external billing system: ' +
          'Rekey hosts no checkout for it by design, and there is nothing to repair.\n\n' +
          'Each entry of `prices` says whether its amount can still be changed (`amountEditable`, ' +
          'by the rule the routes that change an amount refuse with) and who is on it ' +
          '(`liveSubscriptions`, `openCheckouts`: a price with either above 0 cannot be removed).',
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('Plan'), 'A page of Plans (active and inactive), newest first.'),
          ...errs({ 400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [items, total] = await Promise.all([
        plansService.listForApplication(id, true, { take, skip }),
        plansService.countForApplication(id, true),
      ]);
      // One credential lookup for the page, not one per plan. Evaluating the
      // blockers themselves is pure and calls neither the database nor the
      // provider.
      const withReadiness = await serializePlans(id, items, 'operator');
      return { success: true, data: paged(withReadiness, total, take, skip) };
    },
  );

  app.post(
    '/:id/plans',
    {
      // Generic Idempotency-Key header support (scoped to the workspace).
      config: { access: { scope: 'billing:write' }, operatorToken: true, idempotency: true },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Create a Plan',
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.\n\n' +
          '`price` is the plan\'s default price. Leave it out for a free plan, or for a USAGE ' +
          'plan with no base fee. Prices in other currencies are added afterwards with ' +
          '`PUT .../plans/{slug}/prices/{currency}`. The top-level `amount`, `currency` and ' +
          '`pricePerUnitCents` were removed: a body that sends one is refused with ' +
          '`BILLING_FIELD_REMOVED`.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['slug', 'name'],
          properties: {
            slug: { type: 'string', minLength: 1, maxLength: 40 },
            name: { type: 'string', minLength: 1, maxLength: 120 },
            price: {
              ...PLAN_PRICE_JSON_SCHEMA,
              description: "The plan's default price. Left out, the plan has no flat price.",
            },
            interval: { type: 'string', enum: ['MONTH', 'YEAR'] },
            kind: { type: 'string', enum: ['SUBSCRIPTION', 'LICENSE', 'USAGE', 'CREDIT'] },
            licenseKind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'] },
            licenseSeatsAllowed: { type: 'integer', minimum: 1, maximum: 2147483647 },
            licenseDurationDays: { type: 'integer', minimum: 1, maximum: 2147483647 },
            licenseUpdateDays: {
              type: 'integer',
              minimum: 1,
              maximum: 2147483647,
              description:
                'PERPETUAL and SEATS licence plans: how many days of new releases a purchase includes. The key keeps working after that on the releases it already covers. Leave out for every release.',
            },
            licenseTrialDays: {
              type: 'integer',
              minimum: 1,
              maximum: 365,
              description:
                'LICENSE plans only: how many days one machine may run the app free, with no account and no card (PLAN_LICENSE_TRIAL_NOT_APPLICABLE otherwise). The app starts it with POST /api/v1/licenses/trial. Leave out for no such trial.',
            },
            meterSlug: { type: 'string', minLength: 1, maxLength: 40 },
            creditsAmount: { type: 'integer', minimum: 1, maximum: 2147483647 },
            trialDays: {
              type: 'integer',
              minimum: 1,
              maximum: 365,
              description:
                'Free-trial length for a SUBSCRIPTION plan. The buyer is not charged until it ' +
                'ends. SUBSCRIPTION only: a one-off purchase has no recurring charge for a ' +
                'trial to convert into, and the provider must support trials at checkout ' +
                '(BILLING_TRIAL_UNSUPPORTED otherwise).',
            },
            priority: {
              type: 'integer',
              nullable: true,
              minimum: 0,
              maximum: 1000000,
              description:
                'Where this plan stands against the Application\'s other ranked plans. Of the ranked ' +
                'plans a subject holds, only the one with the highest number counts toward features ' +
                'and included usage; a plan with no priority is an add-on and always counts ' +
                'alongside. Two plans cannot share a number (PLAN_PRIORITY_TAKEN). Left out or null, ' +
                'the plan is an add-on. SUBSCRIPTION and USAGE plans only (PLAN_PRIORITY_NOT_APPLICABLE).',
            },
            requiresPlan: REQUIRES_PLAN_JSON_SCHEMA,
            metadata: { type: 'object', additionalProperties: true },
          },
        },
        response: {
          201: ok(ref('Plan'), 'The created plan.'),
          ...errs({
            400:
              'PLAN_SLUG_INVALID: the slug is not URL-safe; or BILLING_FIELD_REMOVED: the body ' +
              'sends `amount`, `currency` or `pricePerUnitCents` at the top level; or ' +
              'PLAN_PRICE_CURRENCY_INVALID / PLAN_PRICE_CURRENCY_UNSUPPORTED / ' +
              'PLAN_PRICE_AMOUNT_INVALID: `price` names a currency or an amount a price cannot ' +
              'have; or PLAN_LICENSE_KIND_REQUIRED / PLAN_LICENSE_DURATION_REQUIRED / ' +
              'PLAN_LICENSE_SEATS_REQUIRED: a LICENSE-kind plan is missing a required field; or ' +
              'PLAN_USAGE_CONFIG_REQUIRED / PLAN_USAGE_METER_UNKNOWN: a USAGE-kind plan is ' +
              'missing `meterSlug` or the meter does not exist; or ' +
              'PLAN_CREDITS_AMOUNT_REQUIRED: a CREDIT-kind plan is missing `creditsAmount`; or ' +
              'PLAN_REQUIREMENT_INVALID: `requiresPlan` names no plan in this Application, or the plan itself; or ' +
              'VALIDATION_ERROR: a field failed schema validation.',
            ...APP_BILLING_WRITE_ERRORS,
            409:
              'PLAN_SLUG_TAKEN: another plan on this Application already uses that slug; or ' +
              'PLAN_PRIORITY_TAKEN: another plan on this Application already has that `priority`.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      assertNoRemovedPlanFields(req.body, 'create');
      const body = CreatePlanBody.parse(req.body);
      const plan = await plansService.create({
        applicationId: id,
        slug: body.slug,
        name: body.name,
        ...(body.price !== undefined && { price: body.price }),
        ...(body.interval !== undefined && { interval: body.interval }),
        ...(body.kind !== undefined && { kind: body.kind }),
        ...(body.licenseKind !== undefined && { licenseKind: body.licenseKind }),
        ...(body.licenseSeatsAllowed !== undefined && { licenseSeatsAllowed: body.licenseSeatsAllowed }),
        ...(body.licenseDurationDays !== undefined && { licenseDurationDays: body.licenseDurationDays }),
        ...(body.licenseUpdateDays !== undefined && { licenseUpdateDays: body.licenseUpdateDays }),
        ...(body.licenseTrialDays !== undefined && { licenseTrialDays: body.licenseTrialDays }),
        ...(body.meterSlug !== undefined && { meterSlug: body.meterSlug }),
        ...(body.creditsAmount !== undefined && { creditsAmount: body.creditsAmount }),
        ...(body.trialDays !== undefined && { trialDays: body.trialDays }),
        ...(body.priority != null && { priority: body.priority }),
        ...(body.requiresPlan != null && { requiresPlan: body.requiresPlan }),
        ...(body.metadata !== undefined && { metadata: body.metadata }),
        actor: { operatorId: req.tenantUser!.id },
      });
      // Pricing is money. A plan/coupon change with no trail means nobody can
      // answer "who moved this price, and when" during a billing dispute.
      void recordSecurityEvent({
        type: 'app.plan_created',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: {
          slug: plan.slug,
          name: plan.name,
          price: plan.defaultPrice === null ? null : { currency: plan.defaultPrice.currency, amount: plan.defaultPrice.amount },
          interval: plan.interval,
          kind: plan.kind,
        },
      });
      return reply.status(201).send({ success: true, data: await withPrices(plan) });
    },
  );

  app.patch(
    '/:id/plans/:slug',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Update a Plan',
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.\n\n' +
          'Send any subset of the fields. `price` and `interval` are only accepted ' +
          'while the plan has **not** been registered with a payment provider, a provider price ' +
          'object is immutable once minted, so a registered plan answers `PLAN_PRICE_IMMUTABLE` ' +
          'and must be retired and replaced instead. This is the repair path for a plan whose ' +
          'registration was refused: correct it here, then `POST .../plans/{slug}/register`. ' +
          'The top-level `amount`, `currency` and `pricePerUnitCents` were removed: a body that ' +
          'sends one is refused with `BILLING_FIELD_REMOVED`.\n\n' +
          '`localPrices` can change at any time, registered or not. A change is written to the ' +
          'billing log as `plan.local_prices_changed`, with the value before and after; sending ' +
          'the value the plan already has writes nothing.\n\n' +
          '`active: true` is refused with `PLAN_NOT_REGISTERED_WITH_PROVIDER` for a plan that has ' +
          'no provider price, publishing one puts a dead checkout on the pricing page.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, slug: { type: 'string' } },
          required: ['id', 'slug'],
        },
        body: {
          type: 'object',
          properties: {
            active: { type: 'boolean' },
            name: { type: 'string', minLength: 1, maxLength: 120 },
            price: {
              ...PLAN_PRICE_JSON_SCHEMA,
              nullable: true,
              description:
                "The plan's default price. Null makes the plan free, which is refused with " +
                'PLAN_PRICE_IS_DEFAULT while it has prices in other currencies. Unregistered plans only.',
            },
            interval: {
              type: 'string',
              enum: ['MONTH', 'YEAR'],
              description: 'Unregistered plans only.',
            },
            trialDays: {
              type: 'integer',
              minimum: 0,
              maximum: 365,
              description:
                'Free-trial length in days. Send 0 to CLEAR an existing trial, which is the ' +
                'only way to withdraw an offer already advertised. Editable after provider ' +
                'registration, unlike price: the trial is applied per checkout session ' +
                'rather than baked into the immutable Price object. SUBSCRIPTION plans only.',
            },
            priority: {
              type: 'integer',
              nullable: true,
              minimum: 0,
              maximum: 1000000,
              description:
                'Where this plan stands against the Application\'s other ranked plans. Of the ranked ' +
                'plans a subject holds, only the one with the highest number counts toward features ' +
                'and included usage; a plan with no priority is an add-on and always counts ' +
                'alongside. Two plans cannot share a number (PLAN_PRIORITY_TAKEN). Null takes the plan out of the ' +
                'ranking. SUBSCRIPTION and USAGE plans only (PLAN_PRIORITY_NOT_APPLICABLE).',
            },
            licenseUpdateDays: {
              type: 'integer',
              nullable: true,
              minimum: 1,
              maximum: 2147483647,
              description:
                'Days of new releases a purchase includes, for PERPETUAL and SEATS licence plans (PLAN_UPDATE_WINDOW_NOT_APPLICABLE otherwise). Null means every release. Applies to licences issued from now on.',
            },
            licenseTrialDays: {
              type: 'integer',
              nullable: true,
              minimum: 1,
              maximum: 365,
              description:
                'LICENSE plans only: how many days one machine may run the app free, with no account (PLAN_LICENSE_TRIAL_NOT_APPLICABLE otherwise). Null stops new trials; those already started run to their end.',
            },
            localPrices: { type: 'string', enum: [...PLAN_LOCAL_PRICES], description: PLAN_LOCAL_PRICES_DESCRIPTION },
            requiresPlan: REQUIRES_PLAN_JSON_SCHEMA,
            metadata: { type: 'object', additionalProperties: true },
          },
        },
        response: {
          200: ok(ref('Plan'), 'The plan as it now stands.'),
          ...errs({
            400:
              'BAD_REQUEST: a field has the wrong type, or a value outside what its schema allows ' +
              '(`interval`, `localPrices`); or VALIDATION_ERROR: no field was sent, or `price` ' +
              'carries a key it does not take; or ' +
              'BILLING_FIELD_REMOVED: the body sends `amount`, `currency` or `pricePerUnitCents` ' +
              'at the top level; or PLAN_PRICE_CURRENCY_INVALID / PLAN_PRICE_CURRENCY_UNSUPPORTED / ' +
              'PLAN_PRICE_AMOUNT_INVALID: `price` names a currency or an amount a price cannot have; or ' +
              'PLAN_REQUIREMENT_INVALID: `requiresPlan` names no plan in this Application, the plan itself, ' +
              'or a plan that already requires this one, directly or through others.',
            ...APP_BILLING_WRITE_ERRORS,
            404: 'PLAN_NOT_FOUND: no plan with that slug on this Application.',
            409:
              'DEFAULT_PLAN_HAS_REQUIREMENT: `requiresPlan` was set on the Application\'s default plan; or ' +
              'PLAN_PRICE_IMMUTABLE: `price` or `interval` was sent for a plan a provider has ' +
              'registered; or PLAN_PRICE_IS_DEFAULT: the new default currency is one the plan ' +
              'already has an additional price in, or `price` is null while the plan has ' +
              'additional prices; or PLAN_NOT_REGISTERED_WITH_PROVIDER: `active: true` on a plan ' +
              'with no provider price; or PLAN_PRIORITY_TAKEN: another plan on this Application ' +
              'already has that `priority`.',
          }),
        },
      },
    },
    async (req) => {
      const { id, slug } = PlanSlugParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      assertNoRemovedPlanFields(req.body, 'update');
      const body = UpdatePlanBody.parse(req.body);
      const updated = await plansService.update(id, slug, {
        ...(body.active !== undefined && { active: body.active }),
        ...(body.name !== undefined && { name: body.name }),
        ...(body.price !== undefined && { price: body.price }),
        ...(body.interval !== undefined && { interval: body.interval }),
        // Never forwarded before, so `UpdatePlanBody` validated a field that
        // was then discarded one line later. 0 clears the trial.
        ...(body.trialDays !== undefined && { trialDays: body.trialDays }),
        ...(body.priority !== undefined && { priority: body.priority }),
        ...(body.licenseUpdateDays !== undefined && { licenseUpdateDays: body.licenseUpdateDays }),
        ...(body.licenseTrialDays !== undefined && { licenseTrialDays: body.licenseTrialDays }),
        ...(body.localPrices !== undefined && { localPrices: body.localPrices }),
        ...(body.requiresPlan !== undefined && { requiresPlan: body.requiresPlan }),
        ...(body.metadata !== undefined && { metadata: body.metadata }),
      }, { operatorId: req.tenantUser!.id });
      void recordSecurityEvent({
        type: 'app.plan_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        // Money changed hands on the strength of these numbers, record which
        // fields moved, not just that "a plan was updated".
        metadata: { slug, changed: Object.keys(body).sort(), ...(body.active !== undefined && { active: body.active }) },
      });
      return { success: true, data: await withPrices(updated) };
    },
  );

  app.post(
    '/:id/plans/:slug/register',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }],
        summary: 'Register (or re-register) a Plan with the payment provider',
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.\n\n' +
          'Creates the Stripe Product + Price for a plan that has none and stores the price id ' +
          'on the plan. This is the repair for a plan whose registration was refused at create ' +
          'time, fix the credentials (or the plan, via PATCH) and call this; the plan goes back ' +
          'on sale on success, keeping its slug. Idempotent: a plan that is already registered ' +
          'is returned unchanged without calling the provider.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, slug: { type: 'string' } },
          required: ['id', 'slug'],
        },
        response: {
          200: ok(
            ref('Plan'),
            "The plan with its registrationStatus settled, REGISTERED if this attempt " +
              'succeeded, unchanged if it was already REGISTERED or NOT_REQUIRED.',
          ),
          ...errs({
            400: 'BILLING_CREDENTIALS_NOT_CONFIGURED: this Application has no stripe credentials configured.',
            ...APP_BILLING_WRITE_ERRORS,
            404:
              'PLAN_NOT_FOUND: no plan with that slug on this Application; or ' +
              APP_BILLING_WRITE_ERRORS[404],
            429: 'RATE_LIMITED: too many requests. Honour the `Retry-After` header.',
            502:
              'BILLING_PROVIDER_ERROR: stripe rejected the registration attempt (only reachable ' +
              'while the plan was PENDING/FAILED). The plan\'s registrationStatus is now FAILED ' +
              "with the provider's message attached (`registrationError`), and it stays off sale.",
          }),
        },
      },
    },
    async (req) => {
      const { id, slug } = PlanSlugParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const plan = await plansService.registerWithProvider(id, slug);
      void recordSecurityEvent({
        type: 'app.plan_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { slug, registrationStatus: plan.registrationStatus, active: plan.active },
      });
      return { success: true, data: await withPrices(plan) };
    },
  );

  // ---------- Plan entitlements (the benefit bundle) ----------

  app.get(
    '/:id/plans/:slug/entitlements',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }],
        summary: "List a plan's entitlements (the benefit bundle it grants)",
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, slug: { type: 'string' } },
          required: ['id', 'slug'],
        },
        response: {
          // Bounded by construction: entitlements are hand-added one at a time
          // in the plan editor, not a table that grows with end-user usage.
          200: okArray(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string', enum: ['FEATURE', 'CREDIT', 'LICENSE', 'USAGE'] },
                key: { type: 'string', nullable: true },
                valueType: { type: 'string', enum: ['BOOL', 'INT', 'STRING'], nullable: true },
                value: { type: 'string', nullable: true },
                quantity: { type: 'integer', nullable: true },
                creditsPerUnit: { type: 'integer', nullable: true },
                licenseKind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'], nullable: true },
                rollover: { type: 'boolean' },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'kind', 'rollover', 'createdAt'],
            },
            "The plan's entitlement bundle.",
          ),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'PLAN_NOT_FOUND: no plan with that slug on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, slug } = PlanSlugParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const plan = await plansService.getBySlug(id, slug);
      const rows = await entitlementsService.listForPlan(plan.id);
      return {
        success: true,
        data: rows.map((e) => ({
          id: e.id,
          kind: e.kind,
          key: e.key,
          valueType: e.valueType,
          value: e.value,
          quantity: e.quantity,
          // Hand-written projection: a field omitted here is invisible to the
          // panel however correct the response schema and the service are.
          // creditsPerUnit was, so a priced usage allowance rendered as though
          // it were a hard cap.
          creditsPerUnit: e.creditsPerUnit,
          licenseKind: e.licenseKind,
          rollover: e.rollover,
          createdAt: e.createdAt.toISOString(),
        })),
      };
    },
  );

  app.put(
    '/:id/plans/:slug/entitlements',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }],
        summary: 'Add or update one entitlement on a plan (upsert by kind+key)',
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, slug: { type: 'string' } },
          required: ['id', 'slug'],
        },
        body: {
          type: 'object',
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['FEATURE', 'CREDIT', 'LICENSE', 'USAGE'] },
            key: { type: 'string', maxLength: 80 },
            valueType: { type: 'string', enum: ['BOOL', 'INT', 'STRING'] },
            value: { type: 'string', maxLength: 200 },
            quantity: { type: 'integer', minimum: 0, maximum: 2147483647 },
            // USAGE only: credits charged per unit past `quantity`. Omitted
            // leaves the quota a hard cap, which is the prior behaviour.
            creditsPerUnit: { type: 'integer', minimum: 0, maximum: 2147483647 },
            licenseKind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'] },
            rollover: { type: 'boolean' },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string', enum: ['FEATURE', 'CREDIT', 'LICENSE', 'USAGE'] },
                key: { type: 'string', nullable: true },
              },
              required: ['id', 'kind'],
            },
            'The upserted entitlement (id/kind/key).',
          ),
          ...errs({
            400: 'PLAN_ENTITLEMENT_INVALID: the field combination required for this `kind` is incomplete or invalid.',
            ...APP_BILLING_WRITE_ERRORS,
            404: 'PLAN_NOT_FOUND: no plan with that slug on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, slug } = PlanSlugParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const plan = await plansService.getBySlug(id, slug);
      const body = z
        .object({
          kind: z.enum(['FEATURE', 'CREDIT', 'LICENSE', 'USAGE']),
          key: z.string().max(80).optional(),
          valueType: z.enum(['BOOL', 'INT', 'STRING']).optional(),
          value: z.string().max(200).optional(),
          // Zero, not positive: a USAGE entitlement priced per unit may include
          // no free units at all. The service refuses a zero that carries no
          // price, since that grants nothing and costs nothing.
          quantity: z.number().int().min(0).max(2_147_483_647).optional(),
          // Zero is meaningful: "no free units, charge from the first one".
          creditsPerUnit: z.number().int().min(0).max(2_147_483_647).optional(),
          licenseKind: z.enum(['PERPETUAL', 'TIMED', 'SEATS']).optional(),
          rollover: z.boolean().optional(),
        })
        .parse(req.body);
      const e = await entitlementsService.upsert({
        planId: plan.id,
        kind: body.kind,
        ...(body.key !== undefined && { key: body.key }),
        ...(body.valueType !== undefined && { valueType: body.valueType }),
        ...(body.value !== undefined && { value: body.value }),
        ...(body.quantity !== undefined && { quantity: body.quantity }),
        ...(body.creditsPerUnit !== undefined && { creditsPerUnit: body.creditsPerUnit }),
        ...(body.licenseKind !== undefined && { licenseKind: body.licenseKind }),
        ...(body.rollover !== undefined && { rollover: body.rollover }),
      });
      void recordSecurityEvent({
        type: 'app.plan_entitlement_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { planSlug: slug, entitlementId: e.id, kind: e.kind, key: e.key },
      });
      return { success: true, data: { id: e.id, kind: e.kind, key: e.key } };
    },
  );

  app.delete(
    '/:id/plans/:slug/entitlements/:entId',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Plans'],
        security: [{ tenantSession: [] }],
        summary: 'Remove an entitlement from a plan',
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, slug: { type: 'string' }, entId: { type: 'string' } },
          required: ['id', 'slug', 'entId'],
        },
        response: {
          200: ok(
            { type: 'object', properties: { removed: { type: 'boolean', enum: [true] } }, required: ['removed'] },
            'Confirmation of removal.',
          ),
          ...errs({
            ...APP_BILLING_WRITE_ERRORS,
            404:
              'PLAN_NOT_FOUND: no plan with that slug on this Application; or ' +
              'PLAN_ENTITLEMENT_NOT_FOUND: no entitlement with that id on this plan.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), slug: z.string().min(1), entId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'billing-write');
      const plan = await plansService.getBySlug(params.id, params.slug);
      const data = await entitlementsService.remove(plan.id, params.entId);
      void recordSecurityEvent({
        type: 'app.plan_entitlement_removed',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { planSlug: params.slug, entitlementId: params.entId },
      });
      return { success: true, data };
    },
  );

  await app.register(couponsTenantRoutes);
  await app.register(referralsTenantRoutes);

  // ---------- Billing credentials (BYO, per-provider) ----------
  //
  // Multi-provider: tenants can configure stripe + paypal + razorpay
  // concurrently. Each provider has its own row in `billing_credentials`,
  // its own routing rules (`countries[]`, `priority`), and its own
  // enable/disable flag.
  //
  // GET  /:id/billing-credentials                  → list all configured providers (no secrets)
  // PUT  /:id/billing-credentials/:provider        → upsert one provider's creds + routing
  // PATCH /:id/billing-credentials/:provider       → toggle enabled / change routing only
  // DELETE /:id/billing-credentials/:provider      → remove the provider entirely

  // Tenant discovery endpoint (P4): EVERY registered provider module,
  // configured for this app or not, with the metadata the panel needs to
  // render the provider list and autogenerate credential forms. Credential
  // FIELD SCHEMAS only, never stored values (`providerDescriptor` projects
  // the module; secrets are structurally absent). Per-app configured status
  // rides along so one call drives the whole billing page.
  app.get(
    '/:id/billing/providers',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Discover all registered billing provider modules (+ per-app status)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'One entry per REGISTERED provider module (in registry order), whether or not this ' +
          'Application has configured it: display metadata (label, docs URL, default countries, ' +
          'priority), capabilities, and the credential field schema the panel renders forms from. ' +
          '`status` is null until the provider is configured for this Application. ' +
          'Never returns credential values, those are write-only.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                providers: {
                  type: 'array',
                  description: 'Bounded, one entry per registered provider module (currently 3).',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      label: { type: 'string' },
                      docsUrl: { type: 'string', format: 'uri' },
                      defaultCountries: { type: 'array', items: { type: 'string' } },
                      supportedCurrencies: {
                        description: "Every currency this provider can charge, or 'all-sellable' for every currency a price may be in.",
                        oneOf: [
                          { type: 'array', items: { type: 'string' } },
                          { type: 'string', enum: ['all-sellable'] },
                        ],
                      },
                      preselectedCurrencies: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'What an account usually charges. A credential row saved without `currencies` starts with these. Never empty.',
                      },
                      priority: { type: 'integer' },
                      capabilities: {
                        type: 'object',
                        description: 'Feature flags this provider module supports.',
                        properties: {
                          oneTime: { type: 'boolean' },
                          captureStep: { type: 'boolean' },
                          autoWebhookRegister: { type: 'boolean' },
                          periodRotationEvents: { type: 'boolean' },
                          onlineVerify: { type: 'boolean' },
                        },
                        additionalProperties: true,
                      },
                      credentialFields: {
                        type: 'array',
                        description: 'Field schema the panel renders the credential form from. Never a stored value.',
                        items: {
                          type: 'object',
                          properties: {
                            key: { type: 'string' },
                            label: { type: 'string' },
                            secret: { type: 'boolean' },
                            optional: { type: 'boolean' },
                            placeholder: { type: 'string' },
                            help: { type: 'string' },
                            pattern: {
                              type: 'object',
                              properties: { message: { type: 'string' } },
                              required: ['message'],
                            },
                          },
                          required: ['key', 'label', 'secret', 'optional'],
                        },
                      },
                      configured: { type: 'boolean' },
                      status: {
                        nullable: true,
                        type: 'object',
                        description: 'null until this provider is configured for this Application.',
                        properties: {
                          enabled: { type: 'boolean' },
                          mode: { type: 'string', enum: ['test', 'live'] },
                          countries: { type: 'array', items: { type: 'string' } },
                          currencies: { type: 'array', items: { type: 'string' }, description: 'Currencies this account can charge. Empty means none: the provider is not used for any checkout.' },
                          unsupportedCurrencies: {
                            type: 'array',
                            items: { type: 'string' },
                            description:
                              'The stored currencies this provider cannot charge at all. Routing skips them. Remove them and save.',
                          },
                          priority: { type: 'integer' },
                          webhookConfigured: { type: 'boolean' },
                        },
                        required: ['enabled', 'mode', 'countries', 'unsupportedCurrencies', 'priority', 'webhookConfigured'],
                      },
                    },
                    required: [
                      'name', 'label', 'docsUrl', 'defaultCountries', 'supportedCurrencies', 'preselectedCurrencies', 'priority',
                      'capabilities', 'credentialFields', 'configured', 'status',
                    ],
                  },
                },
              },
              required: ['providers'],
            },
            'Every registered billing provider module, with this Application\'s per-provider status.',
          ),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const statuses = await billingCredentialsService.list(id);
      const byProvider = new Map(statuses.map((s) => [s.provider as string, s]));
      return {
        success: true,
        data: {
          providers: registryNames.map((name) => {
            const row = byProvider.get(name);
            return {
              ...providerDescriptor(getModule(name)!),
              configured: row !== undefined,
              status:
                row === undefined
                  ? null
                  : {
                      enabled: row.enabled,
                      mode: row.mode,
                      countries: row.countries,
                      currencies: row.currencies,
                      unsupportedCurrencies: row.unsupportedCurrencies,
                      priority: row.priority,
                      webhookConfigured: row.webhookConfigured,
                    },
            };
          }),
        },
      };
    },
  );

  app.get(
    '/:id/billing-credentials',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List all billing providers configured for this Application',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Returns one entry per configured provider with its enabled flag, country list, and priority. ' +
          'Never returns the credentials themselves, those are write-only.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: okArray(
            {
              type: 'object',
              properties: {
                provider: { type: 'string', enum: registryNames },
                configured: { type: 'boolean', enum: [true] },
                enabled: { type: 'boolean' },
                mode: { type: 'string', enum: ['test', 'live'] },
                countries: { type: 'array', items: { type: 'string' } },
                currencies: { type: 'array', items: { type: 'string' }, description: 'Currencies this account can charge. Empty means none: the provider is not used for any checkout.' },
                unsupportedCurrencies: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'The stored currencies this provider cannot charge at all. Routing skips them. Remove them and save.',
                },
                priority: { type: 'integer' },
                webhookConfigured: { type: 'boolean' },
              },
              required: ['provider', 'configured', 'enabled', 'mode', 'countries', 'unsupportedCurrencies', 'priority', 'webhookConfigured'],
            },
            // Bounded by construction: at most one row per registered provider (3 today).
            'Providers configured for this Application. Never includes credential values.',
          ),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const list = await billingCredentialsService.list(id);
      return { success: true, data: list };
    },
  );

  app.put(
    '/:id/billing-credentials/:provider',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Set or rotate BYO credentials for one provider',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Body shape depends on `provider` (fields come from the provider module registry):\n' +
          registryNames
            .map(
              (n) =>
                `  ${n} → { data: { ${getModule(n)!
                  .credentialSchema.map((f) => f.key)
                  .join(', ')} }, countries?, currencies?, priority?, enabled? }`,
            )
            .join('\n') +
          '\n\n' +
          '`currencies` is the list this account charges, from the provider\'s `supportedCurrencies`. ' +
          'Left out when the provider is first saved, it starts as the provider\'s `preselectedCurrencies`; ' +
          'left out on a later save, the stored list is kept. An empty list is stored as it is and ' +
          'means none: the provider is not used for any checkout.\n\n' +
          'Credentials are AES-256-GCM encrypted at rest. There is no GET that returns plaintext.',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            provider: { type: 'string', enum: registryNames },
          },
          required: ['id', 'provider'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                configured: { type: 'boolean', enum: [true] },
                provider: { type: 'string', enum: registryNames },
                webhook: {
                  type: 'string',
                  enum: ['unchanged', 'reconfigured', 'failed'],
                  description:
                    'What happened to an already-registered webhook. `reconfigured`: the secrets or ' +
                    'mode changed, so it was registered again with the new credentials. `failed`: ' +
                    'that registration was refused, and the stored webhook is left as it was; call ' +
                    'register-webhook once the credentials are right.',
                },
              },
              required: ['configured', 'provider', 'webhook'],
            },
            'Confirmation, credential values are never echoed back.',
          ),
          ...errs({
            400:
              'BILLING_CREDENTIALS_INVALID: a required field is missing or fails the ' +
              "provider's pattern rule; or BILLING_CREDENTIALS_MODE_CONTRADICTED: the key " +
              'material states a mode that contradicts the submitted `mode`; or ' +
              'BILLING_PROVIDER_CURRENCY_NOT_OFFERED: `currencies` names a code this provider cannot charge at all; or ' +
              'VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'store billing provider credentials');
      const params = z
        .object({ id: z.string(), provider: providerNameSchema })
        .parse(req.params);
      const provider = params.provider as BillingProviderName;
      await ensureAppAccess(req, params.id, 'write');

      // Generic body validation (P3): the `data` shape derives from the
      // module's credentialSchema; routing fields are provider-independent.
      // Pattern rules (sk_/whsec_/rzp_ prefixes) are enforced by the
      // credentials service, which raises BILLING_CREDENTIALS_INVALID.
      const module = getModule(params.provider)!; // providerNameSchema ⇒ registered
      const body = z
        .object({
          data: credentialDataSchema(module),
          countries: z.array(z.string().length(2)).optional(),
          currencies: z.array(z.string().regex(/^[A-Za-z]{3}$/)).max(200).optional(),
          priority: z.number().int().min(0).max(1000).optional(),
          enabled: z.boolean().optional(),
          mode: z.enum(['test', 'live']).optional(),
        })
        .parse(req.body);
      const opts: Parameters<typeof billingCredentialsService.upsertCredentials>[3] = {};
      if (body.countries !== undefined) opts.countries = body.countries;
      if (body.currencies !== undefined) opts.currencies = body.currencies;
      if (body.priority !== undefined) opts.priority = body.priority;
      if (body.enabled !== undefined) opts.enabled = body.enabled;
      if (body.mode !== undefined) opts.mode = body.mode;
      opts.operatorId = req.tenantUser!.id;
      const application = await applicationsService.get(params.id, { tenantId: req.tenantId! });
      const before = await webhookStateBeforeEdit(params.id, provider);
      await billingCredentialsService.upsertCredentials(params.id, provider, body.data, opts);
      const webhook = await refreshWebhookAfterEdit(params.id, provider, application.slug, before, body.data);

      // Audit the credential mutation, provider secrets are highly sensitive.
      // Never log the secret material itself, only that it was set/rotated.
      void recordSecurityEvent({
        type: 'app.billing_credentials_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { provider: params.provider, action: 'upsert', webhook },
      });

      return { success: true, data: { configured: true, provider: params.provider, webhook } };
    },
  );

  app.patch(
    '/:id/billing-credentials/:provider',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Update routing or enabled flag for one provider (no secret rotation)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            provider: { type: 'string', enum: registryNames },
          },
          required: ['id', 'provider'],
        },
        body: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            countries: { type: 'array', items: { type: 'string', minLength: 2, maxLength: 2 } },
            currencies: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z]{3}$' }, description: 'Currencies this account can charge. Empty means none: the provider is not used for any checkout.' },
            priority: { type: 'integer', minimum: 0, maximum: 1000 },
            mode: { type: 'string', enum: ['test', 'live'] },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                provider: { type: 'string', enum: registryNames },
                webhook: {
                  type: 'string',
                  enum: ['unchanged', 'reconfigured', 'failed'],
                  description:
                    'What happened to an already-registered webhook. `reconfigured`: the secrets or ' +
                    'mode changed, so it was registered again with the new credentials. `failed`: ' +
                    'that registration was refused, and the stored webhook is left as it was; call ' +
                    'register-webhook once the credentials are right.',
                },
              },
              required: ['provider', 'webhook'],
            },
            'Confirmation.',
          ),
          ...errs({
            400:
              'BILLING_CREDENTIALS_MODE_CONTRADICTED: the stored key material states a mode ' +
              'that contradicts the submitted `mode`; or BILLING_PROVIDER_CURRENCY_NOT_OFFERED: `currencies` ' +
              'names a code this provider cannot charge at all; or VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
            404:
              APP_WRITE_ERRORS[404] +
              ' Or BILLING_CREDENTIALS_NOT_CONFIGURED: `mode` was sent but no credentials are stored for this provider yet.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'change billing provider credentials');
      const params = z
        .object({ id: z.string(), provider: providerNameSchema })
        .parse(req.params);
      const provider = params.provider as BillingProviderName;
      await ensureAppAccess(req, params.id, 'write');
      const body = z
        .object({
          enabled: z.boolean().optional(),
          countries: z.array(z.string().length(2)).optional(),
          currencies: z.array(z.string().regex(/^[A-Za-z]{3}$/)).max(200).optional(),
          priority: z.number().int().min(0).max(1000).optional(),
          mode: z.enum(['test', 'live']).optional(),
        })
        .parse(req.body);
      // First, because it is the one edit here that can be refused for what
      // was sent, and a refused request must not have applied half of itself.
      if (body.currencies !== undefined) {
        await billingCredentialsService.setCurrencies(params.id, provider, body.currencies, req.tenantUser!.id);
      }
      if (body.enabled !== undefined) {
        await billingCredentialsService.setEnabled(params.id, provider, body.enabled);
      }
      let webhook: WebhookRefresh = 'unchanged';
      if (body.mode !== undefined) {
        const application = await applicationsService.get(params.id, { tenantId: req.tenantId! });
        const before = await webhookStateBeforeEdit(params.id, provider);
        await billingCredentialsService.setMode(params.id, provider, body.mode);
        webhook = await refreshWebhookAfterEdit(params.id, provider, application.slug, before);
      }
      if (body.countries !== undefined || body.priority !== undefined) {
        await billingCredentialsService.setRouting(
          params.id,
          provider,
          body.countries ?? [],
          body.priority ?? 100,
        );
      }
      void recordSecurityEvent({
        type: 'app.billing_credentials_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { provider: params.provider, action: 'patch', changed: Object.keys(body), webhook },
      });
      return { success: true, data: { provider: params.provider, webhook } };
    },
  );

  app.delete(
    '/:id/billing-credentials/:provider',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Remove credentials for one provider entirely',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            provider: { type: 'string', enum: registryNames },
          },
          required: ['id', 'provider'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                configured: { type: 'boolean', enum: [false] },
                provider: { type: 'string', enum: registryNames },
              },
              required: ['configured', 'provider'],
            },
            'Confirmation.',
          ),
          // NOTE: `billingCredentialsService.remove` is an unconditional prisma.delete, deleting
          // a provider with no stored row throws an uncaught Prisma P2025, which the global error
          // handler turns into a generic 500, not a 404. Not declared here for that reason; see
          // the handler/schema contradictions note in the final report.
          ...errs(APP_WRITE_ERRORS),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string(), provider: providerNameSchema })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      await billingCredentialsService.remove(params.id, params.provider as BillingProviderName);
      void recordSecurityEvent({
        type: 'app.billing_credentials_deleted',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { provider: params.provider, action: 'delete' },
      });
      return { success: true, data: { configured: false, provider: params.provider } };
    },
  );

  app.post(
    '/:id/billing-credentials/:provider/register-webhook',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Auto-configure the provider webhook via its API (no manual paste)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          "Creates the webhook endpoint at this Application's Rekey URL and stores the " +
          'returned signing secret (Stripe) / webhook id (PayPal) into the credentials. ' +
          'Save the provider credentials first. Razorpay, Tebex and Dodo Payments are not supported, configure them manually.',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            provider: { type: 'string', enum: registryNames },
          },
          required: ['id', 'provider'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                provider: { type: 'string', enum: registryNames },
                webhookConfigured: { type: 'boolean' },
                url: { type: 'string', format: 'uri' },
              },
              required: ['provider', 'webhookConfigured', 'url'],
            },
            'The registered webhook endpoint.',
          ),
          ...errs({
            400:
              'BILLING_WEBHOOK_BASE_NOT_PUBLIC: PUBLIC_WEBHOOK_BASE_URL/API_URL is not a ' +
              'public URL; or BILLING_CREDENTIALS_NOT_CONFIGURED: save provider credentials ' +
              'first; or BILLING_WEBHOOK_AUTOCONFIG_UNSUPPORTED: this provider (Razorpay, Tebex or Dodo Payments) has ' +
              'no auto-register API.',
            ...APP_WRITE_ERRORS,
            502: 'BILLING_WEBHOOK_REGISTRATION_FAILED: the provider API rejected the registration call.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'register a billing provider webhook');
      const params = z
        .object({ id: z.string(), provider: providerNameSchema })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const application = await applicationsService.get(params.id, {
        tenantId: req.tenantId!,
      });
      const result = await registerProviderWebhook(
        params.id,
        params.provider as BillingProviderName,
        application.slug,
      );
      return { success: true, data: result };
    },
  );

  app.get(
    '/:id/billing-credentials/webhook-events',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'List recent INBOUND provider webhook events (Stripe/PayPal/Razorpay)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'The events Rekey received from the billing provider (subscription activated, ' +
          'payment captured, etc.). Filter by `?provider=`. This is the inbound log, distinct ' +
          "from outbound webhook deliveries (this Application's own /webhooks endpoints).",
        querystring: {
          type: 'object',
          properties: {
            provider: { type: 'string', enum: registryNames },
            ...paginationJsonSchema,
          },
        },
        response: {
          200: okPage(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                provider: { type: 'string', enum: registryNames },
                providerEventId: { type: 'string' },
                eventType: { type: 'string' },
                receivedAt: { type: 'string', format: 'date-time' },
                processedAt: { type: 'string', format: 'date-time', nullable: true },
                processingError: { type: 'string', nullable: true },
                status: { type: 'string', enum: ['error', 'processed', 'received'] },
              },
              required: ['id', 'provider', 'providerEventId', 'eventType', 'receivedAt', 'status'],
            },
            'A page of inbound provider webhook events, newest first.',
          ),
          ...errs({ 400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1) }).parse(req.params);
      const query = z
        .object({ provider: providerNameSchema.optional() })
        .merge(PaginationQuery)
        .parse(req.query);
      await ensureAppAccess(req, params.id, 'read');
      const { take, skip } = parsePagination(query);
      const where = {
        applicationId: params.id,
        ...(query.provider ? { provider: query.provider } : {}),
      };
      const [events, total] = await Promise.all([
        prisma.webhookEvent.findMany({
          where,
          select: {
            id: true,
            provider: true,
            providerEventId: true,
            eventType: true,
            receivedAt: true,
            processedAt: true,
            processingError: true,
          },
          orderBy: { receivedAt: 'desc' },
          take,
          skip,
        }),
        prisma.webhookEvent.count({ where }),
      ]);
      return {
        success: true,
        data: paged(
          events.map((e) => ({
            ...e,
            // processed cleanly → ok; recorded but errored → error; not yet processed → received.
            status: e.processingError ? 'error' : e.processedAt ? 'processed' : 'received',
            receivedAt: e.receivedAt.toISOString(),
            processedAt: e.processedAt?.toISOString() ?? null,
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  // ---------- Billing stats (operator revenue dashboard) ----------

  app.get(
    '/:id/billing/stats',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Revenue / subscription stats for this Application (Billing Overview tiles)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Subscription counters (active, past-due, canceled/new in the last 30 days, and ' +
          '`unpricedLiveSubscriptions`: live subscriptions on a plan that has a flat price which ' +
          'record no price of their own, zero on a healthy Application), MRR ' +
          '(ACTIVE recurring SUBSCRIPTION plans, each subscription at its own price and one ' +
          'with no price not counted, yearly normalized to monthly), 30-day payment ' +
          'volume + success/failure counts, and a 12-month UTC monthly revenue series. ' +
          'All amounts are in the smallest currency unit.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(ref('BillingStats'), 'Revenue and subscription stats for this Application.'),
          ...errs(DASHBOARD_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await billingStatsService.cached(id) };
    },
  );

  // ---------- Payments (operator billing view) ----------

  const PAYMENT_EMAIL_FILTER_MAX_PAYERS = 500;

  app.get(
    '/:id/payments',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List payments for this Application (newest first)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Operator view of every Payment row, subscription invoices and one-time charges. ' +
          'Filter by `status`, a `from`/`to` createdAt window, and `email`: any part of the paying ' +
          "end-user's email, case ignored, matched against at most 500 end-users. Joined with the paying " +
          "end-user's email where the payment is attributable to one. " +
          'Each row says whether it is `refundable` through Rekey and, when it is not, the `refundBlockedReason`: ' +
          'the judgement the refund route makes before it asks a provider. ' +
          'Sort with `?sort=createdAt|amount|status&order=asc|desc` (default createdAt desc).',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] },
            from: { type: 'string', format: 'date-time' },
            to: { type: 'string', format: 'date-time' },
            email: { type: 'string', minLength: 1, maxLength: 320 },
            sort: { type: 'string', enum: ['createdAt', 'amount', 'status'] },
            order: { type: 'string', enum: ['asc', 'desc'] },
            ...paginationJsonSchema,
          },
        },
        response: {
          200: okPage(
            TENANT_PAYMENT_JSON_SCHEMA,
            'A page of payments, sorted per `?sort`/`?order` (default createdAt desc).',
          ),
          ...errs({ 400: 'VALIDATION_ERROR: `limit`/`offset` out of range, or an invalid `status`/`sort`/`order`.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const q = z
        .object({
          status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED']).optional(),
          from: z.coerce.date().optional(),
          to: z.coerce.date().optional(),
          email: z.string().trim().min(1).max(320).optional(),
          sort: z.enum(['createdAt', 'amount', 'status']).optional(),
          order: z.enum(['asc', 'desc']).optional(),
        })
        .merge(PaginationQuery)
        .parse(req.query);
      const { take, skip } = parsePagination(q); // default 50, max 100
      const order = q.order ?? 'desc';
      const primaryOrder =
        q.sort === 'amount'
          ? { amount: order }
          : q.sort === 'status'
            ? { status: order }
            : { createdAt: order };
      // Payment has no relation to EndUser, so the email narrows to ids first.
      const payerIds = q.email
        ? (
            await prisma.endUser.findMany({
              where: { applicationId: id, email: { contains: q.email, mode: 'insensitive' } },
              select: { id: true },
              take: PAYMENT_EMAIL_FILTER_MAX_PAYERS,
            })
          ).map((u) => u.id)
        : undefined;
      const where = {
        applicationId: id,
        ...(q.status && { status: q.status }),
        ...(payerIds && { endUserId: { in: payerIds } }),
        ...((q.from || q.to) && {
          createdAt: {
            ...(q.from && { gte: q.from }),
            ...(q.to && { lte: q.to }),
          },
        }),
      };
      const [payments, total] = await Promise.all([
        prisma.payment.findMany({
          where,
          select: TENANT_PAYMENT_SELECT,
          // Stable secondary order by id so pages never overlap/skip when many
          // rows share the same sort value (e.g. equal amounts).
          orderBy: [primaryOrder, { id: 'desc' }],
          take,
          skip,
        }),
        prisma.payment.count({ where }),
      ]);
      return { success: true, data: paged(await toTenantPayments(id, payments), total, take, skip) };
    },
  );


  // ---------- Unapplied payments (money we could not apply) ----------

  const UNAPPLIED_STATUSES = ['OPEN', 'REFUNDED', 'ENTITLEMENT_GRANTED', 'DISMISSED'] as const;

  const unappliedRowSchema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      paymentId: { type: 'string' },
      provider: { type: 'string' },
      amount: { type: 'integer', description: 'Smallest currency unit.' },
      currency: { type: 'string' },
      refundedAmount: { type: 'integer', description: 'Cumulative amount already refunded, smallest currency unit.' },
      status: { type: 'string', enum: UNAPPLIED_STATUSES },
      endUserId: { type: 'string', nullable: true },
      endUserEmail: { type: 'string', nullable: true },
      providerPaymentId: { type: 'string', nullable: true },
      providerRefundId: { type: 'string', nullable: true },
      resolutionNote: { type: 'string', nullable: true },
      resolvedBy: { type: 'string', nullable: true },
      resolvedAt: { type: 'string', format: 'date-time', nullable: true },
      openedAt: { type: 'string', format: 'date-time' },
      ageDays: { type: 'integer', description: 'Whole days since the money arrived. Refund windows close and dispute windows open, so age decides which case to work first.' },
      refundable: { type: 'boolean', description: 'Whether Rekey can issue a refund through this provider.' },
    },
    required: ['id', 'paymentId', 'provider', 'amount', 'currency', 'refundedAmount', 'status', 'openedAt', 'ageDays', 'refundable'],
  } as const;

  app.get(
    '/:id/unapplied-payments',
    {
      config: { access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List unapplied payments for this Application (OLDEST first)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Money that reached a payment provider for something Rekey never applied: a ' +
          '`Payment` with status SUCCEEDED and no subscription. Usually a checkout that ' +
          'completed at the provider after Rekey stopped waiting for it, which means the ' +
          'customer most likely paid for something they expect to receive.\n\n' +
          'Rekey never refunds one of these on its own, see ' +
          'docs/billing.md → Unapplied payments. Sorted OLDEST first on purpose: this is a ' +
          'worklist, and refund windows close while card-network dispute windows stay open. ' +
          'Filter with `?status=`.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: UNAPPLIED_STATUSES },
            ...paginationJsonSchema,
          },
        },
        response: {
          200: okPage(unappliedRowSchema, 'A page of unapplied payments, oldest first.'),
          ...errs({ 400: 'VALIDATION_ERROR: `limit`/`offset` out of range, or an invalid `status`.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const q = z
        .object({ status: z.enum(UNAPPLIED_STATUSES).optional() })
        .merge(PaginationQuery)
        .parse(req.query);
      const { take, skip } = parsePagination(q);
      const page = await unappliedPaymentsService.list(id, {
        ...(q.status && { status: q.status }),
        limit: take,
        offset: skip,
      });
      return { success: true, data: paged(page.items, page.total, page.limit, page.offset) };
    },
  );

  app.post(
    '/:id/unapplied-payments/:caseId/refund',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Refund an unapplied payment',
        description:
          'Requires **write** access to this Application.\n\n' +
          'Issues a real refund at the provider and then resolves the case, in that order, ' +
          'a case is never marked refunded unless the provider accepted it.\n\n' +
          'Omit `amount` for a full refund of whatever remains unrefunded; every provider ' +
          'treats an absent amount that way, so Rekey never guesses the remainder itself. ' +
          'Partial refunds are supported by all three providers.\n\n' +
          'The response reports the case, not the money: Razorpay creates every refund ' +
          '`pending` and PayPal returns PENDING for eCheck-funded refunds, so the terminal ' +
          'outcome arrives later on the provider webhook. Provider fees are NOT returned by ' +
          'any of the three, so a refund costs the operator the original processing fee.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, caseId: { type: 'string' } },
          required: ['id', 'caseId'],
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            amount: { type: 'integer', minimum: 1, description: 'Smallest currency unit. Omit to refund everything that remains.' },
            note: { type: 'string', maxLength: 500, description: 'Why. Passed to the provider where it shows the buyer a reason, and recorded on the case.' },
          },
        },
        response: {
          200: ok(unappliedRowSchema, 'The resolved case.'),
          ...errs({
            400: 'VALIDATION_ERROR: `amount` above what remains unrefunded.',
            409:
              'UNAPPLIED_PAYMENT_ALREADY_RESOLVED: resolving twice would refund twice. ' +
              'BILLING_REFUND_UNSUPPORTED / BILLING_PAYMENT_NOT_REFUNDABLE: no refund route for this charge. ' +
              'BILLING_REFUND_WINDOW_CLOSED: the provider will not refund a charge this old. ' +
              'BILLING_PAYMENT_ALREADY_REFUNDED: the provider says it is already fully refunded.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const { caseId } = z.object({ caseId: z.string().min(1) }).parse(req.params);
      const body = z
        .object({ amount: z.number().int().positive().optional(), note: z.string().max(500).optional() })
        .parse(req.body ?? {});
      return {
        success: true,
        data: await unappliedPaymentsService.refund({
          applicationId: id,
          caseId,
          ...(body.amount !== undefined && { amount: body.amount }),
          ...(body.note && { note: body.note }),
          actorId: req.tenantUser!.id,
        }),
      };
    },
  );

  app.post(
    '/:id/unapplied-payments/:caseId/extend',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Keep an unapplied payment and extend the customer instead',
        description:
          'Requires **write** access to this Application.\n\n' +
          "The alternative to refunding: keep the money and give the customer time. Extends " +
          "the end-user's most recent subscription by `days` and re-provisions entitlements " +
          'through the normal machinery.\n\n' +
          'Extends from the later of the current period end and now, so a lapsed period does ' +
          'not hand the buyer days that are already in the past.\n\n' +
          'Needs Rekey to know who paid. A payment it could not attribute answers 409 ' +
          'UNAPPLIED_PAYMENT_UNATTRIBUTED, find the payer in the provider dashboard by the ' +
          'charge id and act from their end-user page instead.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, caseId: { type: 'string' } },
          required: ['id', 'caseId'],
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Days to add to the current period.' },
            note: { type: 'string', maxLength: 500 },
          },
          required: ['days'],
        },
        response: {
          200: ok(unappliedRowSchema, 'The resolved case.'),
          ...errs({
            400: 'VALIDATION_ERROR: `days` missing or out of range.',
            409:
              'UNAPPLIED_PAYMENT_ALREADY_RESOLVED: resolving twice would grant twice. ' +
              'UNAPPLIED_PAYMENT_UNATTRIBUTED: Rekey does not know which customer paid. ' +
              'UNAPPLIED_PAYMENT_NO_SUBSCRIPTION: that customer has nothing to extend.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const { caseId } = z.object({ caseId: z.string().min(1) }).parse(req.params);
      const body = z
        .object({ days: z.number().int().min(1).max(3650), note: z.string().max(500).optional() })
        .parse(req.body);
      return {
        success: true,
        data: await unappliedPaymentsService.grantEntitlement({
          applicationId: id,
          caseId,
          days: body.days,
          ...(body.note && { note: body.note }),
          actorId: req.tenantUser!.id,
          log: req.log,
        }),
      };
    },
  );

  app.post(
    '/:id/unapplied-payments/:caseId/dismiss',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Close an unapplied payment without moving money',
        description:
          'Requires **write** access to this Application.\n\n' +
          'For cases Rekey cannot see the resolution of, the operator refunded it in the ' +
          'provider dashboard, or settled with the buyer another way. Moves no money and ' +
          'grants nothing.\n\n' +
          '`note` is REQUIRED, unlike the other two actions: dismissal is the only ' +
          'disposition that leaves no other record of what happened to the money.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, caseId: { type: 'string' } },
          required: ['id', 'caseId'],
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { note: { type: 'string', minLength: 1, maxLength: 500 } },
          required: ['note'],
        },
        response: {
          200: ok(unappliedRowSchema, 'The resolved case.'),
          ...errs({
            400: 'VALIDATION_ERROR: `note` missing or empty.',
            409: 'UNAPPLIED_PAYMENT_ALREADY_RESOLVED: the case is not open.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const { caseId } = z.object({ caseId: z.string().min(1) }).parse(req.params);
      const body = z.object({ note: z.string().min(1).max(500) }).parse(req.body);
      return {
        success: true,
        data: await unappliedPaymentsService.dismiss({
          applicationId: id,
          caseId,
          note: body.note,
          actorId: req.tenantUser!.id,
        }),
      };
    },
  );

  // ---------- Dunning cases (failed-payment recovery) ----------

  app.get(
    '/:id/dunning',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'List dunning cases for this Application (newest first)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Failed-payment recovery cases. A case opens when a subscription goes PAST_DUE, ' +
          'sends reminder emails on day 0/3/7, and exhausts on day 14 (subscription canceled). ' +
          'The provider drives the actual card retries, see docs/billing.md → Dunning. ' +
          'Filter with `?status=`; sort with `?sort=openedAt|nextActionAt|status&order=asc|desc` ' +
          '(default openedAt desc).',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['OPEN', 'RECOVERED', 'EXHAUSTED', 'CANCELED'] },
            sort: { type: 'string', enum: ['openedAt', 'nextActionAt', 'status'] },
            order: { type: 'string', enum: ['asc', 'desc'] },
            ...paginationJsonSchema,
          },
        },
        response: {
          200: okPage(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                subscriptionId: { type: 'string' },
                endUserId: { type: 'string', nullable: true },
                endUserEmail: { type: 'string', nullable: true },
                organizationId: { type: 'string', nullable: true },
                status: { type: 'string', enum: ['OPEN', 'RECOVERED', 'EXHAUSTED', 'CANCELED'] },
                planSlug: { type: 'string' },
                planName: { type: 'string' },
                failedAttempts: { type: 'integer' },
                remindersSent: { type: 'integer' },
                lastFailureAt: { type: 'string', format: 'date-time', nullable: true },
                nextActionAt: { type: 'string', format: 'date-time', nullable: true },
                openedAt: { type: 'string', format: 'date-time' },
                closedAt: { type: 'string', format: 'date-time', nullable: true },
              },
              required: ['id', 'subscriptionId', 'status', 'planSlug', 'planName', 'failedAttempts', 'remindersSent', 'openedAt'],
            },
            'A page of dunning cases, sorted per `?sort`/`?order` (default openedAt desc).',
          ),
          ...errs({ 400: 'VALIDATION_ERROR: `limit`/`offset` out of range, or an invalid `status`/`sort`/`order`.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const q = z
        .object({
          status: z.enum(['OPEN', 'RECOVERED', 'EXHAUSTED', 'CANCELED']).optional(),
          sort: z.enum(['openedAt', 'nextActionAt', 'status']).optional(),
          order: z.enum(['asc', 'desc']).optional(),
        })
        .merge(PaginationQuery)
        .parse(req.query);
      const { take, skip } = parsePagination(q);
      const { items, total } = await listDunningCases(id, { status: q.status, sort: q.sort, order: q.order, take, skip });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  // ---------- OAuth provider config ----------

  app.put(
    '/:id/oauth-config/:provider',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · OAuth'],
        security: [{ tenantSession: [] }],
        summary: 'Set or rotate an OAuth provider config (clientId + clientSecret + redirectUri)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'clientSecret is encrypted at rest, and an edit may leave it out to keep the stored one. Public bits (clientId, redirectUri, scopes, issuerUrl) live in `oauthConfig`. ' +
          'Built-in providers: google, github, microsoft, discord, gitlab, slack, apple, oidc. ' +
          'For `oidc`, also pass `issuerUrl` (e.g. https://login.example.com), endpoints are auto-discovered. ' +
          'For `apple`, `clientId` is the Services ID and `clientSecret` the contents of the .p8 key, with `teamId` and `keyId`.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, provider: { type: 'string' } },
          required: ['id', 'provider'],
        },
        body: {
          type: 'object',
          required: ['clientId', 'redirectUri'],
          properties: {
            clientId: { type: 'string', minLength: 1, maxLength: 256 },
            clientSecret: {
              type: 'string',
              minLength: 1,
              maxLength: 1024,
              description:
                'Required when the provider is first set up, and when `clientId`, `issuerUrl`, `teamId` or `keyId` changes. ' +
                'For `apple`, the whole .p8 private key file. Omitted ' +
                'otherwise keeps the stored secret.',
            },
            redirectUri: { type: 'string', format: 'uri' },
            additionalRedirectUris: {
              type: 'array',
              maxItems: OAUTH_ADDITIONAL_REDIRECT_URIS_MAX,
              items: { type: 'string', minLength: 1, maxLength: 2048 },
              description:
                'Other redirect URIs your apps may name as `redirectUri` when they start a sign-in or an account ' +
                'link, such as a desktop app next to a website. `https` only, except `http` on 127.0.0.1, [::1] or ' +
                'localhost. Compared exactly; register each in the provider console too. Omitted keeps what is ' +
                'stored; an empty list leaves only `redirectUri`.',
            },
            scopes: { type: 'array', items: { type: 'string' } },
            issuerUrl: { type: 'string', format: 'uri' },
            teamId: { type: 'string', pattern: '^[A-Z0-9]{10}$', description: '`apple` only, and required there: the Team ID.' },
            keyId: {
              type: 'string',
              pattern: '^[A-Z0-9]{10}$',
              description: '`apple` only, and required there: the Key ID of the private key in `clientSecret`.',
            },
            hostedPortal: {
              type: 'boolean',
              default: false,
              description:
                "Offer this provider in the Application's hosted portal. Register the portal's sign-in page " +
                '(`<PUBLIC_PORTAL_URL>/<slug>/oauth/callback`) in the provider console first. Stored in `oauthConfig`.',
            },
            tokenExchangeAudiences: {
              type: 'array',
              maxItems: 20,
              items: { type: 'string', minLength: 1, maxLength: 256 },
              description:
                "Turns on `POST /api/v1/auth/oauth/{provider}/token-exchange`, which trades the provider's own " +
                'access token for a session. List who the provider issues those tokens to: its UserInfo answer ' +
                'must name one of them in `azp`, `client_id` or `aud`. Omitted keeps what is stored; an empty ' +
                'list turns the exchange off. `oidc` only. See docs/oauth-token-exchange.md.',
            },
            trustIssuerEmails: {
              type: 'boolean',
              description:
                '`oidc` only. Treat every email this issuer returns as verified when it sends no ' +
                '`email_verified` (an explicit `false` is still refused). **Security:** the issuer can then ' +
                'link to, and take over, any end-user holding the same address, including password accounts; ' +
                'those end-users are stored as verified, pass `requireEmailVerification`, and are reported ' +
                'as verified to relying parties. Turn on only for an issuer you run that never lets someone ' +
                'hold an address they do not own. Omitted keeps what is stored. A save that changes ' +
                '`issuerUrl` always turns it off, even with `true` sent; save again to trust the new issuer.',
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                provider: { type: 'string', enum: ['google', 'github', 'microsoft', 'discord', 'gitlab', 'slack', 'apple', 'oidc'] },
                configured: { type: 'boolean', enum: [true] },
                additionalRedirectUris: { type: 'array', items: { type: 'string' } },
                hostedPortal: { type: 'boolean' },
                trustIssuerEmails: { type: 'boolean', description: '`oidc` only.' },
              },
              required: ['provider', 'configured', 'additionalRedirectUris', 'hostedPortal'],
            },
            'Confirmation, clientSecret is never echoed back.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR: `provider` unsupported, or a field failed schema validation; or ' +
              'URL_NOT_HTTPS: `issuerUrl` is plain http and the deployment runs in production ' +
              'without `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`; or OAUTH_CLIENT_SECRET_REQUIRED: `clientSecret` is missing ' +
              'on a first setup, or with a changed `clientId`, `issuerUrl`, `teamId` or `keyId`; or ' +
              'OAUTH_APPLE_CONFIG_INVALID: `teamId` or `keyId` is missing, or `clientSecret` is not a P-256 private key.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'configure a sign-in provider');
      const SUPPORTED = ['google', 'github', 'microsoft', 'discord', 'gitlab', 'slack', 'apple', 'oidc'] as const;
      const { id, provider } = z
        .object({ id: z.string().min(1), provider: z.enum(SUPPORTED) })
        .parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = z
        .object({
          clientId: z.string().min(1).max(256),
          clientSecret: z.string().min(1).max(1024).optional(),
          redirectUri: z.string().url(),
          additionalRedirectUris: z.array(OAuthRedirectUriSchema).max(OAUTH_ADDITIONAL_REDIRECT_URIS_MAX).optional(),
          scopes: z.array(z.string()).optional(),
          issuerUrl: z.string().url().optional(),
          teamId: z.string().max(10).optional(),
          keyId: z.string().max(10).optional(),
          hostedPortal: z.boolean().optional(),
          tokenExchangeAudiences: z.array(z.string().min(1).max(256)).max(20).optional(),
          trustIssuerEmails: z.boolean().optional(),
        })
        .parse(req.body);
      if (provider === 'apple') {
        assertAppleConfig({
          ...(body.teamId !== undefined && { teamId: body.teamId }),
          ...(body.keyId !== undefined && { keyId: body.keyId }),
          ...(body.clientSecret !== undefined && { privateKey: body.clientSecret }),
        });
      }
      // OIDC requires an issuerUrl; everything else ignores it.
      if (provider === 'oidc' && !body.issuerUrl) {
        throw new Error('OIDC provider requires `issuerUrl`.');
      }
      // Security: the client secret and every sign-in code are posted to the
      // endpoints this issuer names, so it gets the same https rule as a webhook.
      if (body.issuerUrl !== undefined && isPlainHttp(body.issuerUrl) && plainHttpRefused()) {
        throw urlNotHttps('The issuer URL');
      }
      const saved = await oauthService.setProviderConfig({
        applicationId: id,
        providerName: provider,
        public: {
          clientId: body.clientId,
          redirectUri: body.redirectUri,
          ...(body.scopes !== undefined && { scopes: body.scopes }),
          ...(body.issuerUrl !== undefined && { issuerUrl: body.issuerUrl }),
          ...(provider === 'apple' && { teamId: body.teamId!, keyId: body.keyId! }),
        },
        ...(body.additionalRedirectUris !== undefined && { additionalRedirectUris: body.additionalRedirectUris }),
        ...(body.hostedPortal !== undefined && { hostedPortal: body.hostedPortal }),
        ...(body.tokenExchangeAudiences !== undefined && { tokenExchangeAudiences: body.tokenExchangeAudiences }),
        ...(body.trustIssuerEmails !== undefined && { trustIssuerEmails: body.trustIssuerEmails }),
        ...(body.clientSecret !== undefined && { clientSecret: body.clientSecret }),
      });
      // Which issuer is trusted to vouch for addresses decides who can claim an
      // account, so who set it and when is kept.
      void recordSecurityEvent({
        type: 'app.auth_config_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: {
          oauthProvider: provider,
          redirectUris: [body.redirectUri, ...saved.additionalRedirectUris],
          ...(provider === 'oidc' && { issuerUrl: body.issuerUrl, trustIssuerEmails: saved.trustIssuerEmails }),
        },
      });
      return {
        success: true,
        data: {
          provider,
          configured: true,
          additionalRedirectUris: saved.additionalRedirectUris,
          hostedPortal: saved.hostedPortal,
          ...(provider === 'oidc' && { trustIssuerEmails: saved.trustIssuerEmails }),
        },
      };
    },
  );

  app.delete(
    '/:id/oauth-config/:provider',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · OAuth'],
        security: [{ tenantSession: [] }],
        summary: 'Remove an OAuth provider config',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, provider: { type: 'string' } },
          required: ['id', 'provider'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                provider: { type: 'string', enum: ['google', 'github', 'microsoft', 'discord', 'gitlab', 'slack', 'apple', 'oidc'] },
                configured: { type: 'boolean', enum: [false] },
              },
              required: ['provider', 'configured'],
            },
            'Confirmation. Idempotent, removing an already-unconfigured provider still 200s.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `provider` unsupported.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const SUPPORTED = ['google', 'github', 'microsoft', 'discord', 'gitlab', 'slack', 'apple', 'oidc'] as const;
      const { id, provider } = z
        .object({ id: z.string().min(1), provider: z.enum(SUPPORTED) })
        .parse(req.params);
      await ensureAppAccess(req, id, 'write');
      await oauthService.removeProviderConfig({ applicationId: id, providerName: provider });
      return { success: true, data: { provider, configured: false } };
    },
  );

  // ---------- End-users (read-only listing for picker UI) ----------

  app.get(
    '/:id/end-users',
    {
      config: { access: { scope: 'end-users:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List recent end-users (for license issuance pickers etc.)',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.\n\n' +
          'Sort with `?sort=createdAt|email|lastSignedInAt|lastActiveOn&order=asc|desc` (default createdAt desc). ' +
          '`lastSignedInAt` and `lastActiveOn` list users with no value last, in either order. ' +
          '`?banned=true` lists only banned end-users, `false` only the rest. A ban no longer ' +
          'applies to an erased end-user, so erased rows count as not banned and list `bannedAt: null`.\n\n' +
          'Filters (all AND-ed): activity (`activeFrom`, `activeTo`, `inactiveForDays`, `minSignIns`), creation ' +
          '(`createdFrom`, `createdTo`, `createdVia`), latest values (`platform`, `country`, `lastSignInVia`), ' +
          '`onboarding`, `mfa`, `plan` (needs `billing:read`) and `org` (needs `organizations:read`). A filter the ' +
          'caller may not use is refused, never ignored.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: {
            search: { type: 'string', maxLength: 254 },
            emailVerified: { type: 'boolean' },
            banned: { type: 'boolean' },
            subscriptionStatus: {
              type: 'string',
              enum: ['PENDING', 'ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED'],
            },
            sort: { type: 'string', enum: ['createdAt', 'email', 'lastSignedInAt', 'lastActiveOn'] },
            order: { type: 'string', enum: ['asc', 'desc'] },
            ...END_USER_LIST_FILTER_JSON_SCHEMA,
            ...paginationJsonSchema,
          },
        },
        response: {
          200: okPage(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                email: { type: 'string', format: 'email' },
                emailVerified: { type: 'boolean' },
                role: { type: 'string' },
                metadata: { type: 'object', nullable: true, additionalProperties: true },
                bannedAt: { type: 'string', format: 'date-time', nullable: true },
                createdAt: { type: 'string', format: 'date-time' },
                lastSignedInAt: { type: 'string', format: 'date-time', nullable: true },
                lastActiveOn: {
                  type: 'string',
                  format: 'date',
                  nullable: true,
                  description: 'The last UTC day the user signed in or refreshed a session.',
                },
                lastPlatform: { type: 'string', nullable: true },
                lastCountry: { type: 'string', nullable: true },
                profile: { type: 'object', additionalProperties: true },
                onboardingStatus: {
                  type: 'string',
                  enum: [...ONBOARDING_STATUSES],
                  description: 'Recorded only: Rekey gates nothing on it.',
                },
                createdVia: CREATED_VIA_JSON_SCHEMA,
              },
              required: ['id', 'email', 'emailVerified', 'role', 'bannedAt', 'createdAt', 'lastSignedInAt', 'onboardingStatus', 'createdVia'],
            },
            'A page of end-users, sorted per `?sort`/`?order` (default createdAt desc, default page size 25).',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `limit`/`offset` out of range, or an invalid `sort`/`order`/`subscriptionStatus` or filter.',
            ...APP_READ_ERRORS,
            403:
              APP_READ_ERRORS[403] +
              ' Or SCOPE_INSUFFICIENT: `subscriptionStatus` or `plan` without `billing:read`, or `org` without `organizations:read`.',
            404:
              APP_READ_ERRORS[404] +
              ' Or PLAN_NOT_FOUND or ORGANIZATION_NOT_FOUND: the `plan` or `org` filter names one this Application does not have.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      const access = await ensureAppAccess(req, id, 'read');
      const q = z
        .object({
          search: z.string().max(254).optional(),
          // Fastify's Ajv coerces "true"/"false" query strings to booleans
          // via the querystring schema above before zod sees them.
          emailVerified: z.boolean().optional(),
          banned: z.boolean().optional(),
          subscriptionStatus: z
            .enum(['PENDING', 'ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED'])
            .optional(),
          sort: z.enum(['createdAt', 'email', 'lastSignedInAt', 'lastActiveOn']).optional(),
          order: z.enum(['asc', 'desc']).optional(),
        })
        .merge(PaginationQuery)
        .merge(EndUserListFilterQuery)
        .parse(req.query);
      // The rows carry no plan, but this filter is a per-user paying/churned
      // oracle: ask for ACTIVE, then CANCELED, and you have the book of business
      // by name. It is a billing question asked of the end-users domain, so it
      // needs the billing scope. REFUSED rather than ignored: silently dropping
      // it would return an unfiltered list the caller reads as filtered.
      if (q.subscriptionStatus !== undefined && !access.scopes.has('billing:read')) {
        throw scopeDenied('billing:read');
      }
      const { take, skip } = parsePagination(q, 25);
      const order = q.order ?? 'desc';
      // The endpoint the functional audit caught truncating: 36 rows in the
      // database, 25 returned, and nothing in the response saying so. `total`
      // and `hasMore` are the fix.
      const where = {
        applicationId: id,
        // An email fragment, or exactly one of: the end-user id, a device id,
        // a subscription id, or the account id a linked sign-in provider knows
        // them by. The exact matches are what a support desk is handed.
        ...(q.emailVerified !== undefined && { emailVerified: q.emailVerified }),
        ...(q.banned === true && { bannedAt: { not: null }, erasedAt: null }),
        ...(q.banned === false && { OR: [{ bannedAt: null }, { erasedAt: { not: null } }] }),
        ...(q.subscriptionStatus && {
          subscriptions: { some: { status: q.subscriptionStatus } },
        }),
        AND: [
          ...(q.search
            ? [
                {
                  OR: [
                    { email: { contains: q.search.toLowerCase() } },
                    { id: q.search },
                    { devices: { some: { id: q.search } } },
                    { subscriptions: { some: { id: q.search } } },
                    { oauthIdentities: { some: { providerAccountId: q.search } } },
                  ],
                },
              ]
            : []),
          ...(await endUserListWhere(id, q, access.scopes)),
        ],
      };
      const [users, total] = await Promise.all([
        prisma.endUser.findMany({
          where,
          // Stable secondary order by id keeps pagination consistent on ties.
          orderBy: [endUserListOrder(q.sort, order), { id: 'desc' }],
          take,
          skip,
          select: END_USER_LIST_SELECT,
        }),
        prisma.endUser.count({ where }),
      ]);
      return { success: true, data: paged(users.map(endUserListRow), total, take, skip) };
    },
  );

  // ---------- End-users: manual create / edit / delete ----------
  //
  // Sign-up via the SDK is the primary path; these endpoints exist for
  // operators to seed users (data migrations, support flows, invitations
  // outside the app). Same Application scoping, same uniqueness invariants
  // (email is unique per Application).

  app.post(
    '/:id/end-users',
    {
      // Generic Idempotency-Key header support (scoped to the workspace).
      config: { access: { scope: 'end-users:write' }, idempotency: true, operatorToken: true },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Create an end-user manually (operator-driven)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Use this for support seeding / data migrations. The SDK\'s public sign-up endpoint is ' +
          'the normal path. Password is optional, if omitted, the user can only sign in via OAuth ' +
          'or via password-reset flow. Marks the email verified by default since an operator vouched.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            password: { type: 'string', minLength: 8, maxLength: 128 },
            role: { type: 'string', minLength: 1, maxLength: 40 },
            metadata: { type: 'object', additionalProperties: true },
            emailVerified: { type: 'boolean' },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                email: { type: 'string', format: 'email' },
                emailVerified: { type: 'boolean' },
                role: { type: 'string' },
                metadata: { type: 'object', nullable: true, additionalProperties: true },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'email', 'emailVerified', 'role', 'createdAt'],
            },
            'The created end-user.',
          ),
          // NOTE: 409 is declared as its own literal key (not folded into the `errs()` spread
          // below) because the handler's catch block calls `reply.status(409)` directly, with
          // Fastify's typed reply, `.status()` only accepts status codes that appear as literal
          // keys of `schema.response`, and a spread of `errs()`'s `Record<number, JsonSchema>`
          // return type doesn't preserve individual literals. This 409 is also hand-built in the
          // handler's catch block, bypassing the normal RekeyError path, it omits `requestId`
          // (present on every other error this API returns). See the final report.
          409: errs({ 409: 'EMAIL_ALREADY_EXISTS: another end-user in this Application already uses that email.' })[409],
          ...errs({
            400:
              'METADATA_TOO_LARGE: `metadata` exceeds the size limit; or ' +
              'END_USER_ROLE_UNKNOWN: `role` is not defined for this Application; or ' +
              'VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
            403: APP_WRITE_ERRORS[403] + ' Or TENANT_QUOTA_EXCEEDED: the workspace end-user limit is reached.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = z
        .object({
          email: z.string().email().max(254),
          password: z.string().min(8).max(128).optional(),
          role: z.string().min(1).max(40).optional(),
          metadata: z.record(z.unknown()).optional(),
          emailVerified: z.boolean().optional(),
        })
        .parse(req.body);
      // Same 16KB ceiling every other metadata writer applies. An operator is
      // trusted with the CONTENT of this blob (it is where the OIDC claims
      // live), not with the size of the jsonb column every auth-path query
      // reads back.
      if (body.metadata !== undefined) assertMetadataWithinLimit(body.metadata);
      // Workspace ceiling. Operator-driven seeding is still creation, so it is
      // gated identically to SDK sign-up, otherwise the quota is one panel
      // click away from being irrelevant.
      await assertEndUserQuota(req.tenantId!);
      const passwordHash = body.password ? await hashPassword(body.password) : null;
      // Resolve role: explicit pick must exist in the catalog; otherwise
      // assign the application's default.
      const roleName = body.role
        ? (await applicationRolesService.assertExists(id, body.role), body.role)
        : (await applicationRolesService.getDefault(id)).name;
      try {
        const { created, deliveryIds } = await prisma.$transaction(async (tx) => {
          const row = await tx.endUser.create({
            data: {
              applicationId: id,
              email: body.email.toLowerCase(),
              passwordHash,
              role: roleName,
              emailVerified: body.emailVerified ?? true,
              createdVia: 'operator',
              ...(body.metadata !== undefined && { metadata: body.metadata as never }),
            },
          });
          const ids = await enqueueEvent(tx, {
            applicationId: id,
            type: 'user.created',
            data: { user: userSnapshot(row), via: 'operator' },
          });
          return { created: row, deliveryIds: ids };
        });
        kickDeliveries(deliveryIds);
        return reply.status(201).send({
          success: true,
          data: {
            id: created.id,
            email: created.email,
            emailVerified: created.emailVerified,
            role: created.role,
            metadata: created.metadata,
            createdAt: created.createdAt,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          // Same reason as the licenses 404 below: hand-building the envelope
          // bypasses `rekeyErrorHandler` and drops `requestId`.
          throw new RekeyError({
            statusCode: 409,
            code: 'EMAIL_ALREADY_EXISTS',
            message: 'An end-user with that email already exists in this Application.',
            fix: 'Pick a different email or use the existing user.',
          });
        }
        throw e;
      }
    },
  );

  app.get(
    '/:id/end-users/:euid',
    {
      config: { access: { scope: 'end-users:read' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Get one end-user with their passkeys + recent impersonation audits',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                endUser: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    applicationId: { type: 'string' },
                    email: { type: 'string', format: 'email' },
                    emailVerified: { type: 'boolean' },
                    role: { type: 'string' },
                    metadata: { type: 'object', nullable: true, additionalProperties: true },
                    erasedAt: { type: 'string', format: 'date-time', nullable: true },
                    erasedBy: { type: 'string', nullable: true },
                    createdVia: CREATED_VIA_JSON_SCHEMA,
                    bannedAt: { type: 'string', format: 'date-time', nullable: true },
                    bannedBy: { type: 'string', nullable: true },
                    banReason: { type: 'string', nullable: true },
                    createdAt: { type: 'string', format: 'date-time' },
                    updatedAt: { type: 'string', format: 'date-time' },
                    failedSignInAttempts: {
                      type: 'integer',
                      description: 'Sourced live from the Redis brute-force limiter, not a stored column.',
                    },
                    lockedUntil: { type: 'string', format: 'date-time', nullable: true },
                  },
                  required: [
                    'id', 'applicationId', 'email', 'emailVerified', 'role', 'createdVia', 'createdAt',
                    'updatedAt', 'failedSignInAttempts', 'lockedUntil',
                  ],
                },
                mfa: {
                  type: 'object',
                  nullable: true,
                  description: 'The authenticator app on the account, null when there is none. `enrolled` false is a setup never finished.',
                  properties: {
                    enrolled: { type: 'boolean' },
                    enrolledAt: { type: 'string', format: 'date-time', nullable: true },
                  },
                  required: ['enrolled', 'enrolledAt'],
                },
                passkeys: {
                  type: 'array',
                  // Bounded by construction, an end-user registers a handful of authenticators.
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      credentialId: { type: 'string' },
                      deviceName: { type: 'string', nullable: true },
                      lastUsedAt: { type: 'string', format: 'date-time', nullable: true },
                      createdAt: { type: 'string', format: 'date-time' },
                    },
                    required: ['id', 'credentialId', 'createdAt'],
                  },
                },
                recentImpersonations: {
                  type: 'array',
                  description: 'Most recent 20 impersonation-audit rows for this end-user.',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      operatorUserId: { type: 'string' },
                      operatorEmail: {
                        type: 'string',
                        nullable: true,
                        description:
                          'Email of the operator who minted the token, resolved at read time. Null when that ' +
                          'operator account no longer exists.',
                      },
                      reason: { type: 'string', nullable: true },
                      startedAt: { type: 'string', format: 'date-time' },
                      endedAt: { type: 'string', format: 'date-time', nullable: true },
                      ip: {
                        type: 'string',
                        nullable: true,
                        description: 'The address the impersonating operator came from. In full only for OWNER or ADMIN holding `activity:read`; otherwise masked to the /24 (IPv4) or /48 (IPv6) network, for example `203.0.113.0/24`.',
                      },
                    },
                    required: ['id', 'operatorUserId', 'operatorEmail', 'startedAt'],
                  },
                },
              },
              required: ['endUser', 'passkeys', 'recentImpersonations'],
            },
            'The end-user plus their passkeys and recent impersonation audit trail.',
          ),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const ip = await operatorIpProjection(req);
      const eu = await prisma.endUser.findUnique({
        where: { id: params.euid },
        select: {
          id: true,
          applicationId: true,
          email: true,
          emailVerified: true,
          role: true,
          metadata: true,
          erasedAt: true,
          erasedBy: true,
          createdVia: true,
          bannedAt: true,
          bannedBy: true,
          banReason: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      if (!eu || eu.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      const [passkeys, mfaCredential, recentImpersonations, lockState] = await Promise.all([
        prisma.webAuthnCredential.findMany({
          where: { endUserId: eu.id },
          select: { id: true, credentialId: true, deviceName: true, lastUsedAt: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.mfaCredential.findUnique({ where: { endUserId: eu.id }, select: { enrolledAt: true } }),
        prisma.impersonationAudit.findMany({
          where: { endUserId: eu.id },
          orderBy: { startedAt: 'desc' },
          take: 20,
        }),
        endUserLockState(eu.applicationId, eu.email),
      ]);
      // Who impersonated them, by email, the same read-time lookup the
      // security-events feed does (`withActorEmails`), and for the same reason.
      const impersonators = await withActorEmails(
        recentImpersonations.map((r) => ({
          actorType: 'operator',
          actorId: r.operatorUserId,
          applicationId: eu.applicationId,
        })),
      );
      return {
        success: true,
        data: {
          // The panel has always declared `failedSignInAttempts` + `lockedUntil`
          // on this payload, but this select never returned them: the lock badge
          // read `undefined` and rendered "none" for every account, locked or
          // not. They are real now, sourced from the limiter.
          endUser: { ...eu, createdVia: eu.createdVia ?? 'unknown', ...lockState },
          mfa: mfaCredential
            ? { enrolled: mfaCredential.enrolledAt !== null, enrolledAt: mfaCredential.enrolledAt?.toISOString() ?? null }
            : null,
          passkeys: passkeys.map((p) => ({
            ...p,
            lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
            createdAt: p.createdAt.toISOString(),
          })),
          recentImpersonations: recentImpersonations.map((r, i) => ({
            id: r.id,
            operatorUserId: r.operatorUserId,
            operatorEmail: impersonators[i]?.actorEmail ?? null,
            reason: r.reason,
            startedAt: r.startedAt.toISOString(),
            endedAt: r.endedAt?.toISOString() ?? null,
            ip: ip(r.ip),
          })),
        },
      };
    },
  );

  app.get(
    '/:id/end-users/:euid/billing',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Get an end-user's subscriptions, payments + licenses (operator billing view)",
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                subscriptions: {
                  type: 'array',
                  description: 'Most recent 100, newest first.',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      status: { type: 'string', enum: ['PENDING', 'ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED'] },
                      provider: { type: 'string' },
                      providerSubId: { type: 'string', nullable: true },
                      currentPeriodEnd: { type: 'string', format: 'date-time', nullable: true },
                      accessEndsAt: {
                        type: 'string',
                        format: 'date-time',
                        nullable: true,
                        description:
                          'When an externally billed subscription stops entitling unless a later event extends it. ' +
                          'Null where the Application sets no `externalExpiryGraceDays`, and for every subscription Rekey bills.',
                      },
                      cancelAt: { type: 'string', format: 'date-time', nullable: true },
                      canceledAt: { type: 'string', format: 'date-time', nullable: true },
                      cancelReason: { type: 'string', nullable: true, description: 'Why the subscriber cancelled, when they said.' },
                      cancelFeedback: { type: 'string', nullable: true, description: "The subscriber's own words on cancel." },
                      beneficiaryOrgId: { type: 'string', nullable: true },
                      entitlementOverrides: {
                        type: 'object',
                        nullable: true,
                        additionalProperties: true,
                        description:
                          'Sparse map of `KIND:key` to the value this subscription gets instead of the ' +
                          'plan\'s. Null when nothing has been overridden. Edited through ' +
                          'PATCH /subscriptions/{subId}/entitlement-overrides.',
                      },
                      createdAt: { type: 'string', format: 'date-time' },
                      plan: {
                        type: 'object',
                        properties: {
                          slug: { type: 'string' },
                          name: { type: 'string' },
                          kind: { type: 'string' },
                          interval: { type: 'string', nullable: true },
                        },
                        required: ['slug', 'name', 'kind'],
                      },
                      price: {
                        type: 'object',
                        nullable: true,
                        description:
                          'What this subscription costs: the price its checkout, grant or import ' +
                          "fixed, which can be in another currency than the plan's default. Null " +
                          "for a subscription with no price of its own; the plan's is never " +
                          'reported in its place.',
                        properties: {
                          amount: { type: 'integer', description: 'Integer, minor units of `currency` (cents for USD, whole yen for JPY).' },
                          currency: { type: 'string', description: 'ISO 4217 code.' },
                        },
                        required: ['amount', 'currency'],
                      },
                    },
                    required: ['id', 'status', 'provider', 'createdAt', 'plan', 'price'],
                  },
                },
                payments: {
                  type: 'array',
                  description: 'Most recent 50, newest first.',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      amount: { type: 'integer' },
                      refundedAmount: { type: 'integer', description: 'How much of `amount` has been refunded, in the same minor units.' },
                      currency: { type: 'string' },
                      status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] },
                      description: { type: 'string', nullable: true },
                      providerPaymentId: { type: 'string', nullable: true },
                      subscriptionId: { type: 'string', nullable: true },
                      createdAt: { type: 'string', format: 'date-time' },
                    },
                    required: ['id', 'amount', 'currency', 'status', 'createdAt'],
                  },
                },
                licenses: {
                  type: 'array',
                  description: 'Most recent 100, newest first.',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      kind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'] },
                      status: { type: 'string' },
                      keyPrefix: { type: 'string' },
                      seatsAllowed: { type: 'integer', nullable: true },
                      organizationId: { type: 'string', nullable: true },
                      expiresAt: { type: 'string', format: 'date-time', nullable: true },
                      createdAt: { type: 'string', format: 'date-time' },
                      plan: {
                        type: 'object',
                        properties: { slug: { type: 'string' }, name: { type: 'string' } },
                        required: ['slug', 'name'],
                      },
                    },
                    required: ['id', 'kind', 'status', 'keyPrefix', 'createdAt', 'plan'],
                  },
                },
              },
              required: ['subscriptions', 'payments', 'licenses'],
            },
            "The end-user's billing history. Each array is a bounded recent-N tail, not paginated.",
          ),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const existing = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!existing || existing.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      const [subscriptions, payments, licenses] = await Promise.all([
        prisma.subscription.findMany({
          where: { applicationId: params.id, endUserId: params.euid },
          select: {
            id: true,
            status: true,
            provider: true,
            providerSubId: true,
            currentPeriodEnd: true,
            accessEndsAt: true,
            cancelAt: true,
            canceledAt: true,
            cancelReason: true,
            cancelFeedback: true,
            beneficiaryOrgId: true,
            // What the operator has deviated from the plan for this one
            // customer. The panel edits it through the overrides route and
            // needs to show the current state next to the form.
            entitlementOverrides: true,
            createdAt: true,
            currency: true,
            unitAmount: true,
            plan: { select: { slug: true, name: true, kind: true, interval: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 100,
        }),
        prisma.payment.findMany({
          where: { applicationId: params.id, endUserId: params.euid },
          select: {
            id: true,
            amount: true,
            refundedAmount: true,
            currency: true,
            status: true,
            description: true,
            providerPaymentId: true,
            subscriptionId: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
        prisma.license.findMany({
          where: { applicationId: params.id, endUserId: params.euid },
          select: {
            id: true,
            kind: true,
            status: true,
            keyPrefix: true,
            seatsAllowed: true,
            organizationId: true,
            expiresAt: true,
            createdAt: true,
            plan: { select: { slug: true, name: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 100,
        }),
      ]);
      return {
        success: true,
        data: {
          subscriptions: subscriptions.map(({ currency, unitAmount, ...s }) => ({
            ...s,
            price: subscriptionOwnPrice({ currency, unitAmount }),
            currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
            accessEndsAt: s.accessEndsAt?.toISOString() ?? null,
            cancelAt: s.cancelAt?.toISOString() ?? null,
            canceledAt: s.canceledAt?.toISOString() ?? null,
            createdAt: s.createdAt.toISOString(),
          })),
          payments: payments.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
          licenses: licenses.map((l) => ({
            ...l,
            expiresAt: l.expiresAt?.toISOString() ?? null,
            createdAt: l.createdAt.toISOString(),
          })),
        },
      };
    },
  );

  app.patch(
    '/:id/end-users/:euid',
    {
      config: { access: { scope: 'end-users:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Patch an end-user (role, metadata, verified flag)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'The email is not changed here: use POST /:id/end-users/:euid/email. To change a password use the ' +
          'password-reset flow. Pass `metadata: null` to clear; pass an object to overwrite, partial ' +
          'merges aren\'t supported because Json columns can\'t deep-merge atomically.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        body: {
          type: 'object',
          properties: {
            role: { type: 'string', minLength: 1, maxLength: 40 },
            metadata: {},
            emailVerified: { type: 'boolean' },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                email: { type: 'string', format: 'email' },
                emailVerified: { type: 'boolean' },
                role: { type: 'string' },
                metadata: { type: 'object', nullable: true, additionalProperties: true },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'email', 'emailVerified', 'role', 'createdAt'],
            },
            'The patched end-user.',
          ),
          ...errs({
            400:
              'METADATA_TOO_LARGE: `metadata` exceeds the size limit; or ' +
              'END_USER_ROLE_UNKNOWN: `role` is not defined for this Application; or ' +
              'VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), euid: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const body = z
        .object({
          role: z.string().min(1).max(40).optional(),
          metadata: z.union([z.record(z.unknown()), z.null()]).optional(),
          emailVerified: z.boolean().optional(),
        })
        .parse(req.body);
      // Same 16KB ceiling as every other writer, see the create route above.
      // This one replaces wholesale rather than merging, so the check is on
      // exactly what will be stored.
      if (body.metadata) assertMetadataWithinLimit(body.metadata);
      // Confirm the user belongs to this Application (cross-app guard).
      const existing = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!existing || existing.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      // Validate role against the catalog before writing, prevents typos
      // from creating phantom roles via the panel.
      if (body.role !== undefined) {
        await applicationRolesService.assertExists(params.id, body.role);
      }
      const changed = [
        ...(body.role !== undefined && body.role !== existing.role ? ['role'] : []),
        ...(body.emailVerified !== undefined && body.emailVerified !== existing.emailVerified
          ? ['emailVerified']
          : []),
        ...(body.metadata !== undefined && !isDeepStrictEqual(body.metadata, existing.metadata)
          ? ['metadata']
          : []),
      ];
      const { updated, deliveryIds } = await prisma.$transaction(async (tx) => {
        const row = await tx.endUser.update({
          where: { id: params.euid },
          data: {
            ...(body.role !== undefined && { role: body.role }),
            ...(body.emailVerified !== undefined && { emailVerified: body.emailVerified }),
            ...(body.metadata !== undefined && { metadata: body.metadata as never }),
          },
        });
        const ids = await enqueueUserUpdated(tx, { user: row, changed, via: 'operator' });
        return { updated: row, deliveryIds: ids };
      });
      kickDeliveries(deliveryIds);
      return {
        success: true,
        data: {
          id: updated.id,
          email: updated.email,
          emailVerified: updated.emailVerified,
          role: updated.role,
          metadata: updated.metadata,
          createdAt: updated.createdAt,
        },
      };
    },
  );

  // DELETE /:id/end-users/:euid           → plain delete (cascade)
  // DELETE /:id/end-users/:euid?erasure=true → GDPR erasure (tombstone + retain)
  //
  // BOTH are workspace-OWNER only. See the gate in the handler for why they are
  // now the same floor rather than two.
  //
  // Plain delete relies on the schema's onDelete:Cascade FKs: the EndUser row
  // and EVERY dependent row (including the financial records) are removed. It
  // predates erasure and is the more destructive of the two, which is the
  // opposite of how the two floors used to read.
  //
  // Erasure (roadmap §10) is the GDPR-correct path: it hard-deletes PII/auth
  // rows, TOMBSTONES the EndUser (email anonymized, passwordHash cleared,
  // `erasedAt` set, the user can never authenticate again), and RETAINS but
  // PII-scrubs financial rows (Payment/Subscription/License/CreditLedger/Usage)
  // so accounting/legal-retention obligations are met.
  // See docs/data-erasure.md for the per-model matrix.
  app.delete(
    '/:id/end-users/:euid',
    {
      config: { access: { floor: true } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary:
          'Delete an end-user (cascade), or GDPR-erase them with ?erasure=true (tombstone + retain financials)',
        description:
          'Requires the **workspace OWNER** role, for both forms. No application grant unlocks ' +
          'either, and neither does ADMIN.\n\n' +
          'A plain delete cascades: the end-user and every dependent row go, including payments, ' +
          'subscriptions, licenses, the credit ledger and usage. It is unrecoverable and it ' +
          'destroys the accounting record. An erasure (`?erasure=true`) tombstones the account and ' +
          '**retains** those rows, anonymized, it is what a data-subject request actually asks ' +
          'for, and the one to reach for. Both forms close an open support case (cause `erased`), ' +
          "remove the operator's reason from every support case on the account and delete the cases' notes.",
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        querystring: {
          type: 'object',
          properties: {
            erasure: {
              type: 'string',
              enum: ['true', 'false'],
              description:
                'When "true", performs a GDPR erasure (tombstone + anonymized financial retention) ' +
                'instead of a hard cascade delete. Both forms are workspace-OWNER only.',
            },
          },
        },
        response: {
          200: ok(
            {
              oneOf: [
                {
                  type: 'object',
                  description: 'Plain delete (default, `?erasure` unset or "false").',
                  properties: { removed: { type: 'boolean', enum: [true] } },
                  required: ['removed'],
                },
                {
                  type: 'object',
                  description: 'GDPR erasure (`?erasure=true`).',
                  properties: {
                    erased: { type: 'boolean', description: 'False when the end-user was already a tombstone (idempotent no-op).' },
                    erasedAt: { type: 'string', format: 'date-time' },
                    alreadyErased: { type: 'boolean' },
                  },
                  required: ['erased', 'erasedAt', 'alreadyErased'],
                },
              ],
            },
            'Confirmation. Shape depends on `?erasure`.',
          ),
          ...errs({
            403:
              APP_WRITE_ERRORS[403] +
              ' Or TENANT_ROLE_INSUFFICIENT: both forms require the workspace OWNER role (no grant unlocks either, and ADMIN does not).',
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            401: APP_WRITE_ERRORS[401],
            502: 'PROVIDER_CANCEL_FAILED: a plain delete (not erasure) is refused when the billing provider will not cancel the end-user\'s active subscription (avoids leaving a live charge behind).',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), euid: z.string().min(1) })
        .parse(req.params);
      const query = z
        .object({ erasure: z.enum(['true', 'false']).optional() })
        .parse(req.query);
      const isErasure = query.erasure === 'true';

      // Access check first, so a MEMBER with no grant on this Application gets
      // the 404 non-disclosure answer rather than learning from a 403 that the
      // end-user id it named is real.
      await ensureAppAccess(req, params.id, 'write');

      // BOTH branches are OWNER-only.
      //
      // Erasure was already OWNER/ADMIN here. The plain delete was the 'write'
      // grant and nothing else, so the path that RETAINS the accounting record
      // was gated harder than the path that destroys it, and the more
      // destructive of the two was reachable by the least privileged role that
      // can reach the Application at all: a MEMBER holding `APP_ADMIN` could
      // cascade an end-user and every payment, subscription, licence,
      // credit-ledger and usage row with them, unrecoverably. That asymmetry
      // was not a decision anyone made. It is what you get when a floor is
      // added to the newer verb and the older, plainer one keeps whatever it
      // started with.
      //
      // Neither is routine support work: one answers a legal request, the other
      // cannot be undone. Both answer to the workspace owner. Breaking for
      // deployments that had an ADMIN or a granted MEMBER doing this, and
      // deliberately so.
      if (req.tenantRole !== 'OWNER') {
        throw new RekeyError({
          statusCode: 403,
          code: 'TENANT_ROLE_INSUFFICIENT',
          message: isErasure
            ? 'Only the workspace owner can erase (GDPR) an end-user.'
            : 'Only the workspace owner can delete an end-user.',
          fix: isErasure
            ? 'Ask an OWNER to process the erasure request.'
            : 'Ask an OWNER to delete this end-user. If you are answering a data-subject request, erasure (?erasure=true) is the operation you want, and it retains the financial record.',
        });
      }

      const existing = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!existing || existing.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }

      if (isErasure) {
        // Stop any still-billing provider subscription before tombstoning,
        // otherwise the provider keeps charging the (now erased) user. Done
        // OUTSIDE the erasure transaction (it makes network calls) and
        // best-effort: a provider error must NOT block the GDPR erasure.
        const erasureApp = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
        const cancelResult = await billingService
          .cancelActiveProviderSubscriptionsForEndUser({
            application: erasureApp,
            endUserId: params.euid,
            log: req.log,
          })
          .catch((err) => {
            req.log.warn({ err, endUserId: params.euid }, 'end-user erasure: provider cancel sweep failed');
            return { attempted: 0, failed: 0 };
          });
        const result = await eraseEndUser({
          applicationId: params.id,
          endUserId: params.euid,
          actor: { type: 'operator', id: req.tenantUser!.id },
        });
        // Audit the erasure (no-op repeats are still logged for completeness).
        void recordSecurityEvent({
          type: 'end_user.erased',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: {
            endUserId: params.euid,
            erased: result.erased,
            counts: result.counts,
            providerSubscriptionsCanceled: cancelResult.attempted,
            providerCancelFailures: cancelResult.failed,
          },
        });
        return {
          success: true,
          data: { erased: true, erasedAt: result.erasedAt, alreadyErased: !result.erased },
        };
      }

      // Before the cascade removes the row, stop any still-billing provider
      // subscription, otherwise Stripe/PayPal/Razorpay keeps charging a user
      // that no longer exists.
      //
      // This path FAILS CLOSED, unlike the erasure branch above. If the provider
      // cancel does not succeed we refuse the delete, because the alternative is
      // a live card being charged for a user who no longer exists in any system
      // the operator can see, and once the row is gone there is nothing left to
      // retry from. Refusing is recoverable; deleting is not.
      //
      // Erasure stays best-effort deliberately: it answers a GDPR request with a
      // legal deadline, and blocking that on a third party being down would be
      // the worse failure. The asymmetry is the decision, not an oversight.
      const app = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
      let cancelResult: { attempted: number; failed: number };
      try {
        cancelResult = await billingService.cancelActiveProviderSubscriptionsForEndUser({
          application: app,
          endUserId: params.euid,
          log: req.log,
        });
      } catch (err) {
        // The sweep itself blew up (credential decrypt, registry lookup). It
        // previously degraded to `{attempted: 0, failed: 0}`, which read as
        // "nothing to cancel" and let the delete proceed.
        req.log.error({ err, endUserId: params.euid }, 'end-user delete: provider cancel sweep failed');
        cancelResult = { attempted: -1, failed: -1 };
      }

      if (cancelResult.failed !== 0) {
        void recordSecurityEvent({
          type: 'end_user.delete_blocked',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: {
            endUserId: params.euid,
            reason: 'provider_subscription_cancel_failed',
            attempted: cancelResult.attempted,
            failed: cancelResult.failed,
          },
        });
        throw new RekeyError({
          statusCode: 502,
          code: 'PROVIDER_CANCEL_FAILED',
          message:
            'This end-user still has an active subscription that the payment provider refused to cancel, so the delete was refused to avoid leaving a live charge behind.',
          fix: 'Check the provider dashboard and the Activity log, cancel the subscription there or fix the stored credentials, then retry the delete. To satisfy an erasure request without waiting, use the erase endpoint instead, it tombstones the user and does not block on the provider.',
        });
      }

      const { deliveryIds, rejectedReferrals } = await deleteEndUserRows({
        applicationId: params.id,
        endUserId: params.euid,
        supportActor: operatorSupportActor(operatorActorOf(req)),
        reviewerId: req.tenantUser!.id,
      });

      // Audit the operator mutation (durable: a deletion is a sensitive action).
      void recordSecurityEvent({
        type: 'end_user.deleted',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: {
          endUserId: params.euid,
          providerSubscriptionsCanceled: cancelResult.attempted,
          providerCancelFailures: cancelResult.failed,
        },
      });
      for (const attribution of rejectedReferrals) {
        void recordSecurityEvent({
          type: 'app.referral_attribution_reviewed',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: { attributionId: attribution.id, partnerId: attribution.partnerId, decision: 'REJECTED', reason: 'referee_deleted' },
        });
      }

      // Outbound webhook, `user.deleted` (registered event), written in the
      // delete's transaction above, so it cannot outlive a delete that failed
      // or be lost to a crash after one that committed.
      kickDeliveries(deliveryIds);

      return { success: true, data: { removed: true } };
    },
  );

  // ---------- End-user credits (operator view + manual grant) ----------

  app.get(
    '/:id/end-users/:euid/credits',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Credits'],
        security: [{ tenantSession: [] }],
        summary: "Get an end-user's credit balance + recent ledger",
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                balance: { type: 'integer' },
                ledger: {
                  type: 'array',
                  // Bounded by construction: this route always requests limit:50.
                  items: ref('CreditLedgerEntry'),
                },
              },
              required: ['balance', 'ledger'],
            },
            "The end-user's credit balance and most recent 50 ledger entries.",
          ),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const existing = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!existing || existing.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      const [balance, ledger] = await Promise.all([
        creditsService.getBalance(params.id, { endUserId: params.euid }),
        creditsService.listLedger(params.id, { endUserId: params.euid }, { limit: 50 }),
      ]);
      return { success: true, data: { balance, ledger } };
    },
  );

  app.post(
    '/:id/end-users/:euid/credits/grant',
    {
      // Generic Idempotency-Key HEADER support (scoped to the workspace).
      // Distinct from the body-level `idempotencyKey`, which dedupes at the
      // credit-ledger level and keeps working unchanged.
      config: { supportAction: 'billing.grant-credits', access: { scope: 'billing:write' }, idempotency: true },
      schema: {
        tags: ['Tenant · Credits'],
        security: [{ tenantSession: [] }],
        summary: 'Manually grant / refund / adjust an end-user\'s credits',
        description:
          'Requires **billing-write** access to this Application, OWNER/ADMIN, or a MEMBER ' +
          'with an `APP_ADMIN` or `APP_BILLING` grant on it.\n\n' +
          'Positive `amount` adds credits (GRANT / REFUND). Negative `amount` with reason ADJUST ' +
          'removes them (refused if it would overdraw). Idempotent on `idempotencyKey` when provided.',
        body: {
          type: 'object',
          required: ['amount'],
          properties: {
            amount: { type: 'integer', maximum: 2147483647 },
            reason: { type: 'string', enum: ['GRANT', 'REFUND', 'ADJUST'] },
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 },
            description: { type: 'string', maxLength: 500 },
            metadata: { type: 'object', additionalProperties: true },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                balance: { type: 'integer', description: 'Balance after applying this grant.' },
                entryId: { type: 'string' },
                applied: { type: 'boolean' },
              },
              required: ['balance', 'entryId', 'applied'],
            },
            'The ledger entry created and the resulting balance.',
          ),
          ...errs({
            400: 'CREDITS_AMOUNT_INVALID: `amount` is zero, non-integer, or (for a debit) would overdraw the balance.',
            ...APP_BILLING_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      const access = await ensureAppAccess(req, params.id, 'billing-write');
      const existing = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!existing || existing.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      const body = GrantCreditsRequestSchema.parse(req.body);
      // The support action is "grant credits": a support level adds credits and
      // nothing else. Taking them away, or booking a refund, stays with the
      // billing roles.
      if (
        access.support &&
        (body.amount <= 0 || body.amount > SUPPORT_CREDIT_GRANT_MAX || body.reason !== 'GRANT' || body.metadata !== undefined)
      ) {
        throw new RekeyError({
          statusCode: 403,
          code: 'SUPPORT_ACTION_NOT_ALLOWED',
          message: `A support level can only add credits, up to ${SUPPORT_CREDIT_GRANT_MAX} at a time.`,
          fix: 'Send a positive `amount` with reason GRANT and no `metadata`, or ask a workspace owner or admin to make the adjustment.',
        });
      }
      const operatorId = req.tenantUser!.id;
      const result = await creditsService.grant({
        applicationId: params.id,
        endUserId: params.euid,
        amount: body.amount,
        reason: body.reason,
        ...(body.idempotencyKey !== undefined && { idempotencyKey: body.idempotencyKey }),
        ...(body.description !== undefined && { description: body.description }),
        ...(body.metadata !== undefined && { metadata: body.metadata }),
        // Credits added are a grant in the billing log. An entry that takes
        // credits away is in the ledger and has no event of that name.
        afterEntry: async (tx, entry) => {
          if (entry.delta <= 0) return;
          await logCreditsGranted(tx, entry, { source: 'operator', actor: { type: 'operator', id: operatorId }, log: req.log });
        },
      });
      return reply.status(201).send({ success: true, data: result });
    },
  );

  // ---------- Subscription import ----------
  //
  // Two steps, deliberately. An import is the most dangerous shape a button can
  // have, a bulk write against somebody else's data, matching strangers to
  // local accounts by email, so the first call only ever PREVIEWS, and a second
  // explicit call applies what the operator has read.

  app.post(
    '/:id/subscription-imports',
    {
      config: { access: { scope: 'billing:write' } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Preview importing subscriptions from a billing provider',
        description:
          'Requires the **OWNER or ADMIN** workspace role AND **billing-write** access.\n\n' +
          '**Writes no subscriptions.** Reads the provider, decides what would happen to every row, ' +
          'and records that as a run you can read back. Apply it with ' +
          '`POST …/subscription-imports/:runId/apply` once you have looked.\n\n' +
          'Outcomes per row: `match` (an existing end-user), `create` (a new unlinked one, only ' +
          'under `email_or_create`), `skip_no_plan` (the provider plan maps to no local plan), ' +
          '`skip_active` (already entitled in Rekey, an import never overwrites), `skip_invalid` ' +
          '(no email, unusable status, or an erased user).\n\n' +
          'Only providers exposing a list API can be imported from; the rest answer 400 ' +
          '`PROVIDER_CANNOT_LIST_SUBSCRIPTIONS`.',
        body: {
          type: 'object',
          required: ['provider'],
          properties: {
            provider: { type: 'string', description: 'Provider module name, e.g. `external`.' },
            matchStrategy: {
              type: 'string',
              enum: ['email', 'email_or_create'],
              default: 'email',
              description:
                '`email` imports only for people Rekey already knows. `email_or_create` also ' +
                'creates unlinked end-users, no password, unverified, for buyers it has never seen.',
            },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: { runId: { type: 'string' } },
              required: ['runId'],
            },
            'The run to read back.',
          ),
          ...errs({
            400:
              'PROVIDER_CANNOT_LIST_SUBSCRIPTIONS, this provider has no list API; or ' +
              'EXTERNAL_PULL_NOT_CONFIGURED, no subscriptions endpoint is configured; or ' +
              'EXTERNAL_PULL_URL_REFUSED, the endpoint is not a permitted target.',
            ...APP_BILLING_WRITE_ERRORS,
            502: 'EXTERNAL_PULL_UNREACHABLE / EXTERNAL_PULL_FAILED / EXTERNAL_PULL_MALFORMED, the provider endpoint did not answer usefully.',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = z.object({ id: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'billing-write');
      const body = ImportRunBody.parse(req.body ?? {});
      const application = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
      const result = await subscriptionImportService.dryRun({
        application,
        provider: body.provider as never,
        matchStrategy: body.matchStrategy,
        startedBy: req.tenantUser!.id,
      });
      return reply.status(201).send({ success: true, data: result });
    },
  );

  app.get(
    '/:id/subscription-imports/:runId',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Read an import run and its rows',
        description:
          'Requires **read** access to this Application. The rows are kept after an apply, so ' +
          '"why does this customer have this subscription" is answerable from the run that made it.',
        querystring: {
          type: 'object',
          properties: {
            outcome: {
              type: 'string',
              enum: ['match', 'create', 'skip_no_plan', 'skip_active', 'skip_invalid', 'error'],
            },
            ...paginationJsonSchema,
          },
        },
        response: {
          200: ok(IMPORT_RUN_WITH_ITEMS, 'The run, its tallies, and a page of its rows.'),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'IMPORT_RUN_NOT_FOUND: no such run on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), runId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const query = z
        .object({
          outcome: z
            .enum(['match', 'create', 'skip_no_plan', 'skip_active', 'skip_invalid', 'error'])
            .optional(),
        })
        .parse(req.query);
      const run = await prisma.subscriptionImportRun.findFirst({
        where: { id: params.runId, applicationId: params.id },
      });
      if (!run) {
        throw new RekeyError({
          statusCode: 404,
          code: 'IMPORT_RUN_NOT_FOUND',
          message: `Import run "${params.runId}" not found for this Application.`,
          fix: 'List recent runs to find one.',
        });
      }
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const where = {
        runId: run.id,
        ...(query.outcome !== undefined && { outcome: query.outcome }),
      };
      const [items, total] = await Promise.all([
        prisma.subscriptionImportItem.findMany({ where, take, skip, orderBy: { id: 'asc' } }),
        prisma.subscriptionImportItem.count({ where }),
      ]);
      return {
        success: true,
        data: { run: { ...run, stale: isApplyStale(run) }, items: paged(items, total, take, skip) },
      };
    },
  );

  app.post(
    '/:id/subscription-imports/:runId/apply',
    {
      config: { access: { scope: 'billing:write' } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'Apply a previewed import',
        description:
          'Requires the **OWNER or ADMIN** workspace role AND **billing-write** access.\n\n' +
          'Acts only on the `match` and `create` rows the preview decided, nothing is re-decided ' +
          'here, so nothing is applied that the operator did not see. Each goes through the same ' +
          'grant path a hand-recorded sale takes: entitlements are materialised and ' +
          '`subscription.activated` is announced.\n\n' +
          'A row that fails is recorded as `error` and the run continues: an import that stops ' +
          'halfway leaves nobody able to say what landed.\n\n' +
          'Refused for a run that is not `ready`, including one already applied, so a ' +
          'double-click cannot import twice.\n\n' +
          'The one exception is an interrupted apply: a run still `applying` whose heartbeat is ' +
          'more than five minutes old (`stale: true` on the run). Applying it again takes it over ' +
          'and resumes from the rows not yet applied; rows already imported are not granted twice. ' +
          'A run that is still applying live answers 409.',
        body: {
          type: 'object',
          required: ['confirm'],
          properties: {
            confirm: {
              type: 'string',
              description:
                "The Application's slug, typed back. This is a bulk write against real customers.",
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                imported: { type: 'integer' },
                failed: { type: 'integer' },
              },
              required: ['imported', 'failed'],
            },
            'What the apply did.',
          ),
          ...errs({
            400: 'IMPORT_CONFIRM_MISMATCH: `confirm` does not match the Application slug.',
            ...APP_BILLING_WRITE_ERRORS,
            404: 'IMPORT_RUN_NOT_FOUND: no such run on this Application.',
            409: 'IMPORT_RUN_NOT_READY: the run is not in a state that can be applied.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), runId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'billing-write');
      const body = z.object({ confirm: z.string().min(1) }).parse(req.body ?? {});
      const application = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
      if (body.confirm !== application.slug) {
        throw new RekeyError({
          statusCode: 400,
          code: 'IMPORT_CONFIRM_MISMATCH',
          message: 'The confirmation did not match this Application\'s slug.',
          fix: `Type "${application.slug}" to confirm. This writes subscriptions for real customers.`,
        });
      }
      const result = await subscriptionImportService.apply({
        application,
        runId: params.runId,
        actorId: req.tenantUser!.id,
      });
      return { success: true, data: result };
    },
  );

  app.get(
    '/:id/subscription-imports',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: 'List recent import runs',
        description: 'Requires **read** access to this Application. Newest first.',
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(IMPORT_RUN, 'A page of import runs.'),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const where = { applicationId: params.id };
      const [items, total] = await Promise.all([
        prisma.subscriptionImportRun.findMany({
          where,
          take,
          skip,
          orderBy: { createdAt: 'desc' },
        }),
        prisma.subscriptionImportRun.count({ where }),
      ]);
      const now = new Date();
      return {
        success: true,
        data: paged(
          items.map((r) => ({ ...r, stale: isApplyStale(r, now) })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  // ---------- Operator support actions on one end-user ----------
  //
  // The five things a support agent needs on a ticket and could not do from the
  // panel: clear a lockout, re-send a verification mail, start a password
  // reset, see the sessions somebody has open, and end them.
  //
  // All are `write` on the Application. None is OWNER/ADMIN-gated: these are
  // routine support, they are reversible or additive, and holding them at the
  // workspace-admin floor is what made a support agent file a ticket with a
  // developer in the first place. The two destructive things on this end-user
  // (delete, erase) stay OWNER-only, and impersonation stays OWNER/ADMIN.
  //
  // The two that send mail carry an audited `reason` and a rate limit. An
  // unexpected reset mail is indistinguishable, at the recipient's inbox, from
  // an attacker who reached the panel, so the trail has to say who asked for
  // it and why, and a compromised operator session must not become a mail
  // cannon.

  /** Shared 404 for "that end-user is not in this Application". */
  async function assertEndUser(
    applicationId: string,
    euid: string,
  ): Promise<{ id: string; email: string; erasedAt: Date | null; bannedAt: Date | null }> {
    const endUser = await prisma.endUser.findUnique({
      where: { id: euid },
      select: { id: true, email: true, applicationId: true, erasedAt: true, bannedAt: true },
    });
    if (!endUser || endUser.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'END_USER_NOT_FOUND',
        message: `End-user "${euid}" not found in this Application.`,
        fix: 'List end-users to confirm the id.',
      });
    }
    return { id: endUser.id, email: endUser.email, erasedAt: endUser.erasedAt, bannedAt: endUser.bannedAt };
  }

  /**
   * A tombstone has no inbox, no password and no way back in. Every support
   * action that would mail them or restore access is refused on it rather than
   * silently doing nothing, `erasedAt` anonymises the address, so a "reset"
   * would post a live token at a scrubbed string.
   */
  function assertNotErased(endUser: { erasedAt: Date | null }): void {
    if (endUser.erasedAt !== null) {
      throw new RekeyError({
        statusCode: 410,
        code: 'END_USER_ERASED',
        message: 'That end-user was erased; support actions no longer apply to the tombstone.',
        fix: 'An erasure cannot be undone. If this person is a customer again, they create a new account.',
      });
    }
  }

  /**
   * A banned user cannot use a reset or verification link: the ban refuses
   * the session it would lead to. Mailing one anyway tells them nothing works
   * without saying why, so the operator is told to lift the ban first.
   */
  function assertNotBanned(endUser: { bannedAt: Date | null }): void {
    if (endUser.bannedAt !== null) {
      throw new RekeyError({
        statusCode: 403,
        code: 'END_USER_BANNED',
        message: 'That end-user is banned; sign-in mail and impersonation do not apply to them.',
        fix: 'Lift the ban first (POST /api/v1/tenant/applications/:id/end-users/:euid/unban).',
      });
    }
  }

  app.post(
    '/:id/end-users/:euid/unlock',
    {
      config: { supportAction: 'sign-in.unlock', access: { scope: 'end-users:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Clear an end-user's sign-in lockout",
        description:
          'Requires **write** access to this Application.\n\n' +
          'Clears the brute-force lock and the failure counter for this end-user in THIS ' +
          'Application. The lock lives in Redis under `bf:lock:eu:login:<appId>:<email>`, not on ' +
          'the end-user row, and it is per-Application by design: the same human in two ' +
          'Applications is two end-users and only the one you name is unlocked.\n\n' +
          'Idempotent, unlocking an account that is not locked is a no-op and still answers 200.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                unlocked: {
                  type: 'boolean',
                  description: 'True when a lock or a failure counter was actually cleared.',
                },
              },
              required: ['unlocked'],
            },
            'Whether anything was cleared.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            410: 'END_USER_ERASED: that end-user is a tombstone.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const endUser = await assertEndUser(params.id, params.euid);
      assertNotErased(endUser);

      const scope = euLoginLockScope(params.id, endUser.email);
      const before = await getScopeLockState(scope);
      await clearFailures(scope);

      // `getScopeLockState` returns null ONLY when the store itself failed; a
      // healthy, unlocked scope returns `{ lockedForSec: null, failuresInWindow: 0 }`.
      // Treating null as "was locked" would report success on a Redis outage
      // and claim an unlock on every account that was never locked, exactly
      // backwards on both counts. `unlocked` means "there was something to
      // clear", counting a partial failure streak, because clearing that is
      // also a real effect the operator asked for.
      const unlocked =
        before !== null && (before.lockedForSec !== null || before.failuresInWindow > 0);
      void recordSecurityEvent({
        type: 'end_user.unlocked_by_operator',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        // Not `wasLocked`: `unlocked` is also true for a partial failure
        // streak with no lock in force, and an audit row asserting a lockout
        // that never happened is worse than one that says nothing.
        metadata: { endUserId: params.euid, hadLockoutState: unlocked },
      });
      return { success: true, data: { unlocked } };
    },
  );

  app.post(
    '/:id/end-users/:euid/mfa/remove',
    {
      // No support action: taking a second factor off an account on someone's
      // say-so is the classic way a help desk is talked into a takeover, so it
      // stays with owners and admins.
      config: { access: { floor: true }, rateLimit: authRateLimit(10) },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Remove an end-user's two-factor authenticator",
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\n' +
          'For a customer who lost their authenticator and their backup codes: nothing they hold ' +
          'can get them past the two-factor challenge, and nothing they can do themselves removes ' +
          'it. Deletes the authenticator and its backup codes, so their next sign-in asks for the ' +
          'password or link only; where the Application requires two-factor, that sign-in sets up a ' +
          'new one. Fires `mfa.disabled` and records the `reason` in the security log. Passkeys and ' +
          'sessions are left alone. Confirm who is asking before you do this.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        body: {
          type: 'object',
          required: ['reason'],
          properties: {
            reason: { type: 'string', minLength: 1, maxLength: 280, description: 'Why, for the audit trail.' },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                removed: { type: 'boolean', description: 'False when the account had no authenticator.' },
              },
              required: ['removed'],
            },
            'Whether an authenticator was removed.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `reason` is missing or too long.',
            401: APP_READ_ERRORS[401],
            403: APP_READ_ERRORS[403] + ' Or TENANT_ROLE_INSUFFICIENT: this route requires the OWNER or ADMIN workspace role (no grant unlocks it).',
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            410: 'END_USER_ERASED: that end-user is a tombstone.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      const body = z.object({ reason: z.string().trim().min(1).max(280) }).parse(req.body);
      await ensureAppAccess(req, params.id, 'write');
      const endUser = await assertEndUser(params.id, params.euid);
      assertNotErased(endUser);
      const application = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
      const removed = (await prisma.mfaCredential.count({ where: { endUserId: endUser.id } })) > 0;
      if (removed) {
        await mfaService.disable({ endUserId: endUser.id, application });
        void recordSecurityEvent({
          type: 'end_user.mfa_removed_by_operator',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: { endUserId: endUser.id, reason: body.reason },
        });
      }
      return { success: true, data: { removed } };
    },
  );

  app.post(
    '/:id/end-users/:euid/send-verification',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { supportAction: 'sign-in.send-verification', access: { scope: 'end-users:write' }, rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Re-send an end-user's verification email",
        description:
          'Requires **write** access to this Application.\n\n' +
          'Mints a fresh verification token and posts the `email_verification` mail through this ' +
          "Application's configured transport, the same path sign-up uses, so the link, the " +
          'lifetime and the delivery bookkeeping are identical.\n\n' +
          'The raw token is never returned: this is an operator surface, and the point of the call ' +
          'is that the mail reaches the person. `emailSent: false` means no transport is ' +
          'configured or the send failed; check Email → Delivery.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        body: {
          type: 'object',
          properties: {
            reason: {
              type: 'string',
              maxLength: 280,
              description: 'Why, for the audit trail. Recommended, this puts mail in a real inbox.',
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { emailSent: { type: 'boolean' } },
              required: ['emailSent'],
            },
            'Whether the mail reached the transport.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            409: 'EMAIL_ALREADY_VERIFIED: nothing to verify.',
            403: APP_WRITE_ERRORS[403] + ' Or END_USER_BANNED: lift the ban first.',
            410: 'END_USER_ERASED: that end-user is a tombstone.',
            429: 'RATE_LIMITED: too many sends. Honour the `Retry-After` header.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'send an end user a verification email');
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      const body = SupportReasonBody.parse(req.body ?? {});
      await ensureAppAccess(req, params.id, 'write');
      const endUser = await assertEndUser(params.id, params.euid);
      assertNotErased(endUser);
      assertNotBanned(endUser);

      const full = await prisma.endUser.findUniqueOrThrow({ where: { id: params.euid } });
      if (full.emailVerified) {
        throw new RekeyError({
          statusCode: 409,
          code: 'EMAIL_ALREADY_VERIFIED',
          message: 'That address is already verified.',
          fix: 'Nothing to do.',
        });
      }
      const application = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
      const { cappedForSeconds, ...result } = await deliverVerificationEmail({
        application,
        endUser: { id: full.id, email: full.email },
        requireResolvableUrl: true,
        allowance: 'reserve',
      });
      if (cappedForSeconds !== undefined) throw authEmailCappedError(cappedForSeconds);

      void recordSecurityEvent({
        type: 'end_user.verification_resent',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: {
          endUserId: params.euid,
          emailSent: result.emailSent,
          ...(body.reason !== undefined && { reason: body.reason }),
        },
      });
      return { success: true, data: { emailSent: result.emailSent } };
    },
  );

  app.post(
    '/:id/end-users/:euid/send-password-reset',
    {
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      config: { supportAction: 'sign-in.send-password-reset', access: { scope: 'end-users:write' }, rateLimit: authRateLimit(10) },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Send an end-user a password-reset email on their behalf",
        description:
          'Requires **write** access to this Application.\n\n' +
          'Takes the same path the end-user\'s own "forgot password" request takes, so the token ' +
          'lifetime and the link are identical. While the email can be sent, the link is never ' +
          'returned to the operator: the reset must reach the person, not the person who pressed the ' +
          'button. When no email can be sent (no working delivery), an OWNER or ADMIN gets the link ' +
          'in `resetLink` to hand over themselves, and the security event records that they did.\n\n' +
          '**The recipient cannot tell this apart from an attacker who reached your panel.** That ' +
          'is why `reason` is audited and why this is rate-limited; the mail itself does not yet ' +
          'say it was support-initiated, which is tracked as an email-template change.\n\n' +
          'Refused for an account with no password identity, an OAuth-only user has no password ' +
          'to reset.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        body: {
          type: 'object',
          required: ['reason'],
          properties: {
            reason: {
              type: 'string',
              minLength: 1,
              maxLength: 280,
              description: 'Why. Required here, unlike the verification re-send, because an unasked-for reset mail is the one most easily mistaken for an attack.',
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                emailSent: { type: 'boolean' },
                resetLink: {
                  type: 'string',
                  nullable: true,
                  description:
                    'Set only when the email could not be sent and the caller is an OWNER or ADMIN: the reset ' +
                    'link itself, to pass to the customer another way. Null whenever the email went out.',
                },
              },
              required: ['emailSent', 'resetLink'],
            },
            'Whether the mail reached the transport, and the link when it did not.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            409: 'END_USER_HAS_NO_PASSWORD: the account signs in with OAuth or a passkey; there is no password to reset.',
            403: APP_WRITE_ERRORS[403] + ' Or END_USER_BANNED: lift the ban first.',
            410: 'END_USER_ERASED: that end-user is a tombstone.',
            429: 'RATE_LIMITED: too many sends. Honour the `Retry-After` header.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'send an end user a password reset email');
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      const body = SupportReasonRequiredBody.parse(req.body ?? {});
      await ensureAppAccess(req, params.id, 'write');
      const endUser = await assertEndUser(params.id, params.euid);
      assertNotErased(endUser);
      assertNotBanned(endUser);

      const full = await prisma.endUser.findUniqueOrThrow({ where: { id: params.euid } });
      if (full.passwordHash === null) {
        throw new RekeyError({
          statusCode: 409,
          code: 'END_USER_HAS_NO_PASSWORD',
          message: 'That end-user has no password set, so there is nothing to reset.',
          fix: 'They sign in with OAuth, a passkey or a magic link. Sending a reset would strand them on a form they cannot complete.',
        });
      }
      const application = await prisma.application.findUniqueOrThrow({ where: { id: params.id } });
      // `authKind: 'secret'`, this is an operator surface, not a browser one,
      // so the constant publishable response (which hides whether anything
      // happened) would only hide the outcome from the person who needs it.
      const result = await authService.requestPasswordReset({
        application,
        email: full.email,
        authKind: 'secret',
      });

      // With no way to send email the customer would be stranded, and the
      // operator can already act as them through impersonation, so the link
      // tells an owner or admin nothing they could not reach.
      const mayHoldLink = req.tenantRole === 'OWNER' || req.tenantRole === 'ADMIN';
      const resetLink =
        !result.emailSent && result.resetToken && mayHoldLink
          ? buildTokenUrl(defaultAuthLinkPage(application, 'reset'), '', result.resetToken) || null
          : null;

      void recordSecurityEvent({
        type: 'end_user.password_reset_sent',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { endUserId: params.euid, emailSent: result.emailSent, reason: body.reason, linkGivenToOperator: resetLink !== null },
      });
      return { success: true, data: { emailSent: result.emailSent, resetLink } };
    },
  );

  app.get(
    '/:id/end-users/:euid/sessions',
    {
      config: { access: { scope: 'end-users:read' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "List an end-user's active sessions",
        description:
          'Requires **read** access to this Application.\n\n' +
          'Live refresh tokens, newest first, with the User-Agent and IP captured at issue time ' +
          'and the device the session is bound to when the client sent a fingerprint. A session is ' +
          'not a device: releasing a device revokes its sessions, but a session can exist with no ' +
          'device on an Application that does not use device binding.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(END_USER_SESSION, "A page of the end-user's live sessions, newest first."),
          ...errs({
            400: 'VALIDATION_ERROR: a query parameter is out of range.',
            ...APP_READ_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      await assertEndUser(params.id, params.euid);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await listActiveSessions(params.euid, { take, skip });
      const ip = await operatorIpProjection(req);
      return { success: true, data: paged(items.map((r) => ({ ...r, ip: ip(r.ip) })), total, take, skip) };
    },
  );

  app.delete(
    '/:id/end-users/:euid/sessions/:sessionId',
    {
      config: { supportAction: 'sessions.revoke', access: { scope: 'end-users:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: "Revoke one of an end-user's sessions",
        description:
          'Requires **write** access to this Application. Idempotent: a session already revoked, ' +
          'expired or belonging to somebody else answers `revoked: false` rather than 404, so a ' +
          'retry is safe and the response is not an existence oracle.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' }, sessionId: { type: 'string' } },
          required: ['id', 'euid', 'sessionId'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { revoked: { type: 'boolean' } },
              required: ['revoked'],
            },
            'Whether this call revoked the session.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), euid: z.string().min(1), sessionId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      await assertEndUser(params.id, params.euid);
      const revoked = await revokeSessionForEndUser(params.euid, params.sessionId);
      if (revoked) {
        void recordSecurityEvent({
          type: 'end_user.sessions_revoked_by_operator',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: { endUserId: params.euid, sessionId: params.sessionId, count: 1 },
        });
      }
      return { success: true, data: { revoked } };
    },
  );

  app.post(
    '/:id/end-users/:euid/sessions/revoke-all',
    {
      config: { supportAction: 'sessions.revoke', access: { scope: 'end-users:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Sign an end-user out everywhere',
        description:
          'Requires **write** access to this Application. Revokes every live refresh token the ' +
          'end-user holds. Access tokens already minted stay valid until they expire, this ends ' +
          'the ability to obtain new ones. To cut access immediately, rotate the Application ' +
          "token generation instead.\n\nDoes not touch devices: a released device frees a slot, " +
          'this only ends sessions.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { revoked: { type: 'integer', description: 'Sessions ended by this call.' } },
              required: ['revoked'],
            },
            'How many sessions were revoked.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      await assertEndUser(params.id, params.euid);
      const revoked = await revokeAllForEndUser(params.euid);
      if (revoked > 0) {
        void recordSecurityEvent({
          type: 'end_user.sessions_revoked_by_operator',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: { endUserId: params.euid, count: revoked, all: true },
        });
      }
      return { success: true, data: { revoked } };
    },
  );

  // ---------- Operator subscription grant + cancel ----------
  //
  // Granting a subscription with no payment provider behind it: a sale settled
  // by invoice or bank transfer, a comped account, an enterprise deal signed on
  // paper, a migration off a previous billing system. None of those has a
  // provider event to wait for, and until these routes the only ways to record
  // one were the super-admin key or SQL against production.
  //
  // ## Why this is OWNER/ADMIN and why that is not simply a loosening
  //
  // `billing-admin.routes.ts` held granting at the super-admin key and argued
  // it at length: it is the only billing write that CREATES entitlement on an
  // assertion rather than following money that demonstrably moved, and on a
  // deployment where the operator is also the buyer it is a lever aimed at the
  // deployment's own ceiling. It named `requireTenantRole(['OWNER'])` as the
  // eventual opening.
  //
  // This opens it one notch wider, to ADMIN, on the strength of a control that
  // argument does not account for: `ensureCanManage` in
  // tenant-workspaces.service.ts permits an ADMIN to manage MEMBER only. An
  // ADMIN cannot invite an ADMIN, cannot promote a MEMBER to one, and cannot
  // touch an OWNER. So the escalation the header worries about, an operator
  // quietly widening the set of people who may mint entitlement, is already
  // closed at the membership layer, on both the invite and the role-change
  // path. The ADMIN population of a workspace is fixed by its OWNERs.
  //
  // What that does NOT close is the literal case the header describes: an
  // operator of the workspace that owns the DEPLOYMENT's own Application
  // granting themselves a subscription that raises their own limits. Tenant
  // scoping contains it incidentally, and the header says so, and says the
  // incidental-ness is the reason it stayed shut. So it is closed on purpose
  // instead: `TENANT_SUBSCRIPTION_GRANTS=disabled` makes both routes 404 and
  // keeps granting on the super-admin key, for exactly that deployment shape.
  //
  // The service is reused unchanged. That is the point of the header's "it goes
  // through the same door a real activation does": entitlements are
  // materialised, `subscription.activated` is enqueued in the same transaction
  // as the status flip, deliveries are kicked after the commit. Re-implementing
  // any of it here would produce a subscription that looks active and behaves
  // like nothing.

  /**
   * 404 rather than 403 when the deployment has switched these off, matching
   * the non-disclosure posture of the rest of the tenant surface. The code is
   * still self-describing: "this deployment does not offer this" is not a
   * secret, and an operator hunting a missing button deserves to find out why.
   */
  function assertTenantGrantsEnabled(): void {
    if (env.TENANT_SUBSCRIPTION_GRANTS === 'disabled') {
      throw new RekeyError({
        statusCode: 404,
        code: 'TENANT_SUBSCRIPTION_GRANTS_DISABLED',
        message: 'Operator subscription grants are switched off on this deployment.',
        fix: 'Grant through POST /api/v1/admin/applications/:id/subscriptions with the super-admin key, or set TENANT_SUBSCRIPTION_GRANTS=enabled on the API.',
      });
    }
  }

  app.post(
    '/:id/end-users/:euid/subscriptions',
    {
      config: { access: { scope: 'billing:write' }, idempotency: true, operatorToken: true },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Grant an end-user a subscription (no payment provider)',
        description:
          'Requires the **OWNER or ADMIN** workspace role AND **billing-write** access to this ' +
          'Application. No application grant unlocks it on its own.\n\n' +
          'Activates a subscription against a named plan without a checkout, for a sale settled ' +
          'somewhere this deployment cannot observe, and for comped accounts. It takes the same ' +
          "path a provider activation takes: the plan's entitlements are materialised onto the " +
          'beneficiary and `subscription.activated` is emitted through the same outbox, so ' +
          'anything already listening for a sale hears this one too.\n\n' +
          '**Idempotent.** A subscriber already ACTIVE or PAST_DUE on the plan, for the same ' +
          'organization (or none), comes back unchanged with `activated: false`, and `200` ' +
          'rather than `201`, nothing written, ' +
          'nothing re-provisioned, nothing re-announced, and no second audit entry. It does not ' +
          'extend a live period; to move a grant to a new term, cancel it and grant again.\n\n' +
          'The subscription carries no provider, which is what lets it be cancelled locally.\n\n' +
          'Absent (404) when the deployment sets `TENANT_SUBSCRIPTION_GRANTS=disabled`.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        body: {
          type: 'object',
          required: ['planSlug'],
          properties: {
            planSlug: {
              type: 'string',
              minLength: 1,
              maxLength: 40,
              description:
                'Plan in this Application. Inactive plans are allowed, grandfathering someone onto a withdrawn plan is a deliberate operator act.',
            },
            organizationId: {
              type: 'string',
              maxLength: 64,
              description:
                'Beneficiary organization. Required when the Application bills per organization.',
            },
            currentPeriodEnd: {
              type: 'string',
              format: 'date-time',
              description:
                'When the granted period ends. Must be in the future. **Omit it and the grant is open-ended**, nothing renews a grant and nothing expires it, so a comped account stays comped until somebody cancels. Consequence worth knowing before you rely on it: cancelling an open-ended grant takes effect immediately rather than at period end, because `cancelEffect` has no period to schedule against.',
            },
            note: {
              type: 'string',
              maxLength: 500,
              description:
                'Why this was granted. Kept on the row under `metadata.grant` and in the audit trail, a comped subscription with no stated reason is unauditable six months later.',
            },
            currency: {
              type: 'string',
              minLength: 3,
              maxLength: 3,
              description:
                "The currency the subscriber is billed in, ISO 4217. The subscription takes the plan's price in it, so MRR and `subscription.*` events report that price. The plan must have a price in it. Omit it and the subscription follows the plan's default price. A lapsed subscription takes the price named. A live one keeps its currency: naming another is refused with 409.",
            },
          },
        },
        response: {
          200: ok(GRANT_RESULT, 'The subscriber was already entitled, nothing changed.'),
          201: ok(GRANT_RESULT, 'The subscription is now active.'),
          ...errs({
            400:
              'BILLING_ORGANIZATION_REQUIRED: the Application bills per organization and none was ' +
              'named; or SUBSCRIPTION_PERIOD_END_IN_PAST: `currentPeriodEnd` is not in the future; or ' +
              'BILLING_PLAN_CURRENCY_UNAVAILABLE: the plan has no price in `currency`.',
            ...APP_BILLING_WRITE_ERRORS,
            403:
              APP_BILLING_WRITE_ERRORS[403] +
              ' TENANT_ROLE_INSUFFICIENT also covers a MEMBER holding `APP_BILLING` or `APP_ADMIN`: ' +
              'this route requires OWNER or ADMIN and no grant unlocks it.',
            404:
              'END_USER_NOT_FOUND: no end-user with that id in this Application; or ' +
              'PLAN_NOT_FOUND: no plan with that slug; or ORGANIZATION_NOT_FOUND: `organizationId` ' +
              'names no organization in this Application; or TENANT_SUBSCRIPTION_GRANTS_DISABLED: ' +
              'this deployment does not offer operator grants.',
            409:
              'BILLING_SUBSCRIPTION_SUBJECT_CONFLICT: the end-user already holds this plan live ' +
              'for a different billing subject (another organization, or their personal ' +
              'account). A subscription to one plan is stored once per subscriber. Or ' +
              "BILLING_SUBSCRIPTION_CURRENCY_KEPT: the end-user's live subscription is in another " +
              'currency than `currency`, and a grant does not change it. Or ' +
              'BILLING_SUBSCRIPTION_PRICE_UNSETTLED: `currency` was named for a live subscription ' +
              'that a checkout opened and that has no price recorded.' +
              ' Or BILLING_SUBSCRIPTION_PAUSED: the end-user\'s subscription to this plan is paused at its provider; cancel it (`details.subscriptionId`) first.',
            410:
              'END_USER_ERASED: that end-user is a GDPR tombstone. Nothing can be granted to it, ' +
              'and an erasure cannot be undone.',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      assertTenantGrantsEnabled();
      await ensureAppAccess(req, params.id, 'billing-write');
      const body = GrantSubscriptionBody.parse(req.body ?? {});

      const existing = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!existing || existing.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }

      const application = await prisma.application.findUniqueOrThrow({
        where: { id: params.id },
      });
      const result = await subscriptionGrantsService.grantSubscription({
        application,
        planSlug: body.planSlug,
        endUserId: params.euid,
        ...(body.organizationId !== undefined && { organizationId: body.organizationId }),
        ...(body.currentPeriodEnd !== undefined && {
          currentPeriodEnd: new Date(body.currentPeriodEnd),
        }),
        ...(body.note !== undefined && { note: body.note }),
        ...(body.currency !== undefined && { currency: body.currency }),
        origin: { via: 'grant', actor: { type: 'operator', id: req.tenantUser!.id } },
      });

      // Only when this call did something. An idempotent no-op that wrote an
      // audit row would put a fresh "granted" entry in the trail every time
      // somebody double-clicked, for a sale that happened once.
      if (result.activated) {
        void recordSecurityEvent({
          type: 'app.subscription_granted',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: {
            endUserId: params.euid,
            planSlug: body.planSlug,
            subscriptionId: result.subscription.id,
            ...(body.note !== undefined && { note: body.note }),
            via: 'operator',
          },
        });
      }
      return reply.status(result.activated ? 201 : 200).send({ success: true, data: result });
    },
  );

  app.post(
    '/:id/end-users/:euid/subscriptions/:subId/cancel',
    {
      config: { access: { scope: 'billing:write' } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Billing'],
        security: [{ tenantSession: [] }],
        summary: "Cancel one of an end-user's subscriptions",
        description:
          'Requires the **OWNER or ADMIN** workspace role AND **billing-write** access to this ' +
          'Application.\n\n' +
          'Asks for cancellation at period end by default, which is what the end-user\'s own ' +
          'self-service path does to the same row. Whether that is what HAPPENS is `cancelEffect` ' +
          "in `@rekey.dev/shared-types`: only an ACTIVE or TRIALING subscription that has a " +
          '`currentPeriodEnd` can be scheduled, and everything else, including an open-ended ' +
          'grant, which is what a grant is unless a term was named, stops immediately. Import ' +
          'that predicate to say which before you ask; the panel does.\n\n' +
          '`atPeriodEnd: false` ends it immediately regardless. A provider-backed subscription is ' +
          'cancelled at the provider; a granted one ends locally.\n\n' +
          'Idempotent: a subscription already CANCELED or EXPIRED comes back unchanged.\n\n' +
          'This surface previously existed only as an operator MCP tool, so an agent could cancel ' +
          'a subscription and the panel could not.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' }, subId: { type: 'string' } },
          required: ['id', 'euid', 'subId'],
        },
        body: {
          type: 'object',
          properties: {
            atPeriodEnd: {
              type: 'boolean',
              default: true,
              description: 'False ends it immediately instead of at the end of the paid period.',
            },
          },
        },
        response: {
          200: ok(ref('Subscription'), 'The subscription in its post-cancel state.'),
          ...errs({
            ...APP_BILLING_WRITE_ERRORS,
            403:
              APP_BILLING_WRITE_ERRORS[403] +
              ' TENANT_ROLE_INSUFFICIENT also covers a MEMBER holding `APP_BILLING` or `APP_ADMIN`: ' +
              'this route requires OWNER or ADMIN and no grant unlocks it.',
            404:
              'SUBSCRIPTION_NOT_FOUND: no subscription with that id belonging to that end-user in ' +
              'this Application.',
            409: 'SUBSCRIPTION_MANAGED_EXTERNALLY: an inbound-only provider owns this subscription; cancel it there.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), euid: z.string().min(1), subId: z.string().min(1) })
        .parse(req.params);
      // Deliberately NOT gated by `TENANT_SUBSCRIPTION_GRANTS`. That switch is
      // about the one write that CREATES entitlement on an assertion; cancel
      // removes entitlement and fails safe. Gating it here would also have been
      // incoherent, because the operator MCP `cancel_subscription` tool ignores
      // the flag, so a `disabled` deployment would be back to an agent being
      // able to cancel a subscription while the panel could not, which is the
      // asymmetry these routes exist to remove.
      await ensureAppAccess(req, params.id, 'billing-write');
      const body = CancelSubscriptionBody.parse(req.body ?? {});

      // Scope the lookup by application AND end-user in the query itself. Read
      // by id and check afterwards and this becomes an existence oracle, which
      // is the exact bug the operator MCP tool's cancel had to fix.
      const owned = await prisma.subscription.findFirst({
        where: { id: params.subId, applicationId: params.id, endUserId: params.euid },
        select: { id: true },
      });
      if (!owned) {
        throw new RekeyError({
          statusCode: 404,
          code: 'SUBSCRIPTION_NOT_FOUND',
          message: `Subscription "${params.subId}" not found for that end-user in this Application.`,
          fix: "List the end-user's billing to find a subscription id.",
        });
      }

      const application = await prisma.application.findUniqueOrThrow({
        where: { id: params.id },
      });
      const atPeriodEnd = body.atPeriodEnd !== false;
      const updated = await billingService.cancelSubscriptionById(application, params.subId, {
        atPeriodEnd,
        operatorId: req.tenantUser!.id,
      });

      void recordSecurityEvent({
        type: 'app.subscription_canceled',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: {
          endUserId: params.euid,
          subscriptionId: params.subId,
          atPeriodEnd,
          status: updated.status,
        },
      });
      return { success: true, data: updated };
    },
  );

  // ---------- GDPR / DSAR data export ----------
  //
  // GET /:id/end-users/:euid/export
  //
  // Single JSON document of everything Rekey stores about one end-user, so
  // operators can answer data-subject access requests (GDPR Art. 15 / CCPA).
  // OWNER/ADMIN only (same gate as the audit CSV export, this is PII-dense).
  //
  // SECURITY: every select below is an explicit field list. It must NEVER
  // include credential material: no passwordHash, no token hashes, no
  // license keyHash, no MFA secret/backup-code ciphertexts, no WebAuthn
  // public keys. Sessions/MFA/licenses are exported as METADATA only.
  app.get(
    '/:id/end-users/:euid/export',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Export everything stored about one end-user as JSON (GDPR/DSAR)',
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\nRequires **read** access to ' +
          'this Application, OWNER/ADMIN, or a MEMBER holding any grant on it (grant-less ' +
          'legacy members keep workspace-wide read).\n\n' +
          'Returns a downloadable JSON document: profile, OAuth identities, session metadata ' +
          '(no token material), MFA enrollment metadata (no secrets), passkey metadata, ' +
          'organization memberships, subscriptions, payments, licenses (key prefix only), ' +
          'credit balance + ledger, usage records (capped, see `notes`), security events, ' +
          "impersonation audits, and support cases (without the operator's reason). OWNER/ADMIN only.",
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'euid'],
        },
        response: {
          // NOT the {success, data} envelope: this handler sends the document itself
          // under a Content-Disposition attachment header (a downloadable file),
          // bypassing the envelope every other route uses.
          //
          // It used to be declared `raw(..., 'application/json')`, which emits
          // `{"type": "string"}`, describing a JSON string where the endpoint
          // returns a JSON object, so a generated client typed this
          // `Promise<string>`. The real shape is the `EndUserExport` component,
          // written against `EndUserExportDocument` in @rekey.dev/shared-types.
          200: {
            description:
              'Downloadable JSON document of everything Rekey stores about this end-user ' +
              '(GDPR/DSAR). Sent as `attachment; filename="end-user-<id>-export.json"`, and ' +
              'NOT wrapped in the {success, data} envelope, the body is the document itself.',
            content: { 'application/json': { schema: ref('EndUserExport') } },
          },
          ...errs({
            ...APP_READ_ERRORS,
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            403: APP_READ_ERRORS[403] + ' Or TENANT_ROLE_INSUFFICIENT: this route requires the OWNER or ADMIN workspace role (no grant unlocks it).',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = z.object({ id: z.string().min(1), euid: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const endUser = await prisma.endUser.findUnique({
        where: { id: params.euid },
        // Explicit allowlist, NO passwordHash.
        select: {
          id: true,
          applicationId: true,
          email: true,
          emailVerified: true,
          role: true,
          metadata: true,
          lastSignedInAt: true,
          lastSignInVia: true,
          signInCount: true,
          lastActiveOn: true,
          lastPlatform: true,
          platformsSeen: true,
          lastCountry: true,
          profile: true,
          onboardingCompletedAt: true,
          bannedAt: true,
          onboardingSkippedAt: true,
          createdVia: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      if (!endUser || endUser.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }

      // Bounded everywhere: a single pathological user must not OOM the API.
      const SESSIONS_CAP = 1000;
      const PAYMENTS_CAP = 5000;
      const LEDGER_CAP = 5000;
      const USAGE_CAP = 10000;
      const EVENTS_CAP = 5000;
      // Up to 64 KB each, so fewer rows than the other sections.
      const APP_DATA_CAP = 1000;

      const [
        oauthIdentities,
        sessions,
        mfaCredential,
        passkeys,
        memberships,
        subscriptions,
        payments,
        licenses,
        devices,
        creditBalances,
        creditLedger,
        usageRecords,
        securityEvents,
        impersonations,
        supportCases,
        lockState,
      ] = await Promise.all([
        prisma.oAuthIdentity.findMany({
          where: { endUserId: endUser.id },
          select: { id: true, provider: true, providerAccountId: true, email: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
        // Session METADATA only, never tokenHash.
        prisma.refreshToken.findMany({
          where: { endUserId: endUser.id },
          select: {
            id: true,
            kind: true,
            userAgent: true,
            ip: true,
            clientPlatform: true,
            clientOs: true,
            clientBrowser: true,
            clientAppVersion: true,
            country: true,
            activeOrganizationId: true,
            createdAt: true,
            expiresAt: true,
            revokedAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: SESSIONS_CAP,
        }),
        // MFA enrollment metadata only, never the encrypted secret/backup codes.
        prisma.mfaCredential.findUnique({
          where: { endUserId: endUser.id },
          select: { enrolledAt: true, createdAt: true, updatedAt: true },
        }),
        prisma.webAuthnCredential.findMany({
          where: { endUserId: endUser.id },
          select: { id: true, credentialId: true, deviceName: true, lastUsedAt: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.organizationMembership.findMany({
          where: { endUserId: endUser.id },
          select: {
            role: true,
            createdAt: true,
            organization: { select: { id: true, name: true, slug: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.subscription.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: {
            id: true,
            status: true,
            provider: true,
            providerSubId: true,
            currentPeriodEnd: true,
            cancelAt: true,
            canceledAt: true,
            beneficiaryOrgId: true,
            metadata: true,
            createdAt: true,
            currency: true,
            unitAmount: true,
            plan: { select: { slug: true, name: true, kind: true, interval: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.payment.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: {
            id: true,
            subscriptionId: true,
            amount: true,
            currency: true,
            status: true,
            providerPaymentId: true,
            description: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: PAYMENTS_CAP,
        }),
        // License metadata, keyPrefix only, never keyHash. Activations ride
        // along: a machine fingerprint the person supplied is personal data
        // (erasure tombstones it), so a subject-access response must list it.
        prisma.license.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: {
            id: true,
            kind: true,
            status: true,
            keyPrefix: true,
            seatsAllowed: true,
            organizationId: true,
            expiresAt: true,
            revokedAt: true,
            createdAt: true,
            // An imported licence keeps the buyer's name from the old store here.
            metadata: true,
            plan: { select: { slug: true, name: true } },
            activations: {
              select: {
                id: true,
                machineFingerprint: true,
                label: true,
                appVersion: true,
                os: true,
                deviceId: true,
                firstSeenAt: true,
                lastSeenAt: true,
                releasedAt: true,
              },
              orderBy: { firstSeenAt: 'desc' },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        // Devices: the machines they signed in from, fingerprints included,
        // for the same reason.
        prisma.device.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: {
            id: true,
            fingerprint: true,
            label: true,
            status: true,
            firstSeenAt: true,
            lastSeenAt: true,
            lastSeenIp: true,
            releasedAt: true,
            blockedAt: true,
            createdAt: true,
          },
          orderBy: { firstSeenAt: 'desc' },
        }),
        prisma.creditBalance.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: { balance: true, createdAt: true, updatedAt: true },
        }),
        prisma.creditLedger.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: {
            id: true,
            delta: true,
            reason: true,
            balanceAfter: true,
            description: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: LEDGER_CAP,
        }),
        prisma.usageRecord.findMany({
          where: { endUserId: endUser.id, meter: { applicationId: params.id } },
          select: {
            id: true,
            quantity: true,
            occurredAt: true,
            createdAt: true,
            meter: { select: { slug: true, name: true, unit: true } },
          },
          orderBy: { occurredAt: 'desc' },
          take: USAGE_CAP,
        }),
        prisma.securityEvent.findMany({
          // Events ABOUT this person, from any actor. Filtering on actorType=end_user
          // returned only what they did themselves and silently omitted everything
          // done TO them - an operator blocking their device, an account created by a
          // billing event - so a subject-access request under-reported. The actor is
          // still not selected: an operator's id is not the data subject's data.
          where: { applicationId: params.id, subjectEndUserId: endUser.id },
          select: { id: true, type: true, ip: true, userAgent: true, metadata: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: EVENTS_CAP,
        }),
        prisma.impersonationAudit.findMany({
          where: { endUserId: endUser.id },
          select: { id: true, operatorUserId: true, reason: true, startedAt: true, endedAt: true, ip: true },
          orderBy: { startedAt: 'desc' },
        }),
        // No `reason`: the operator's note about this person is the team's, as a ban's is.
        prisma.supportCase.findMany({
          where: { applicationId: params.id, endUserId: endUser.id },
          select: {
            id: true,
            status: true,
            capabilities: true,
            scope: true,
            deviceIds: true,
            openedAt: true,
            updatedAt: true,
            closedAt: true,
            closedCause: true,
          },
          orderBy: { openedAt: 'desc' },
        }),
        endUserLockState(endUser.applicationId, endUser.email),
      ]);
      // Documents they own as a user. Organization-owned documents belong to the organization.
      const appDataDocuments = await prisma.appDataDocument.findMany({
        where: { applicationId: params.id, endUserId: endUser.id },
        select: {
          id: true,
          data: true,
          version: true,
          createdAt: true,
          updatedAt: true,
          collection: { select: { key: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: APP_DATA_CAP,
      });

      const notes = [
        'Sessions, payments, credit ledger, usage records and security events are capped at the ' +
          `most recent ${SESSIONS_CAP}, ${PAYMENTS_CAP}, ${LEDGER_CAP}, ${USAGE_CAP} and ${EVENTS_CAP} rows respectively (newest first).`,
        `Billing events are capped at the most recent ${EVENTS_CAP}. The id of whoever acted is left out of each.`,
        'Credential material (password hashes, session token hashes, MFA secrets/backup codes, ' +
          'license key hashes, passkey public keys) is never included in exports.',
      ];
      if (usageRecords.length === USAGE_CAP) {
        notes.push(`usageRecords hit the ${USAGE_CAP}-row cap. Older rows exist but are not included.`);
      }
      if (appDataDocuments.length === APP_DATA_CAP) {
        notes.push(
          `appDataDocuments hit the ${APP_DATA_CAP}-document cap (most recently changed first). ` +
            'Read the rest with a secret key from GET /api/v1/data/:collection/documents.',
        );
      }

      const document = {
        exportVersion: 2,
        exportedAt: new Date().toISOString(),
        applicationId: params.id,
        notes,
        endUser: {
          ...endUser,
          // Both from the Redis limiter, not the (now dropped) EndUser columns.
          // Kept on the document because `EndUserExportProfile` in the published
          // shared-types package declares them: a DSAR export losing fields is a
          // breaking change for anyone archiving these documents.
          ...lockState,
          bannedAt: endUser.bannedAt?.toISOString() ?? null,
          createdAt: endUser.createdAt.toISOString(),
          updatedAt: endUser.updatedAt.toISOString(),
        },
        oauthIdentities: oauthIdentities.map((i) => ({ ...i, createdAt: i.createdAt.toISOString() })),
        sessions: sessions.map((s) => ({
          ...s,
          createdAt: s.createdAt.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
          revokedAt: s.revokedAt?.toISOString() ?? null,
        })),
        mfa: mfaCredential
          ? {
              enrolled: mfaCredential.enrolledAt !== null,
              enrolledAt: mfaCredential.enrolledAt?.toISOString() ?? null,
              createdAt: mfaCredential.createdAt.toISOString(),
              updatedAt: mfaCredential.updatedAt.toISOString(),
            }
          : null,
        passkeys: passkeys.map((p) => ({
          ...p,
          lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
          createdAt: p.createdAt.toISOString(),
        })),
        organizationMemberships: memberships.map((m) => ({
          organizationId: m.organization.id,
          organizationName: m.organization.name,
          organizationSlug: m.organization.slug,
          role: m.role,
          createdAt: m.createdAt.toISOString(),
        })),
        subscriptions: subscriptions.map(({ currency, unitAmount, ...s }) => ({
          ...s,
          price: subscriptionOwnPrice({ currency, unitAmount }),
          currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
          cancelAt: s.cancelAt?.toISOString() ?? null,
          canceledAt: s.canceledAt?.toISOString() ?? null,
          createdAt: s.createdAt.toISOString(),
        })),
        payments: payments.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
        devices: devices.map((d) => ({
          ...d,
          firstSeenAt: d.firstSeenAt.toISOString(),
          lastSeenAt: d.lastSeenAt.toISOString(),
          releasedAt: d.releasedAt?.toISOString() ?? null,
          blockedAt: d.blockedAt?.toISOString() ?? null,
          createdAt: d.createdAt.toISOString(),
        })),
        licenses: licenses.map((l) => ({
          ...l,
          activations: l.activations.map((a) => ({
            ...a,
            firstSeenAt: a.firstSeenAt.toISOString(),
            lastSeenAt: a.lastSeenAt.toISOString(),
            releasedAt: a.releasedAt?.toISOString() ?? null,
          })),
          expiresAt: l.expiresAt?.toISOString() ?? null,
          revokedAt: l.revokedAt?.toISOString() ?? null,
          createdAt: l.createdAt.toISOString(),
        })),
        creditBalance: creditBalances.reduce((sum, b) => sum + b.balance, 0),
        creditLedger: creditLedger.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
        usageRecords: usageRecords.map((u) => ({
          id: u.id,
          meterSlug: u.meter.slug,
          meterName: u.meter.name,
          unit: u.meter.unit,
          quantity: u.quantity,
          occurredAt: u.occurredAt.toISOString(),
          createdAt: u.createdAt.toISOString(),
        })),
        securityEvents: securityEvents.map((e) => ({
          ...e,
          metadata: withoutBanReason(e.type, e.metadata),
          createdAt: e.createdAt.toISOString(),
        })),
        impersonations: impersonations.map((r) => ({
          ...r,
          startedAt: r.startedAt.toISOString(),
          endedAt: r.endedAt?.toISOString() ?? null,
        })),
        supportCases: supportCases.map((c) => ({
          ...c,
          openedAt: c.openedAt.toISOString(),
          updatedAt: c.updatedAt.toISOString(),
          closedAt: c.closedAt?.toISOString() ?? null,
        })),
        billingEvents: await billingEventsForExport({ applicationId: params.id, endUserId: endUser.id, cap: EVENTS_CAP }),
        contacts: await contactsForExport(
          params.id,
          await personAddresses(prisma, params.id, endUser.id, endUser.email),
        ),
        appDataDocuments: appDataDocuments.map(({ collection, createdAt, updatedAt, ...d }) => ({
          collection: collection.key,
          ...d,
          createdAt: createdAt.toISOString(),
          updatedAt: updatedAt.toISOString(),
        })),
      };

      void recordSecurityEvent({
        type: 'end_user.data_exported',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { endUserId: endUser.id },
      });

      return reply
        .header('content-type', 'application/json; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="end-user-${endUser.id}-export.json"`,
        )
        .send(JSON.stringify(document, null, 2));
    },
  );

  // ---------- Operator impersonation ----------
  //
  // POST /:id/end-users/:euid/impersonate
  //
  // OWNER/ADMIN-only. Mints a 5-minute `eu_access` token whose payload
  // carries `imp = <operator user id>` and `impid = <audit row id>` alongside
  // the normal `sub` (end-user id). The operator's customer-facing service uses
  // this token much like a real session token, most routes the user could call
  // become callable as them.
  //
  // Two bounds, not one. The lifetime was the only bound for a long time, and
  // it was not enough on its own:
  //
  //   - **Revocable.** The audit row is minted FIRST and its id rides in the
  //     token, so `requireUserSession` can refuse a token whose row has been
  //     ended. Before this, `impersonation_audits.endedAt` was described in the
  //     schema and written by nothing, a minted token ran to expiry no matter
  //     what anyone did, and "end impersonation" was not an operation that
  //     existed. See POST .../impersonate/end below.
  //   - **Bounded in what it can do.** `refuseWhileImpersonating`
  //     (middleware/impersonation.ts) refuses the credential-changing routes.
  //     A password change, an MFA rebind or a passkey enrolment made during
  //     impersonation outlives the token permanently, which is the one thing a
  //     5-minute limit cannot contain.
  app.post(
    '/:id/end-users/:euid/impersonate',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Mint a short-lived impersonation token for an end-user (audited)',
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\nRequires **read** access to ' +
          'this Application, OWNER/ADMIN, or a MEMBER holding any grant on it (grant-less ' +
          'legacy members keep workspace-wide read).\n\n' +
          'Operator-as-user access token, 5-minute lifetime, no refresh. Every minting writes ' +
          'an `impersonation_audits` row. Use sparingly, every action taken with this token ' +
          'is attributed to the end-user in their own activity logs, with the operator id in ' +
          'the JWT `imp` claim for downstream attribution.',
        body: {
          type: 'object',
          properties: {
            reason: { type: 'string', maxLength: 280, description: 'Short justification, captured in audit.' },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                impersonationId: { type: 'string' },
                accessToken: { type: 'string' },
                accessTokenExpiresAt: { type: 'string', format: 'date-time' },
                impersonatedUser: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    email: { type: 'string', format: 'email' },
                    role: { type: 'string' },
                  },
                  required: ['id', 'email', 'role'],
                },
                warning: { type: 'string' },
              },
              required: ['impersonationId', 'accessToken', 'accessTokenExpiresAt', 'impersonatedUser', 'warning'],
            },
            'A 5-minute impersonation access token (no refresh) plus the audit row id.',
          ),
          ...errs({
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            401: APP_READ_ERRORS[401],
            403: APP_READ_ERRORS[403] + ' Or TENANT_ROLE_INSUFFICIENT: this route requires the OWNER or ADMIN workspace role (no grant unlocks it). Or END_USER_BANNED: lift the ban first.',
            410: 'END_USER_ERASED: that end-user is a tombstone.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), euid: z.string().min(1) })
        .parse(req.params);
      const body = z
        .object({ reason: z.string().max(280).optional() })
        .parse(req.body ?? {});
      // 'write', not 'read': this mints a token that ACTS AS the end-user. It
      // was classified as a read and saved only by the OWNER/ADMIN preHandler
      // above, which is why nobody noticed. The preHandler stays; the need is
      // now honest about what the route does.
      await ensureAppAccess(req, params.id, 'write');
      const endUser = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!endUser || endUser.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      // Refused before the audit row exists: the token would be rejected on
      // first use anyway, and an exemption here would be a way past the ban.
      assertNotErased(endUser);
      assertNotBanned(endUser);
      const { issueImpersonationToken } = await import('../../lib/jwt.js');
      const impApp = await prisma.application.findUniqueOrThrow({
        where: { id: endUser.applicationId },
        select: { tokenGeneration: true },
      });
      const ua = req.headers['user-agent'];
      // Any session this operator still has open on this user is ended first.
      // Otherwise re-minting would leave the previous token live and
      // unrevocable-by-id: ending the new one would not touch it.
      await prisma.impersonationAudit.updateMany({
        where: {
          applicationId: params.id,
          endUserId: endUser.id,
          operatorUserId: req.tenantUser!.id,
          endedAt: null,
        },
        data: { endedAt: new Date() },
      });
      // The audit row is created BEFORE the token, because its id is what makes
      // the token revocable, see the `impid` claim in lib/jwt.ts.
      const audit = await prisma.impersonationAudit.create({
        data: {
          applicationId: params.id,
          tenantId: req.tenantId!,
          operatorUserId: req.tenantUser!.id,
          endUserId: endUser.id,
          reason: body.reason ?? null,
          userAgent: typeof ua === 'string' ? ua.slice(0, 512) : null,
          ip: req.ip || null,
        },
      });
      const minted = issueImpersonationToken(
        endUser.id,
        endUser.applicationId,
        req.tenantUser!.id,
        impApp.tokenGeneration,
        audit.id,
      );
      void recordSecurityEvent({
        type: 'end_user.impersonation_started',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { endUserId: endUser.id, impersonationId: audit.id, reason: body.reason ?? null },
      });
      return {
        success: true,
        data: {
          impersonationId: audit.id,
          accessToken: minted.token,
          accessTokenExpiresAt: minted.expiresAt.toISOString(),
          impersonatedUser: {
            id: endUser.id,
            email: endUser.email,
            role: endUser.role,
          },
          warning:
            'This token expires in 5 minutes and has NO refresh. Every action taken with it is recorded with the `imp` claim pointing at your operator id. It cannot change this account\'s password, MFA or passkeys, and you can revoke it early via POST .../impersonate/end.',
        },
      };
    },
  );

  // POST /:id/end-users/:euid/impersonate/end
  //
  // The kill switch the audit trail always claimed to have. Ends every live
  // impersonation session on this end-user, whoever started them, by stamping
  // `endedAt`, which `requireUserSession` reads on every request carrying an
  // `imp` token. So this revokes the credential, it does not merely annotate
  // history.
  //
  // Deliberately not scoped to the calling operator: the case that matters is
  // "someone is impersonating this user and should not be", and an OWNER/ADMIN
  // investigating that must be able to stop it without being the one who
  // started it. Idempotent, ending nothing returns `{ ended: 0 }`.
  app.post(
    '/:id/end-users/:euid/impersonate/end',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Revoke every live impersonation session on an end-user',
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\n' +
          'Stamps `endedAt` on every open `impersonation_audits` row for this end-user, ' +
          'which immediately invalidates the impersonation tokens those rows issued, any ' +
          'operator, not just you. Idempotent.',
        response: {
          200: ok(
            { type: 'object', properties: { ended: { type: 'integer' } }, required: ['ended'] },
            'Count of impersonation sessions ended. 0 when none were live (idempotent).',
          ),
          ...errs({
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            401: APP_READ_ERRORS[401],
            403: APP_READ_ERRORS[403] + ' Or TENANT_ROLE_INSUFFICIENT: this route requires the OWNER or ADMIN workspace role (no grant unlocks it).',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), euid: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const endUser = await prisma.endUser.findUnique({ where: { id: params.euid } });
      if (!endUser || endUser.applicationId !== params.id) {
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `End-user "${params.euid}" not found in this Application.`,
          fix: 'List end-users to confirm the id.',
        });
      }
      const result = await prisma.impersonationAudit.updateMany({
        where: { applicationId: params.id, endUserId: endUser.id, endedAt: null },
        data: { endedAt: new Date() },
      });
      if (result.count > 0) {
        void recordSecurityEvent({
          type: 'end_user.impersonation_ended',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          applicationId: params.id,
          ...requestContext(req),
          metadata: { endUserId: endUser.id, ended: result.count },
        });
      }
      return { success: true, data: { ended: result.count } };
    },
  );

  // ---------- Session kill-switch ----------
  //
  // Rotate the app's end-user session generation: every live access token dies
  // immediately (signed with a key derived from the old generation) and all
  // refresh tokens are revoked. Use when a secret leaks or an incident requires
  // forcing every end-user to re-authenticate. OWNER/ADMIN only; irreversible.
  app.post(
    '/:id/rotate-sessions',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Force-logout every end-user of this Application (session kill-switch)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Bumps the app token generation (invalidating all live end-user access + ' +
          'MFA-challenge tokens) and revokes every active refresh token. End-users ' +
          'must sign in again. Irreversible.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        // No `body` schema is declared, and the handler never reads req.body, confirmed this
        // route needs no request body (deliberately left undeclared, not an oversight).
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                tokenGeneration: { type: 'integer' },
                sessionsRevoked: { type: 'integer' },
              },
              required: ['tokenGeneration', 'sessionsRevoked'],
            },
            'The new token generation and how many refresh tokens were revoked.',
          ),
          ...errs(APP_WRITE_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const result = await applicationsService.rotateSessions(id);
      // Awaited (not fire-and-forget): the kill-switch is a rare, deliberate
      // incident action, we want its audit record durably written before the
      // response. recordSecurityEvent never throws.
      await recordSecurityEvent({
        type: 'app.sessions_rotated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: {
          tokenGeneration: result.tokenGeneration,
          sessionsRevoked: result.sessionsRevoked,
        },
      });
      return { success: true, data: result };
    },
  );

  // Rotate the Application's publishable key (rp_pub_*) with a grace window.
  // Dual-key: the old key keeps working until `graceDays` passes, so clients
  // baked with it (shipped bundles, cached SPAs, desktop installs) keep working
  // while you roll out the new key. OWNER/ADMIN only.
  const RotatePublicKeyBody = z.object({
    graceDays: z.number().int().min(1).max(90).optional(),
    // Rotate even if a previous key is still inside its grace window (drops it).
    // The leaked-key path; default false rejects an accidental double-rotate.
    force: z.boolean().optional(),
  });
  app.post(
    '/:id/rotate-public-key',
    {
      config: { access: { scope: 'auth-config:write' } },
      // Every field is optional, so a caller may POST with no body at all.
      // Fastify validates a missing body against `{type:'object'}` and answers
      // 400 "body must be object", the same trap documented on tenant-mfa's
      // /setup route. Default it to {} before schema validation runs.
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) req.body = {};
      },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Rotate the publishable key (dual-key grace window)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Mints a new rp_pub_ key and keeps the old one valid for `graceDays` (default 30, ' +
          'max 90) so clients shipped with the old key keep working until you redeploy. ' +
          'Roll the new key out to your frontends/installs during the window. Body is ' +
          'optional: POST with no body to rotate with the defaults.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: {
          type: 'object',
          properties: {
            graceDays: { type: 'integer', minimum: 1, maximum: 90, default: 30 },
            force: { type: 'boolean', default: false },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                publicKey: { type: 'string', description: 'The new rp_pub_ key.' },
                previousPublicKey: { type: 'string', nullable: true },
                previousPublicKeyValidUntil: { type: 'string', format: 'date-time', nullable: true },
              },
              required: ['publicKey', 'previousPublicKey', 'previousPublicKeyValidUntil'],
            },
            'The rotated Application (new + previous publishable key, with the grace deadline).',
          ),
          ...errs({
            409: 'PUBLIC_KEY_ROTATION_IN_GRACE: a previous key is still inside its grace window; pass `force: true` to drop it and rotate anyway.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'rotate the publishable key');
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = RotatePublicKeyBody.parse(req.body ?? {});
      const updated = await applicationsService.rotatePublicKey({
        applicationId: id,
        ...(body.graceDays !== undefined && { graceDays: body.graceDays }),
        ...(body.force !== undefined && { force: body.force }),
      });
      // Awaited, key rotation is a deliberate, incident-grade action; persist
      // the audit record before responding.
      await recordSecurityEvent({
        type: 'app.public_key.rotated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: {
          previousPublicKeyValidUntil: updated.previousPublicKeyValidUntil?.toISOString() ?? null,
        },
      });
      return {
        success: true,
        data: {
          publicKey: updated.publicKey,
          previousPublicKey: updated.previousPublicKey,
          previousPublicKeyValidUntil: updated.previousPublicKeyValidUntil,
        },
      };
    },
  );

  // ---------- Hosted customer portal (Portal V2) ----------

  // Opt this Application into (or out of) the Rekey-hosted customer portal at
  // portal.rekey.dev/<slug>, and set its branding. Enabling auto-allows the
  // portal origin for this app's publishable key. OWNER/ADMIN.
  // `.strict()` (applied below): all-optional config patch, so an unrecognised
  // key is the only thing left to validate. See the auth-config note above.
  const PortalConfigBody = z.object({
    enabled: z.boolean().optional(),
    branding: z.record(z.unknown()).optional(),
    // Custom domain, normalised and refused by `normalisePortalDomain`. Empty string clears it.
    portalDomain: z.string().max(300).optional(),
  }).strict();
  app.patch(
    '/:id/portal',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Update hosted customer portal settings (enable/disable, branding)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            branding: { type: 'object', additionalProperties: true },
            portalDomain: { type: 'string' },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                hostedPortalEnabled: { type: 'boolean' },
                portalDomain: { type: 'string', nullable: true },
                portalDomainVerifiedAt: { type: 'string', format: 'date-time', nullable: true },
                portalBranding: { type: 'object', nullable: true, additionalProperties: true },
              },
              required: ['hostedPortalEnabled', 'portalDomain', 'portalDomainVerifiedAt', 'portalBranding'],
            },
            'The Application, patched portal configuration.',
          ),
          ...errs({
            400:
              'PORTAL_DOMAIN_INVALID: `portalDomain` is not a bare hostname. PORTAL_DOMAIN_RESERVED: it is ' +
              "one of this deployment's own hosts. PORTAL_LOGO_URL_INVALID: `branding.logoUrl` is not an " +
              'https URL, or is an SVG. PORTAL_ACCENT_COLOR_INVALID: `branding.primaryColor` is not a ' +
              'six-digit hex, or white text on it is below 4.5:1 contrast. VALIDATION_ERROR: a field failed ' +
              'schema validation.',
            ...APP_WRITE_ERRORS,
            409:
              'PORTAL_DOMAIN_TAKEN: another Application has already verified that portal domain; or ' +
              "EMAIL_VERIFICATION_URL_REQUIRED: turning the portal off would leave a required email verification " +
              "with no link, because the portal's verify-email page is the only one this Application has.",
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = PortalConfigBody.parse(req.body ?? {});
      if (body.branding !== undefined) {
        const stored = await prisma.application.findUnique({ where: { id }, select: { portalBranding: true } });
        refuseUnsafePortalBranding(body.branding, (stored?.portalBranding ?? {}) as Record<string, unknown>);
      }
      const updated = await applicationsService.updatePortalConfig({
        applicationId: id,
        ...(body.enabled !== undefined && { enabled: body.enabled }),
        ...(body.branding !== undefined && { branding: body.branding }),
        ...(body.portalDomain !== undefined && { portalDomain: body.portalDomain }),
      });
      void recordSecurityEvent({
        type: 'app.portal_config_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { enabled: updated.hostedPortalEnabled },
      });
      return {
        success: true,
        data: {
          hostedPortalEnabled: updated.hostedPortalEnabled,
          portalDomain: updated.portalDomain,
          portalDomainVerifiedAt: updated.portalDomainVerifiedAt,
          portalBranding: updated.portalBranding,
        },
      };
    },
  );

  app.post(
    '/:id/portal/domain/verify',
    {
      config: {
        access: { scope: 'auth-config:write' },
        // Each attempt is a DNS lookup on our resolver, driven by the caller.
        rateLimit: {
          max: globalRateLimitMax(10),
          timeWindow: '1 minute',
          keyGenerator: (req) => `pdverify:${String((req.params as { id?: unknown }).id).slice(0, 64)}`,
        },
      },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Verify the custom portal domain by its DNS TXT record',
        description:
          'Looks up the TXT record `_rekey-portal.<portalDomain>` and, when it carries this ' +
          "Application's verification value (`portalDomainTxtRecord` on GET), marks the domain verified. " +
          'Only a verified domain is honoured. Same access as the PATCH that sets the domain.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                portalDomain: { type: 'string' },
                portalDomainVerifiedAt: { type: 'string', format: 'date-time' },
              },
              required: ['portalDomain', 'portalDomainVerifiedAt'],
            },
            'The domain is verified.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            409:
              'PORTAL_DOMAIN_NOT_SET: no custom domain to verify. PORTAL_DOMAIN_TAKEN: another Application ' +
              'has verified it. PORTAL_DOMAIN_CHANGED: the domain changed during the lookup.',
            422: 'PORTAL_DOMAIN_NOT_VERIFIED: no TXT record with the expected value; the message names what was found.',
            429: 'RATE_LIMITED: too many attempts. Honour the Retry-After header.',
            503: 'PORTAL_DOMAIN_DNS_UNAVAILABLE: the DNS lookup did not complete.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const verified = await verifyPortalDomain(id, { actorId: req.tenantUser!.id, ...requestContext(req) });
      return {
        success: true,
        data: { portalDomain: verified.portalDomain, portalDomainVerifiedAt: verified.portalDomainVerifiedAt },
      };
    },
  );

  // ---------- Registered OAuth clients (RFC 7591 inbound) ----------
  //
  // The OTHER direction from `/oauth` on this Application. That surface is
  // outbound, which external providers this Application's users may sign in
  // WITH. These are inbound: clients registered against this Application, which
  // is acting as their authorization server.
  //
  // Registration is unauthenticated by design (RFC 7591, gated per Application
  // by `authConfig.dynamicClientRegistration`), so until now an operator could
  // neither see what had registered nor remove it. Open registration you cannot
  // audit is not a considered trade-off, it is an oversight.

  app.get(
    '/:id/oauth-clients',
    {
      config: { access: { scope: 'auth-config:read' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'List OAuth clients registered against this Application',
        description:
          'Clients that registered with this Application as their authorization server ' +
          '(RFC 7591 dynamic registration, or the MCP connector flow). Requires **read** ' +
          'access to the Application.\n\n' +
          'No secrets are returned because none exist: registration issues PUBLIC clients ' +
          'that authenticate with PKCE, so the `client_id` is not confidential.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          // Paged, not a bare array: registrations accumulate, every MCP
          // client that ever connected leaves one, so a caller needs `total`
          // to know it is not looking at a truncated list.
          200: okPage(
            {
              type: 'object',
              properties: {
                clientId: { type: 'string' },
                clientName: { type: 'string', nullable: true },
                redirectUris: { type: 'array', items: { type: 'string' } },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: ['clientId', 'clientName', 'redirectUris', 'createdAt'],
            },
            'A page of registered clients, newest first.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...APP_READ_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [rows, total] = await Promise.all([
        prisma.oAuthClient.findMany({
          where: { applicationId: id },
          orderBy: { createdAt: 'desc' },
          take,
          skip,
          select: { id: true, clientName: true, redirectUris: true, createdAt: true },
        }),
        prisma.oAuthClient.count({ where: { applicationId: id } }),
      ]);
      return {
        success: true,
        data: paged(
          rows.map((r) => ({
            clientId: r.id,
            clientName: r.clientName,
            redirectUris: r.redirectUris,
            createdAt: r.createdAt,
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.delete(
    '/:id/oauth-clients/:clientId',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Revoke a registered OAuth client',
        description:
          'Deletes the client registration. Authorization codes and tokens already issued to ' +
          'it stop being redeemable, because both are resolved through the client row. ' +
          'Requires **write** access to the Application.\n\n' +
          'Scoped by `applicationId` as well as by client id: a client id belonging to ' +
          'another Application answers 404 rather than deleting across the tenancy boundary.',
        params: {
          type: 'object',
          required: ['id', 'clientId'],
          properties: { id: { type: 'string' }, clientId: { type: 'string' } },
        },
        response: {
          200: ok(
            { type: 'object', properties: { revoked: { type: 'boolean' } }, required: ['revoked'] },
            'The client registration is gone.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'OAUTH_CLIENT_NOT_FOUND: no such client on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      const clientId = String((req.params as { clientId?: string }).clientId ?? '');
      await ensureAppAccess(req, id, 'write');
      // deleteMany, not delete: it takes the applicationId in the same
      // statement, so a client id from another Application cannot be removed
      // by guessing it. A count of 0 is the 404.
      const { count } = await prisma.oAuthClient.deleteMany({
        where: { id: clientId, applicationId: id },
      });
      if (count === 0) {
        throw new RekeyError({
          statusCode: 404,
          code: 'OAUTH_CLIENT_NOT_FOUND',
          message: 'No such OAuth client on this Application.',
          fix: 'List the registered clients to get a current client id.',
        });
      }
      return { success: true, data: { revoked: true } };
    },
  );

  // ---------- Network access controls (IP allowlist + per-app CORS) ----------

  // `.strict()`: both fields are optional and replace-in-full, so `{ipAllowlst:
  // [...]}` used to answer 200 having changed nothing, an operator believing
  // they had locked their secret keys to an office CIDR. See auth-config above.
  const AccessConfigBody = z.object({
    // CIDRs or bare IPs (v4/v6). Enforced on server-side secret-key calls only.
    ipAllowlist: z
      .array(z.string().min(1).max(64).regex(/^[0-9a-fA-F:./]+$/, 'must be an IP or CIDR'))
      .max(200)
      .optional(),
    // Browser origins (scheme://host[:port], no path) folded into the CORS allowlist.
    corsOrigins: z
      .array(z.string().max(256).regex(/^https?:\/\/[^/\s]+$/, 'must be an origin like https://app.example.com'))
      .max(100)
      .optional(),
  }).strict();

  app.get(
    '/:id/access',
    {
      config: { access: { scope: 'auth-config:read' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Get the Application IP allowlist + CORS origins',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        response: {
          200: ok(ref('AccessConfig'), 'The IP allowlist and CORS origins.'),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const app2 = await prisma.application.findUniqueOrThrow({
        where: { id },
        select: { ipAllowlist: true, corsOrigins: true },
      });
      return { success: true, data: app2 };
    },
  );

  app.put(
    '/:id/access',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: 'Set the Application IP allowlist (secret-key calls) + CORS origins',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'ipAllowlist: CIDRs/IPs that server-side secret keys must call from (empty = ' +
          'allow all). corsOrigins: browser origins the SDK calls from, folded into the ' +
          'API CORS allowlist. Each field is replace-in-full when provided.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: {
          type: 'object',
          properties: {
            ipAllowlist: {
              type: 'array',
              maxItems: 200,
              items: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[0-9a-fA-F:.\\/]+$' },
            },
            corsOrigins: {
              type: 'array',
              maxItems: 100,
              items: { type: 'string', maxLength: 256, pattern: '^https?://[^/\\s]+$' },
            },
          },
        },
        response: {
          200: ok(ref('AccessConfig'), 'The Application, patched IP allowlist / CORS origins.'),
          ...errs({
            400: 'VALIDATION_ERROR: an entry is not a valid IP/CIDR or origin, or a field failed schema validation.',
            ...APP_WRITE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'change which origins and addresses may call this Application');
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = AccessConfigBody.parse(req.body ?? {});
      const updated = await prisma.application.update({
        where: { id },
        data: {
          ...(body.ipAllowlist !== undefined && { ipAllowlist: body.ipAllowlist }),
          ...(body.corsOrigins !== undefined && { corsOrigins: body.corsOrigins }),
        },
        select: { ipAllowlist: true, corsOrigins: true },
      });
      // CORS origins are cached in-process, refresh now so the change is live.
      if (body.corsOrigins !== undefined) await refreshCorsOrigins();
      void recordSecurityEvent({
        type: 'app.access_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { ipAllowlist: updated.ipAllowlist, corsOrigins: updated.corsOrigins },
      });
      return { success: true, data: updated };
    },
  );

  // The request schemas of the role routes. Declared once, because a route
  // without them is not a cosmetic difference. Fastify's route-level check
  // answers BAD_REQUEST, the handler's zod parse answers VALIDATION_ERROR, so
  // the same malformed request got two different error codes depending on which
  // path the caller used. An alias that behaves differently from the route it
  // aliases is worse than no alias.
  const APPLICATION_ROLE_CREATE_BODY = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 40 },
      description: { type: 'string', maxLength: 240 },
      isDefault: { type: 'boolean' },
    },
  } as const;

  const APPLICATION_ROLE_PATCH_BODY = {
    type: 'object',
    properties: {
      description: { type: 'string', maxLength: 240 },
      isDefault: { type: 'boolean' },
    },
  } as const;

  const APPLICATION_ROLE_DELETE_QUERY = {
    type: 'object',
    properties: { reassignTo: { type: 'string', minLength: 1, maxLength: 40 } },
  } as const;

  // ---------- Application roles (app-wide end-user RBAC catalog) ----------
  //
  // Per-Application catalog of roles that EndUser.role validates against.
  // Single default role per Application, assigned to every public sign-up.
  // Operators manage names + isDefault here; mutations to EndUser.role
  // route through the catalog (assertExists).
  //
  // APP-WIDE, not organization-scoped. `EndUser.role` is one value per
  // (Application, end-user) and is identical in every organization that user
  // belongs to. The organization-scoped axis is a separate catalog,
  // `/:id/organization-roles` below, feeding OrganizationMembership.role.
  // Conflating the two is the mistake this naming exists to prevent.
  //
  // Served at `/:id/application-roles`. The
  // END_USER_ROLE_* error codes are deliberately UNCHANGED. They are wire
  // contract that integrators match on, and renaming them would break callers
  // for no gain beyond tidiness.

  app.get(
    '/:id/application-roles',
    {
      config: { access: { scope: 'organizations:read' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'List the role catalog for an Application',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        response: {
          // Bounded by construction, an operator-curated catalog, not a table that grows
          // with end-user signups.
          200: okArray(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                applicationId: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                isDefault: { type: 'boolean' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'applicationId', 'name', 'isDefault', 'createdAt', 'updatedAt'],
            },
            'The role catalog, default role first then alphabetical.',
          ),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await applicationRolesService.list(id) };
    },
  );

  app.post(
    '/:id/application-roles',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Add a role to the catalog',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        body: APPLICATION_ROLE_CREATE_BODY,
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                applicationId: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                isDefault: { type: 'boolean' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'applicationId', 'name', 'isDefault', 'createdAt', 'updatedAt'],
            },
            'The created role.',
          ),
          ...errs({
            400: 'END_USER_ROLE_NAME_INVALID: the name is not lowercase letters/digits/hyphens/underscores (2-40 chars, edges alphanumeric).',
            ...APP_WRITE_ERRORS,
            409: 'END_USER_ROLE_NAME_TAKEN: another role on this Application already uses that name.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      // `.strict()`, same rule as the config patches. This route answered 201
      // for keys it dropped, which is how a tester lost an afternoon to
      // `{"allowMagicLink": true}` being "accepted".
      const body = z
        .object({
          name: z.string().min(2).max(40),
          description: z.string().max(240).optional(),
          isDefault: z.boolean().optional(),
        })
        .strict()
        .parse(req.body);
      const created = await applicationRolesService.create({
        applicationId: id,
        name: body.name,
        ...(body.description !== undefined && { description: body.description }),
        ...(body.isDefault !== undefined && { isDefault: body.isDefault }),
      });
      return reply.status(201).send({ success: true, data: created });
    },
  );

  app.patch(
    '/:id/application-roles/:name',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Update a role (description, default flag)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        body: APPLICATION_ROLE_PATCH_BODY,
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                applicationId: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                isDefault: { type: 'boolean' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'applicationId', 'name', 'isDefault', 'createdAt', 'updatedAt'],
            },
            'The patched role.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'END_USER_ROLE_NOT_FOUND: no role with that name on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), name: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      // All-optional patch body → unknown keys are the only thing left to
      // validate. Same rule as auth-config / billing-config / portal / access.
      const body = z
        .object({
          description: z.string().max(240).nullable().optional(),
          isDefault: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const updated = await applicationRolesService.update({
        applicationId: params.id,
        name: params.name,
        ...(body.description !== undefined && { description: body.description }),
        ...(body.isDefault !== undefined && { isDefault: body.isDefault }),
      });
      return { success: true, data: updated };
    },
  );

  app.delete(
    '/:id/application-roles/:name',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · End-users'],
        security: [{ tenantSession: [] }],
        summary: 'Delete a role; pass ?reassignTo=name to bulk-move users in one transaction',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        querystring: APPLICATION_ROLE_DELETE_QUERY,
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                removed: { type: 'boolean', enum: [true] },
                reassigned: { type: 'integer', description: 'End-users moved to `reassignTo`, when passed.' },
              },
              required: ['removed', 'reassigned'],
            },
            'Confirmation of removal.',
          ),
          ...errs({
            400:
              'END_USER_ROLE_IS_DEFAULT: cannot delete the Application\'s default role; or ' +
              'END_USER_ROLE_IN_USE: end-users still hold this role and no `reassignTo` was given; or ' +
              'END_USER_ROLE_REASSIGN_SELF: `reassignTo` names the role being deleted; or ' +
              'END_USER_ROLE_REASSIGN_TARGET_UNKNOWN: `reassignTo` does not exist.',
            ...APP_WRITE_ERRORS,
            404: 'END_USER_ROLE_NOT_FOUND: no role with that name on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), name: z.string().min(1) })
        .parse(req.params);
      const q = z.object({ reassignTo: z.string().min(1).max(40).optional() }).parse(req.query);
      await ensureAppAccess(req, params.id, 'write');
      const result = await applicationRolesService.remove({
        applicationId: params.id,
        name: params.name,
        ...(q.reassignTo !== undefined && { reassignTo: q.reassignTo }),
      });
      return { success: true, data: result };
    },
  );

  // ---------- Organization roles (org-scoped RBAC catalog) ----------
  //
  // The ORG-scoped twin of `/:id/application-roles` above. Feeds
  // OrganizationMembership.role, which is per (organization, end-user), so a
  // person in two organizations holds two independent values, unlike
  // EndUser.role which is one value app-wide.
  //
  // Operators author the vocabulary here; org OWNERs/ADMINs assign it with
  // their own end-user tokens via /api/v1/users/me/organizations/:id/members.
  // End-users can read the catalog (GET /users/me/organizations/roles) but
  // never write it, so no org member can mint a name that outranks their own.
  //
  // Every role carries a `baseRole` of OWNER/ADMIN/MEMBER. Rekey gates on the
  // TIER; the name is the customer app's vocabulary and is never interpreted.

  app.get(
    '/:id/organization-roles',
    {
      config: { access: { scope: 'organizations:read' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'List the organization-role catalog for an Application',
        description:
          'Requires **read** access to this Application: OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. Returns the built-in OWNER / ADMIN / MEMBER plus any custom ' +
          'roles. Readable whether or not `authConfig.organizationsEnabled` is set, because the ' +
          'catalog is seeded on every Application so turning organizations on later never ' +
          'lands on an empty vocabulary.',
        response: {
          200: okArray(
            {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                isDefault: { type: 'boolean' },
                isBuiltIn: { type: 'boolean' },
                disabled: {
                  type: 'boolean',
                  description:
                    'Holders are refused (403 ORGANIZATION_ROLE_DISABLED) and the role cannot be newly assigned. Reversible.',
                },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: [
                'name',
                'baseRole',
                'isDefault',
                'isBuiltIn',
                'disabled',
                'createdAt',
                'updatedAt',
              ],
            },
            'The catalog, built-ins first then alphabetical.',
          ),
          ...errs(APP_READ_ERRORS),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await organizationRolesService.list(id) };
    },
  );

  app.post(
    '/:id/organization-roles',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Add a custom organization role',
        description:
          'Requires **write** access to this Application: OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it. Also requires `authConfig.organizationsEnabled`, since ' +
          'there is no point authoring org vocabulary for an Application that cannot have orgs, ' +
          'and refusing here is what surfaces the enable-organizations prompt in the panel ' +
          'and over MCP.',
        body: {
          type: 'object',
          required: ['name', 'baseRole'],
          properties: {
            name: {
              type: 'string',
              description:
                'Lowercase letters/digits/hyphens/underscores, 2-40 chars. OWNER, ADMIN and ' +
                'MEMBER are reserved.',
            },
            description: { type: 'string' },
            baseRole: {
              type: 'string',
              enum: ['OWNER', 'ADMIN', 'MEMBER'],
              description:
                'The authority tier this role inherits. A `content-manager` on MEMBER can do ' +
                'exactly what MEMBER can; Rekey never reads the name.',
            },
            isDefault: {
              type: 'boolean',
              description: 'Assign this role when an invitation omits one. Demotes the previous default.',
            },
          },
        },
        response: {
          201: ok(            {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                isDefault: { type: 'boolean' },
                isBuiltIn: { type: 'boolean' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['name', 'baseRole', 'isDefault', 'isBuiltIn', 'createdAt', 'updatedAt'],
            }, 'The created role.'),
          ...errs({
            400:
              'ORGANIZATION_ROLE_NAME_INVALID: the name is not lowercase letters/digits/' +
              'hyphens/underscores (2-40 chars, edges alphanumeric); or ' +
              'ORGANIZATIONS_NOT_ENABLED: `authConfig.organizationsEnabled` is false on ' +
              'this Application.',
            ...APP_WRITE_ERRORS,
            409:
              'ORGANIZATION_ROLE_NAME_TAKEN: another role on this Application already uses ' +
              'that name; or ORGANIZATION_ROLE_NAME_RESERVED: OWNER, ADMIN and MEMBER are ' +
              'built in.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      await requireOrganizationsEnabled(id);
      const body = z
        .object({
          name: z.string().min(2).max(40),
          description: z.string().max(240).optional(),
          baseRole: z.enum(['OWNER', 'ADMIN', 'MEMBER']),
          isDefault: z.boolean().optional(),
        })
        .strict()
        .parse(req.body);
      const created = await organizationRolesService.create({
        applicationId: id,
        name: body.name,
        baseRole: body.baseRole,
        ...(body.description !== undefined && { description: body.description }),
        ...(body.isDefault !== undefined && { isDefault: body.isDefault }),
      });
      void recordSecurityEvent({
        type: 'app.organization_role_created',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { name: created.name, baseRole: created.baseRole },
      });
      return reply.status(201).send({ success: true, data: created });
    },
  );

  app.patch(
    '/:id/organization-roles/:name',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Edit an organization role (description, tier, default flag)',
        description:
          'Requires **write** access to this Application. The NAME is immutable, because ' +
          'memberships reference it by value and a rename would orphan every row holding it; delete with ' +
          '`reassignTo` is the rename path. A built-in role cannot be re-tiered.',
        response: {
          200: ok(            {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string', nullable: true },
                baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                isDefault: { type: 'boolean' },
                isBuiltIn: { type: 'boolean' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['name', 'baseRole', 'isDefault', 'isBuiltIn', 'createdAt', 'updatedAt'],
            }, 'The updated role.'),
          ...errs({
            400:
              'ORGANIZATION_ROLE_BUILT_IN_IMMUTABLE: cannot change the base tier of OWNER, ' +
              'ADMIN or MEMBER; or ORGANIZATIONS_NOT_ENABLED.',
            409:
              'ORGANIZATION_ROLE_RETIER_ORPHANS_OWNERS: disabling this role, or moving it off ' +
              "the OWNER tier, would leave some organization's only owner unable to act.",
            ...APP_WRITE_ERRORS,
            404: 'ORGANIZATION_ROLE_NOT_FOUND: no role with that name on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), name: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      await requireOrganizationsEnabled(params.id);
      const body = z
        .object({
          description: z.string().max(240).nullable().optional(),
          baseRole: z.enum(['OWNER', 'ADMIN', 'MEMBER']).optional(),
          isDefault: z.boolean().optional(),
          disabled: z.boolean().optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const updated = await organizationRolesService.update({
        applicationId: params.id,
        name: params.name,
        ...(body.description !== undefined && { description: body.description }),
        ...(body.baseRole !== undefined && { baseRole: body.baseRole }),
        ...(body.isDefault !== undefined && { isDefault: body.isDefault }),
        ...(body.disabled !== undefined && { disabled: body.disabled }),
      });
      void recordSecurityEvent({
        type: 'app.organization_role_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: { name: updated.name, baseRole: updated.baseRole },
      });
      return { success: true, data: updated };
    },
  );

  app.delete(
    '/:id/organization-roles/:name',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Delete a custom organization role; ?reassignTo=name moves holders in one transaction',
        description:
          'Requires **write** access to this Application. Refuses on built-ins and on the ' +
          'default role. Memberships AND pending invitations are counted as in-use: an ' +
          'invitation stores the role name and is redeemed later, so leaving one behind would ' +
          'fail at accept time.',
        querystring: {
          type: 'object',
          properties: { reassignTo: { type: 'string', minLength: 1, maxLength: 40 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                removed: { type: 'boolean', enum: [true] },
                reassignedMemberships: { type: 'integer' },
                reassignedInvitations: { type: 'integer' },
              },
              required: ['removed', 'reassignedMemberships', 'reassignedInvitations'],
            },
            'Confirmation of removal.',
          ),
          ...errs({
            400:
              'ORGANIZATION_ROLE_BUILT_IN_IMMUTABLE: OWNER, ADMIN and MEMBER are permanent; or ' +
              'ORGANIZATION_ROLE_IS_DEFAULT: mark another role default first; or ' +
              'ORGANIZATION_ROLE_IN_USE: memberships or pending invitations still reference ' +
              'it and no `reassignTo` was given; or ORGANIZATION_ROLE_REASSIGN_SELF; or ' +
              'ORGANIZATION_ROLE_REASSIGN_TARGET_UNKNOWN; or ' +
              'ORGANIZATION_ROLE_REASSIGN_DEMOTES_OWNER: the role carries OWNER authority ' +
              'and the target does not, which would leave organizations ownerless.',
            ...APP_WRITE_ERRORS,
            404: 'ORGANIZATION_ROLE_NOT_FOUND: no role with that name on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), name: z.string().min(1) }).parse(req.params);
      const q = z.object({ reassignTo: z.string().min(1).max(40).optional() }).parse(req.query);
      await ensureAppAccess(req, params.id, 'write');
      await requireOrganizationsEnabled(params.id);
      const result = await organizationRolesService.remove({
        applicationId: params.id,
        name: params.name,
        ...(q.reassignTo !== undefined && { reassignTo: q.reassignTo }),
      });
      void recordSecurityEvent({
        type: 'app.organization_role_deleted',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: {
          name: params.name,
          ...(q.reassignTo !== undefined && { reassignedTo: q.reassignTo }),
        },
      });
      return { success: true, data: result };
    },
  );

  // ---------- Licenses (issue + list + revoke) ----------

  app.get(
    '/:id/licenses',
    {
      config: { supportAction: 'licenses.release-activation', access: { scope: 'billing:read' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'List licenses for an Application',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        querystring: {
          type: 'object',
          properties: {
            ...paginationJsonSchema,
            endUserId: { type: 'string', maxLength: 64, description: 'Only the licenses this end-user holds.' },
            batchId: { type: 'string', maxLength: 64, description: 'Only the licenses issued together in this batch.' },
            search: {
              type: 'string',
              maxLength: 254,
              description: "Find licenses by the holder's email (any part of it), the start of a key, a whole key, or a batch label.",
            },
          },
        },
        response: {
          200: okPage(ref('License'), 'A page of licenses, newest first. Each carries `computersInUse`, how many machines hold a seat on it now, and `holderEmail`.'),
          ...errs({ 400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      const access = await ensureAppAccess(req, id, 'read');
      const query = PaginationQuery.extend({
        endUserId: z.string().min(1).max(64).optional(),
        batchId: z.string().min(1).max(64).optional(),
        search: z.string().trim().min(1).max(254).optional(),
      }).parse(req.query);
      // A support level without billing read is here for one customer's
      // machines, so it names the customer; the whole list stays a billing read.
      if (access.support && !access.scopes.has('billing:read') && query.endUserId === undefined) {
        throw new RekeyError({
          statusCode: 403,
          code: 'SUPPORT_ACTION_NOT_ALLOWED',
          message: "A support level lists one customer's licenses at a time.",
          fix: 'Send `endUserId`.',
        });
      }
      const { take, skip } = parsePagination(query);
      const [items, total] = await Promise.all([
        licensesService.listForApplication(id, {
          take,
          skip,
          ...(query.endUserId ? { endUserId: query.endUserId } : {}),
          ...(query.batchId ? { batchId: query.batchId } : {}),
          ...(query.search ? { search: query.search } : {}),
        }),
        licensesService.countForApplication(id, { endUserId: query.endUserId, batchId: query.batchId, search: query.search }),
      ]);
      const [inUse, ended, holders] = await Promise.all([
        licensesService.computersInUse(items.map((l) => l.id)),
        subscriptionEndedAmong(items.map((l) => l.id)),
        prisma.endUser.findMany({
          where: { id: { in: [...new Set(items.map((l) => l.endUserId))] } },
          select: { id: true, email: true },
        }),
      ]);
      const emailOf = new Map(holders.map((h) => [h.id, h.email]));
      const withUse = items.map((l) => ({
        ...l,
        computersInUse: inUse.get(l.id) ?? 0,
        holderEmail: emailOf.get(l.endUserId) ?? null,
        ...(ended.has(l.id) && { subscriptionEnded: true }),
      }));
      return { success: true, data: paged(withUse, total, take, skip) };
    },
  );

  app.post(
    '/:id/licenses',
    {
      // Generic Idempotency-Key header support (scoped to the workspace), a
      // retried issue would otherwise mint a second license key nobody saw.
      config: { access: { scope: 'billing:write' }, idempotency: true, operatorToken: true },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Issue a license to an end-user',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Returns the raw key in `data.rawKey`, show ONCE. PERPETUAL/TIMED/SEATS kinds. ' +
          'Customer apps validate via POST /api/v1/licenses/verify.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['endUserId', 'kind'],
          properties: {
            endUserId: { type: 'string', minLength: 1 },
            kind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'] },
            planId: { type: 'string' },
            expiresAt: { type: 'string', format: 'date-time' },
            updatesUntil: {
              type: 'string',
              format: 'date-time',
              description: 'The last release date this licence may install. Leave out for every release.',
            },
            seatsAllowed: { type: 'integer', minimum: 1, maximum: 2147483647 },
            metadata: { type: 'object', additionalProperties: true },
            emailKey: {
              type: 'boolean',
              description:
                'Email the key to the customer with the `license_ready` email. `data.email` says whether it went.',
            },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                license: ref('License'),
                rawKey: { type: 'string', description: 'Shown exactly once, store it now.' },
                email: {
                  type: 'string',
                  enum: ['sent', 'no_email_delivery', 'not_sent'],
                  description:
                    'Present when `emailKey` was sent. `no_email_delivery`: this deployment has no way to send email. `not_sent`: the address is suppressed, the email is switched off, or sending failed. Pass the key on yourself in both cases.',
                },
                warning: { type: 'string' },
              },
              required: ['license', 'rawKey', 'warning'],
            },
            'The issued license plus its raw key (shown once).',
          ),
          // NOTE: 404 is declared as its own literal key (not folded into the `errs()` spread
          // below) because the handler calls `reply.status(404)` directly for the cross-app
          // endUserId check, Fastify's typed reply only accepts status codes that appear as
          // literal keys of `schema.response`, and a spread of `errs()`'s Record<number,
          // JsonSchema> return type doesn't preserve individual literals. This branch is also
          // hand-built, bypassing the normal RekeyError path, it omits `requestId`. See the
          // final report.
          404: errs({
            404: 'END_USER_NOT_FOUND: `endUserId` does not belong to this Application. Or ' + APP_WRITE_ERRORS[404],
          })[404],
          ...errs({
            400:
              'LICENSE_EXPIRES_AT_REQUIRED: a TIMED license is missing `expiresAt`; or ' +
              'LICENSE_SEATS_REQUIRED: a SEATS license is missing a valid `seatsAllowed`; or ' +
              'METADATA_TOO_LARGE: `metadata` exceeds the 16KB limit; or ' +
              'VALIDATION_ERROR: a field failed schema validation.',
            401: APP_WRITE_ERRORS[401],
            403: APP_WRITE_ERRORS[403],
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = z
        .object({
          endUserId: z.string().min(1),
          kind: z.enum(['PERPETUAL', 'TIMED', 'SEATS']),
          planId: z.string().optional(),
          expiresAt: z.string().datetime().optional(),
          updatesUntil: z.string().datetime().optional(),
          seatsAllowed: positiveBoundedInt().optional(),
          metadata: z.record(z.unknown()).optional(),
          emailKey: z.boolean().optional(),
        })
        .parse(req.body);
      if (body.metadata !== undefined) assertMetadataWithinLimit(body.metadata);
      // Confirm the EndUser belongs to this Application, otherwise we'd
      // accept arbitrary cross-app linking. (Service trusts the caller;
      // we enforce here.)
      const endUser = await prisma.endUser.findUnique({ where: { id: body.endUserId } });
      if (!endUser || endUser.applicationId !== id) {
        // Throw, never hand-build the envelope. A `reply.status(404).send({
        // success: false, error: {...} })` here skipped `rekeyErrorHandler`
        // entirely, so this was the one error response in the whole API with
        // no `requestId` field and no `X-Request-Id` header, the two things
        // a caller needs to get support to find the matching server log.
        throw new RekeyError({
          statusCode: 404,
          code: 'END_USER_NOT_FOUND',
          message: `EndUser "${body.endUserId}" not found in this Application.`,
          fix: 'Verify the user id and that they signed up under this Application.',
        });
      }
      let planName: string | undefined;
      if (body.planId !== undefined) {
        const plan = await prisma.plan.findUnique({ where: { id: body.planId }, select: { applicationId: true, name: true } });
        planName = plan?.name;
        if (!plan || plan.applicationId !== id) {
          throw new RekeyError({
            statusCode: 404,
            code: 'PLAN_NOT_FOUND',
            message: `Plan "${body.planId}" not found in this Application.`,
            fix: 'List plans with GET /api/v1/tenant/applications/:id/plans and send one of their ids, or leave `planId` out.',
          });
        }
      }
      const application = await applicationsService.get(id, { tenantId: req.tenantId! });
      const result = await licensesService.issue({
        application,
        endUser,
        kind: body.kind as LicenseKind,
        planId: body.planId,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
        updatesUntil: body.updatesUntil ? new Date(body.updatesUntil) : undefined,
        seatsAllowed: body.seatsAllowed,
        metadata: body.metadata,
      });
      const email = body.emailKey
        ? await emailLicenceKey(application, endUser.email, { planName: planName ?? application.name, licenseKey: result.rawKey }).catch(
            () => 'not_sent' as const,
          )
        : undefined;
      return reply.status(201).send({
        success: true,
        data: {
          license: result.license,
          rawKey: result.rawKey,
          ...(email !== undefined && { email }),
          warning:
            'Store this rawKey now. It is shown exactly once and cannot be recovered. The customer\'s software validates against POST /api/v1/licenses/verify.',
        },
      });
    },
  );

  app.delete(
    '/:id/licenses/:licenseId',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Revoke a license',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, licenseId: { type: 'string' } },
          required: ['id', 'licenseId'],
        },
        response: {
          200: ok(ref('License'), 'The revoked license. Idempotent, revoking an already-revoked license 200s unchanged.'),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'LICENSE_NOT_FOUND: no license with that id on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, licenseId } = z
        .object({ id: z.string().min(1), licenseId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const revoked = await licensesService.revoke(id, licenseId);
      return { success: true, data: revoked };
    },
  );

  app.patch(
    '/:id/licenses/:licenseId',
    {
      config: { access: { scope: 'billing:write' }, operatorToken: true },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }, { operatorPat: [] }],
        summary: 'Change when a license ends, how many computers it covers, or how long it gets updates',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'The key stays the same, so the customer\'s installed copy keeps working. `expiresAt` ' +
          'in the future brings an expired license back; `null` removes the end date (not on a ' +
          'TIMED license). `seatsAllowed` applies to a SEATS license. Lowering it below the ' +
          'computers in use removes nobody: new computers are refused until enough are removed.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, licenseId: { type: 'string' } },
          required: ['id', 'licenseId'],
        },
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            expiresAt: { type: 'string', format: 'date-time', nullable: true },
            seatsAllowed: { type: 'integer', minimum: 1, maximum: 100000 },
            updatesUntil: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              description: 'The last release date this licence may install. Null means every release.',
            },
          },
        },
        response: {
          200: ok(ref('License'), 'The license after the change.'),
          ...errs({
            400:
              'VALIDATION_ERROR: a field failed validation; or LICENSE_SEATS_NOT_APPLICABLE: ' +
              '`seatsAllowed` on a license that is not SEATS; or LICENSE_EXPIRES_AT_REQUIRED: ' +
              '`expiresAt: null` on a TIMED license.',
            ...APP_WRITE_ERRORS,
            404: 'LICENSE_NOT_FOUND: no license with that id on this Application.',
            409: 'LICENSE_REVOKED: a revoked license cannot be changed.',
          }),
        },
      },
    },
    async (req) => {
      const { id, licenseId } = z
        .object({ id: z.string().min(1), licenseId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = z
        .object({
          expiresAt: z.string().datetime().nullable().optional(),
          seatsAllowed: z.number().int().min(1).max(100_000).optional(),
          updatesUntil: z.string().datetime().nullable().optional(),
        })
        .strict()
        .refine((b) => b.expiresAt !== undefined || b.seatsAllowed !== undefined || b.updatesUntil !== undefined, {
          message: 'Send at least one of expiresAt, seatsAllowed and updatesUntil.',
        })
        .parse(req.body ?? {});
      const updated = await licensesService.update(id, licenseId, {
        ...(body.expiresAt !== undefined && { expiresAt: body.expiresAt === null ? null : new Date(body.expiresAt) }),
        ...(body.seatsAllowed !== undefined && { seatsAllowed: body.seatsAllowed }),
        ...(body.updatesUntil !== undefined && { updatesUntil: body.updatesUntil === null ? null : new Date(body.updatesUntil) }),
      });
      void recordSecurityEvent({
        type: 'app.license_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { licenseId, changed: Object.keys(body) },
      });
      return { success: true, data: updated };
    },
  );

  // ---------- Usage meters ----------

  app.get(
    '/:id/usage-meters',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Usage'],
        security: [{ tenantSession: [] }],
        summary: 'List usage meters',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('UsageMeter'), 'A page of usage meters.'),
          ...errs({ 400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [items, total] = await Promise.all([
        usageService.listMeters(id, { take, skip }),
        usageService.countMeters(id),
      ]);
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.post(
    '/:id/usage-meters',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Usage'],
        security: [{ tenantSession: [] }],
        summary: 'Create a usage meter',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        body: {
          type: 'object',
          required: ['slug', 'name', 'unit'],
          properties: {
            slug: { type: 'string', minLength: 1, maxLength: 40 },
            name: { type: 'string', minLength: 1, maxLength: 120 },
            unit: { type: 'string', minLength: 1, maxLength: 40 },
            creditsPerUnit: { type: 'integer', minimum: 0, maximum: 2147483647 },
          },
        },
        response: {
          201: ok(ref('UsageMeter'), 'The created usage meter.'),
          ...errs({
            400: 'USAGE_METER_SLUG_INVALID: the slug is not lowercase alphanumerics + - / _; or VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
            409: 'USAGE_METER_SLUG_TAKEN: another meter on this Application already uses that slug.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = z
        .object({
          slug: z.string().min(1).max(40),
          name: z.string().min(1).max(120),
          unit: z.string().min(1).max(40),
          // Declared in the JSON schema; without it here zod strips the field
          // and the create reports success having stored nothing.
          creditsPerUnit: z.number().int().min(0).max(2_147_483_647).optional(),
        })
        .parse(req.body);
      const meter = await usageService.createMeter({ applicationId: id, ...body });
      return reply.status(201).send({ success: true, data: meter });
    },
  );

  app.patch(
    '/:id/usage-meters/:slug',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Usage'],
        security: [{ tenantSession: [] }],
        summary: 'Toggle a usage meter active/inactive',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          '`active` is the ONLY editable field, and it is required. A meter\'s `slug`, ' +
          '`name` and `unit` are fixed at creation, sending them is a 400, not a silent ' +
          'no-op. Delete and recreate the meter to change them.',
        // This body was undeclared, so `/docs/json` published the operation with
        // no requestBody at all while `active` was in fact mandatory, there was
        // no documented way to discover the shape. (Landed on main in #326; this
        // branch had found the same omission independently.)
        body: {
          type: 'object',
          // Neither is required alone; the handler refuses a body that sets
          // neither. `required: ['active']` here rejected a price-only PATCH
          // before the handler was reached.
          properties: {
            active: { type: 'boolean' },
            // null clears the price, returning the meter to counting only.
            creditsPerUnit: { type: 'integer', nullable: true, minimum: 0, maximum: 2147483647 },
          },
        },
        response: {
          200: ok(ref('UsageMeter'), 'The meter, with `active` and/or `creditsPerUnit` updated.'),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'USAGE_METER_NOT_FOUND: no meter with that slug on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, slug } = z
        .object({ id: z.string().min(1), slug: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, id, 'write');
      // `.strict()`. This route is `setActive` and nothing else, but it used to
      // accept `{"name":"RENAMED","unit":"widget","active":true}`, apply only
      // `active`, and answer 200 echoing the PRE-EDIT row, so the response the
      // caller got back was itself the evidence that nothing happened, and read
      // as if it had. Worse than the auth-config case: `name` and `unit` are the
      // object's OWN fields, not unrecognised ones.
      //
      // Rejecting rather than implementing rename is deliberate. `slug` is what
      // `Plan.meterSlug` binds against, and `unit` is the label every usage
      // record ALREADY WRITTEN was measured in, retitling a meter silently
      // relabels history. That is a product decision, not something to smuggle
      // into an endpoint whose summary is "toggle"; see decisions.md.
      // Still `.strict()`: an unknown key is a caller bug, not something to
      // ignore. Both fields optional, at least one required, a PATCH that
      // says nothing is a mistake worth naming.
      const body = z
        .object({
          active: z.boolean().optional(),
          creditsPerUnit: z.number().int().min(0).nullable().optional(),
        })
        .strict()
        .refine((b) => b.active !== undefined || b.creditsPerUnit !== undefined, {
          message: 'Provide `active`, `creditsPerUnit`, or both.',
        })
        .parse(req.body ?? {});

      let meter;
      if (body.creditsPerUnit !== undefined) {
        meter = await usageService.setPrice(id, slug, body.creditsPerUnit);
      }
      if (body.active !== undefined) {
        meter = await usageService.setActive(id, slug, body.active);
      }
      return { success: true, data: meter };
    },
  );

  app.delete(
    '/:id/usage-meters/:slug',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Usage'],
        security: [{ tenantSession: [] }],
        summary: 'Permanently delete a usage meter (cascades to records)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        response: {
          200: ok(
            { type: 'object', properties: { removed: { type: 'boolean', enum: [true] } }, required: ['removed'] },
            'Confirmation. The meter and its usage records were deleted.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'USAGE_METER_NOT_FOUND: no meter with that slug on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, slug } = z
        .object({ id: z.string().min(1), slug: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, id, 'write');
      await usageService.remove(id, slug);
      return { success: true, data: { removed: true } };
    },
  );

  // ---------- Organizations (end-user teams) ----------
  //
  // Read + moderation surface over the end-user Organization model. End-users
  // create/manage their own orgs through /api/v1/users/me/organizations (the
  // SDK); these operator routes give the panel visibility and a delete for
  // cleanup. Not gated by authConfig.organizationsEnabled, operators can
  // still inspect orgs created before the feature was toggled off.

  app.get(
    '/:id/organizations',
    {
      config: { access: { scope: 'organizations:read' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'List end-user organizations in this Application',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                slug: { type: 'string' },
                metadata: { type: 'object', nullable: true, additionalProperties: true },
                memberCount: { type: 'integer' },
                pendingInvitationCount: { type: 'integer' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'name', 'slug', 'memberCount', 'pendingInvitationCount', 'createdAt', 'updatedAt'],
            },
            'A page of end-user organizations.',
          ),
          ...errs({ 400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.', ...APP_READ_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [rows, total] = await Promise.all([
        organizationsService.adminList({ applicationId: id, take, skip }),
        organizationsService.adminCount({ applicationId: id }),
      ]);
      return {
        success: true,
        data: paged(
          rows.map((o) => ({
            id: o.id,
            name: o.name,
            slug: o.slug,
            metadata: o.metadata ?? null,
            memberCount: o.memberCount,
            pendingInvitationCount: o.pendingInvitationCount,
            createdAt: o.createdAt.toISOString(),
            updatedAt: o.updatedAt.toISOString(),
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.get(
    '/:id/organizations/:orgId',
    {
      config: { access: { scope: 'organizations:read' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Get one organization with its members + pending invitations',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' } },
          required: ['id', 'orgId'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                organization: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    slug: { type: 'string' },
                    metadata: { type: 'object', nullable: true, additionalProperties: true },
                    createdAt: { type: 'string', format: 'date-time' },
                    updatedAt: { type: 'string', format: 'date-time' },
                  },
                  required: ['id', 'name', 'slug', 'createdAt', 'updatedAt'],
                },
                members: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      endUserId: { type: 'string' },
                      email: { type: 'string', format: 'email' },
                      role: { type: 'string' },
                      baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                      createdAt: { type: 'string', format: 'date-time' },
                    },
                    required: ['id', 'endUserId', 'email', 'role', 'baseRole', 'createdAt'],
                  },
                },
                invitations: {
                  type: 'array',
                  description: 'Pending (unaccepted, unrevoked) invitations.',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      email: { type: 'string', format: 'email' },
                      role: { type: 'string' },
                      expiresAt: { type: 'string', format: 'date-time' },
                      createdAt: { type: 'string', format: 'date-time' },
                    },
                    required: ['id', 'email', 'role', 'expiresAt', 'createdAt'],
                  },
                },
              },
              required: ['organization', 'members', 'invitations'],
            },
            'The organization plus its members and pending invitations.',
          ),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'ORGANIZATION_NOT_FOUND: no organization with that id on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), orgId: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      const r = await organizationsService.adminGet({
        applicationId: params.id,
        organizationId: params.orgId,
      });
      return {
        success: true,
        data: {
          organization: {
            id: r.organization.id,
            name: r.organization.name,
            slug: r.organization.slug,
            metadata: r.organization.metadata ?? null,
            createdAt: r.organization.createdAt.toISOString(),
            updatedAt: r.organization.updatedAt.toISOString(),
          },
          members: r.members.map((m) => ({
            id: m.id,
            endUserId: m.endUserId,
            email: m.email,
            role: m.role,
            baseRole: m.baseRole,
            createdAt: m.createdAt.toISOString(),
          })),
          invitations: r.invitations.map((i) => ({
            id: i.id,
            email: i.email,
            role: i.role,
            expiresAt: i.expiresAt.toISOString(),
            createdAt: i.createdAt.toISOString(),
          })),
        },
      };
    },
  );

  app.delete(
    '/:id/organizations/:orgId',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Delete an organization (cascades to memberships + invitations)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' } },
          required: ['id', 'orgId'],
        },
        response: {
          200: ok(
            { type: 'object', properties: { deleted: { type: 'boolean', enum: [true] } }, required: ['deleted'] },
            'Confirmation.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'ORGANIZATION_NOT_FOUND: no organization with that id on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), orgId: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const data = await organizationsService.adminDelete({
        applicationId: params.id,
        organizationId: params.orgId,
      });
      return { success: true, data };
    },
  );

  // Operator-driven org management (create + member CRUD). End-users still
  // self-serve via the SDK; these let an operator provision/curate orgs and
  // memberships directly. No org role-hierarchy check, the operator is the
  // app administrator.

  app.post(
    '/:id/organizations',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Create an organization (optionally seed an initial OWNER)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['name', 'slug'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            slug: { type: 'string', minLength: 1, maxLength: 40 },
            metadata: { type: 'object', additionalProperties: true },
            ownerEndUserId: { type: 'string', minLength: 1 },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                slug: { type: 'string' },
                metadata: { type: 'object', nullable: true, additionalProperties: true },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'name', 'slug', 'createdAt', 'updatedAt'],
            },
            'The created organization.',
          ),
          ...errs({
            400: 'ORGANIZATION_SLUG_INVALID: the slug is not 1-40 chars of [a-z0-9-]; or VALIDATION_ERROR: a field failed schema validation.',
            ...APP_WRITE_ERRORS,
            404: 'END_USER_NOT_FOUND: `ownerEndUserId` does not belong to this Application.',
            409: 'ORGANIZATION_SLUG_TAKEN: another organization on this Application already uses that slug.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = z
        .object({
          name: z.string().min(1).max(120),
          slug: z.string().min(1).max(40),
          metadata: z.record(z.unknown()).optional(),
          ownerEndUserId: z.string().min(1).optional(),
        })
        .parse(req.body);
      const org = await organizationsService.adminCreate({
        applicationId: id,
        name: body.name,
        slug: body.slug,
        ...(body.metadata !== undefined && { metadata: body.metadata }),
        ...(body.ownerEndUserId !== undefined && { ownerEndUserId: body.ownerEndUserId }),
      });
      return reply.status(201).send({
        success: true,
        data: {
          id: org.id,
          name: org.name,
          slug: org.slug,
          metadata: org.metadata ?? null,
          createdAt: org.createdAt.toISOString(),
          updatedAt: org.updatedAt.toISOString(),
        },
      });
    },
  );

  app.patch(
    '/:id/organizations/:orgId',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Update an organization (name / metadata)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' } },
          required: ['id', 'orgId'],
        },
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            metadata: { type: 'object', additionalProperties: true },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                slug: { type: 'string' },
                metadata: { type: 'object', nullable: true, additionalProperties: true },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'name', 'slug', 'createdAt', 'updatedAt'],
            },
            'The patched organization.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'ORGANIZATION_NOT_FOUND: no organization with that id on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), orgId: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const body = z
        .object({
          name: z.string().min(1).max(120).optional(),
          metadata: z.record(z.unknown()).optional(),
        })
        .parse(req.body);
      const org = await organizationsService.adminUpdate({
        applicationId: params.id,
        organizationId: params.orgId,
        ...(body.name !== undefined && { name: body.name }),
        ...(body.metadata !== undefined && { metadata: body.metadata }),
      });
      return {
        success: true,
        data: {
          id: org.id,
          name: org.name,
          slug: org.slug,
          metadata: org.metadata ?? null,
          createdAt: org.createdAt.toISOString(),
          updatedAt: org.updatedAt.toISOString(),
        },
      };
    },
  );

  app.post(
    '/:id/organizations/:orgId/members',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Add an existing end-user to an organization with a role',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' } },
          required: ['id', 'orgId'],
        },
        body: {
          type: 'object',
          required: ['endUserId'],
          properties: {
            endUserId: { type: 'string', minLength: 1 },
            // A catalog NAME, not a tier. This was left as the old 3-value enum
            // when organization roles became a catalog, which made the handler's
            // own widened parse unreachable: Ajv rejected `content-manager` at
            // the route boundary, so the operator surface could not assign any
            // custom role while the end-user surface could.
            role: { type: 'string', minLength: 1, maxLength: 40 },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                organizationId: { type: 'string' },
                endUserId: { type: 'string' },
                email: { type: 'string', format: 'email' },
                role: { type: 'string' },
                baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: [
                'id',
                'organizationId',
                'endUserId',
                'email',
                'role',
                'baseRole',
                'createdAt',
              ],
            },
            'The created membership.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404:
              'ORGANIZATION_NOT_FOUND: no organization with that id on this Application; or ' +
              'END_USER_NOT_FOUND: `endUserId` does not belong to this Application.',
            409: 'ORGANIZATION_ALREADY_MEMBER: that end-user is already a member of this organization.',
          }),
        },
      },
    },
    async (req, reply) => {
      const params = z.object({ id: z.string().min(1), orgId: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const body = z
        // A catalog NAME, not a fixed tier. Existence is checked by the service
        // (400 ORGANIZATION_ROLE_UNKNOWN). Operator authority skips the role
        // hierarchy, not the catalog.
        .object({ endUserId: z.string().min(1), role: z.string().min(1).max(40).optional() })
        .parse(req.body);
      const m = await organizationsService.adminAddMember({
        applicationId: params.id,
        organizationId: params.orgId,
        endUserId: body.endUserId,
        ...(body.role !== undefined && { role: body.role }),
        actor: { tenantUserId: req.tenantUser!.id, tenantId: req.tenantId!, ...requestContext(req) },
      });
      return reply.status(201).send({
        success: true,
        data: {
          id: m.id,
          organizationId: m.organizationId,
          endUserId: m.endUserId,
          email: m.email,
          role: m.role,
          baseRole: m.baseRole,
          createdAt: m.createdAt.toISOString(),
        },
      });
    },
  );

  app.patch(
    '/:id/organizations/:orgId/members/:euid',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: "Change an organization member's role",
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'orgId', 'euid'],
        },
        body: {
          type: 'object',
          required: ['role'],
          properties: { role: { type: 'string', minLength: 1, maxLength: 40 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                organizationId: { type: 'string' },
                endUserId: { type: 'string' },
                role: { type: 'string' },
                baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                createdAt: { type: 'string', format: 'date-time' },
              },
              required: ['id', 'organizationId', 'endUserId', 'role', 'baseRole', 'createdAt'],
            },
            'The membership, with `role` updated.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404:
              'ORGANIZATION_NOT_FOUND: no organization with that id on this Application; or ' +
              'ORGANIZATION_MEMBER_NOT_FOUND: that end-user is not a member of this organization.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), orgId: z.string().min(1), euid: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const body = z.object({ role: z.string().min(1).max(40) }).parse(req.body);
      const m = await organizationsService.adminSetMemberRole({
        applicationId: params.id,
        organizationId: params.orgId,
        endUserId: params.euid,
        role: body.role,
        actor: { tenantUserId: req.tenantUser!.id, tenantId: req.tenantId!, ...requestContext(req) },
      });
      return {
        success: true,
        data: {
          id: m.id,
          organizationId: m.organizationId,
          endUserId: m.endUserId,
          role: m.role,
          baseRole: m.baseRole,
          createdAt: m.createdAt.toISOString(),
        },
      };
    },
  );

  app.delete(
    '/:id/organizations/:orgId/members/:euid',
    {
      config: { access: { scope: 'organizations:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Remove an end-user from an organization',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' }, euid: { type: 'string' } },
          required: ['id', 'orgId', 'euid'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                removed: { type: 'boolean', description: 'False when the end-user was already not a member (idempotent).' },
              },
              required: ['removed'],
            },
            'Confirmation.',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404: 'ORGANIZATION_NOT_FOUND: no organization with that id on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), orgId: z.string().min(1), euid: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      const data = await organizationsService.adminRemoveMember({
        applicationId: params.id,
        organizationId: params.orgId,
        endUserId: params.euid,
      });
      return { success: true, data };
    },
  );

  // Org billing (owner+beneficiary): the org's entitlements + shared credit
  // pool + the subscriptions whose beneficiary is this org.
  app.get(
    '/:id/organizations/:orgId/billing',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Org billing summary: entitlements, shared credit pool, beneficiary subscriptions',
        description:
          'Requires **read** access to this Application, OWNER/ADMIN, or a MEMBER holding ' +
          'any grant on it. A MEMBER with no grant on this Application gets 404.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, orgId: { type: 'string' } },
          required: ['id', 'orgId'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                creditBalance: { type: 'integer' },
                features: {
                  type: 'object',
                  description: 'Resolved FEATURE entitlements as key → typed value.',
                  additionalProperties: true,
                },
                entitlements: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      kind: { type: 'string', enum: ['FEATURE', 'CREDIT', 'LICENSE', 'USAGE'] },
                      key: { type: 'string' },
                      valueType: { type: 'string', enum: ['BOOL', 'INT', 'STRING'], nullable: true },
                      value: { type: 'string', nullable: true },
                      quantity: { type: 'integer', nullable: true },
                      licenseKind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'], nullable: true },
                      rollover: { type: 'boolean' },
                    },
                    required: ['kind', 'key', 'rollover'],
                  },
                },
                subscriptions: {
                  type: 'array',
                  description: 'Most recent 100 subscriptions whose beneficiary is this org.',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      planSlug: { type: 'string' },
                      planName: { type: 'string' },
                      status: { type: 'string', enum: ['PENDING', 'ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED'] },
                      ownerEndUserId: { type: 'string' },
                      currentPeriodEnd: { type: 'string', format: 'date-time', nullable: true },
                    },
                    required: ['id', 'planSlug', 'planName', 'status', 'ownerEndUserId'],
                  },
                },
                licenses: {
                  type: 'array',
                  description: 'Org-pooled licenses (most recent 100).',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      kind: { type: 'string', enum: ['PERPETUAL', 'TIMED', 'SEATS'] },
                      status: { type: 'string' },
                      keyPrefix: { type: 'string' },
                      seatsAllowed: { type: 'integer', nullable: true },
                      ownerEndUserId: { type: 'string', nullable: true },
                      expiresAt: { type: 'string', format: 'date-time', nullable: true },
                    },
                    required: ['id', 'kind', 'status', 'keyPrefix'],
                  },
                },
              },
              required: ['creditBalance', 'features', 'entitlements', 'subscriptions', 'licenses'],
            },
            "The org's resolved entitlements, shared credit pool, and beneficiary subscriptions/licenses.",
          ),
          ...errs({
            ...APP_READ_ERRORS,
            404: 'ORGANIZATION_NOT_FOUND: no organization with that id on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const params = z.object({ id: z.string().min(1), orgId: z.string().min(1) }).parse(req.params);
      await ensureAppAccess(req, params.id, 'read');
      await organizationsService.adminLoadOrThrow({ applicationId: params.id, organizationId: params.orgId });
      const resolved = await entitlementsService.resolveForOrg(params.id, params.orgId);
      const [subs, licenses] = await Promise.all([
        prisma.subscription.findMany({
          where: { applicationId: params.id, beneficiaryOrgId: params.orgId },
          include: { plan: { select: { slug: true, name: true } } },
          orderBy: { createdAt: 'desc' },
          take: 100,
        }),
        licensesService.listForOrganization(params.id, params.orgId),
      ]);
      return {
        success: true,
        data: {
          creditBalance: resolved.creditBalance,
          features: resolved.features,
          entitlements: resolved.entitlements,
          subscriptions: subs.map((s) => ({
            id: s.id,
            planSlug: s.plan.slug,
            planName: s.plan.name,
            status: s.status,
            ownerEndUserId: s.endUserId,
            currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
          })),
          // Seats pooled to the org (shared by the team's machines).
          licenses: licenses.map((l) => ({
            id: l.id,
            kind: l.kind,
            status: l.status,
            keyPrefix: l.keyPrefix,
            seatsAllowed: l.seatsAllowed,
            ownerEndUserId: l.endUserId,
            expiresAt: l.expiresAt?.toISOString() ?? null,
          })),
        },
      };
    },
  );

  // Deliver an org-pooled license key (owner+beneficiary).
  //
  // A license provisioned for an org beneficiary (entitlements.service
  // `provision`) is stored hash-only, the raw key auto-issued at provision
  // time is discarded and, by design, can never be read back. That left the
  // org's seats provisionable but unusable: nobody could obtain a key to call
  // POST /api/v1/licenses/verify. This route mints a FRESH key for the existing
  // pooled license row and returns it ONCE (same hash-only posture as issuance
  // + API keys). Operator-gated: tenant session + `ensureAppAccess(…, 'write')`,
  // so OWNER/ADMIN or a MEMBER holding an APP_ADMIN grant on this Application,
  // there is no extra `requireTenantRole` here. It does not add any
  // end-user-facing reveal surface. Rotating invalidates any prior
  // activations; `activationsReset` lets the operator warn the team if a key
  // was already in circulation (normally 0, the original was never delivered).
  app.post(
    '/:id/organizations/:orgId/licenses/:licenseId/rotate-key',
    {
      config: { access: { scope: 'billing:write' } },
      schema: {
        tags: ['Tenant · Organizations'],
        security: [{ tenantSession: [] }],
        summary: 'Mint + reveal the raw key for an org-pooled license (shown once)',
        description:
          'Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with an ' +
          '`APP_ADMIN` grant on it.\n\n' +
          'Org-pooled license keys are issued during provisioning and stored hash-only, so the ' +
          'raw key is never readable afterwards. This mints a NEW key for the existing pooled ' +
          'license and returns it in `data.rawKey`, show ONCE. Use it to hand the org its key ' +
          'so the team can validate via POST /api/v1/licenses/verify. Rotating resets the key ' +
          'hash and clears existing activations (`data.activationsReset`).',
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            orgId: { type: 'string' },
            licenseId: { type: 'string' },
          },
          required: ['id', 'orgId', 'licenseId'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                license: ref('License'),
                rawKey: { type: 'string', description: 'Shown exactly once, store it now.' },
                activationsReset: { type: 'integer', description: 'Prior activations invalidated by the rotation.' },
                warning: { type: 'string' },
              },
              required: ['license', 'rawKey', 'activationsReset', 'warning'],
            },
            'The rotated org-pooled license plus its fresh raw key (shown once).',
          ),
          ...errs({
            ...APP_WRITE_ERRORS,
            404:
              'ORGANIZATION_NOT_FOUND: no organization with that id on this Application; or ' +
              'LICENSE_NOT_FOUND: no such license pooled to this organization.',
            409: 'LICENSE_REVOKED: cannot rotate the key of a revoked license.',
          }),
        },
      },
    },
    async (req) => {
      const params = z
        .object({ id: z.string().min(1), orgId: z.string().min(1), licenseId: z.string().min(1) })
        .parse(req.params);
      await ensureAppAccess(req, params.id, 'write');
      await organizationsService.adminLoadOrThrow({ applicationId: params.id, organizationId: params.orgId });
      const result = await licensesService.rotateKeyForOrganization(
        params.id,
        params.orgId,
        params.licenseId,
      );
      void recordSecurityEvent({
        type: 'license.org_key_rotated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: params.id,
        ...requestContext(req),
        metadata: {
          organizationId: params.orgId,
          licenseId: params.licenseId,
          activationsReset: result.activationsReset,
        },
      });
      return {
        success: true,
        data: {
          license: result.license,
          rawKey: result.rawKey,
          activationsReset: result.activationsReset,
          warning:
            'Store this rawKey now. It is shown exactly once and cannot be recovered. Hand it to ' +
            "the organization; the team's machines validate against POST /api/v1/licenses/verify.",
        },
      };
    },
  );
}
