import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { paymentUpdateLink } from './payment-update-link.js';
import { resumeCurrentSubscription } from './subscription-resume.js';
import { planChangeRoutes } from './plan-change/plan-change.routes.js';
import { billingService } from './billing.service.js';
import { subscriptionGrantsService } from './grant.service.js';
import { requireApiKey, requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { billingCredentialsService, type BillingProviderName } from './credentials.service.js';
import { costsNothing } from './free-plan.js';
import { WITH_DEFAULT_PRICE, withDefaultPrice } from '../plans/default-price.js';
import { reportingCurrency } from './reporting-currency.js';
import { pickProvider } from './providers/index.js';
import { COUNTRY_INPUT, resolveBuyerCountry } from './buyer-country.js';
import { getModule, providerNameSchema } from './providers/registry.js';
import {
  NULLABLE_SUBSCRIPTION_SCHEMA,
  RESOLVED_ENTITLEMENTS_SCHEMA,
  billingSubjectOrganization,
  readCurrentSubscription,
  toSelfSubscription,
} from './session-reads.js';
import { entitlementsService } from './entitlements.service.js';
import { serializePlans, toPriceFallbackDto, toResolvedPriceDto } from '../plans/plan-dto.js';
import { resolveTrialEligibility, trialSubjectKey, type TrialProvider } from './trial-eligibility.service.js';
import { loadCheckoutPreviewRows, planProviders, previewCheckoutProvider } from './checkout-preview.js';
import { isOneTimePlan } from './plan-kind.js';
import { RekeyError } from '../../lib/error.js';
import { prisma } from '../../lib/prisma.js';
import {
  BillingConfigSchema,
  CANCEL_FEEDBACK_MAX,
  CANCEL_REASONS,
  type CheckoutFellBackWarning,
  type CheckoutReadinessCheck,
  type CheckoutWarning,
} from '@rekey.dev/shared-types';
import { getRedis } from '../../lib/redis.js';
import { attributedAuthClientIp } from '../../lib/rate-limit.js';
import { admitCheckout, releaseCheckout } from './checkout/creation-limit.js';
import { organizationsService } from '../organizations/organizations.service.js';
import { ok, okPage, errs, ref } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { checkReturnUrls } from './checkout-return-url.js';
import { reportUnregisteredReturnUrls } from './checkout/return-url-report.js';
import { guestCheckoutRoutes } from './checkout/guest-checkout.routes.js';

/**
 * The auth/gate failure modes shared by every route behind
 * `requirePublishableOrSecretKey` + `requireBillingEnabled` +
 * `requireScope('billing:read')`. Order matches the onRequest chain: key
 * resolution, then the billing gate, then the scope check.
 */
const READ_GATE_ERRORS = {
  401:
    'API_KEY_MISSING / API_KEY_INVALID: the Authorization header is missing, or the secret key ' +
    'is malformed, unknown, revoked, or expired; or PUBLISHABLE_KEY_INVALID: the publishable ' +
    'key is unknown or its rotation grace window has ended.',
  403:
    "IP_NOT_ALLOWED: caller IP outside the secret key's allowlist; or ORIGIN_NOT_ALLOWED: the " +
    "request Origin is outside the publishable key's CORS allowlist; or BILLING_DISABLED: " +
    'billing is not enabled for this application; or API_KEY_SCOPE_INSUFFICIENT: the secret ' +
    'key lacks the `billing:read` scope (a publishable request is pre-authorized for this route).',
  429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
} as const;

/** Same chain, `billing:write` instead. */
const WRITE_GATE_ERRORS = {
  401: READ_GATE_ERRORS[401],
  403: READ_GATE_ERRORS[403].replace('billing:read', 'billing:write'),
  429: READ_GATE_ERRORS[429],
} as const;

/** READ_GATE_ERRORS plus the failure modes of `requireUserSession`, which runs last. */
const USER_READ_GATE_ERRORS = {
  401:
    READ_GATE_ERRORS[401] +
    ' USER_TOKEN_MISSING: no X-Rekey-User-Token header; USER_TOKEN_INVALID: the user token ' +
    'is invalid, expired, or signed with a different secret; USER_TOKEN_WRONG_APPLICATION: ' +
    'the token was issued for a different Application; IMPERSONATION_SESSION_ENDED: the ' +
    'impersonation session behind this token has ended.',
  403: READ_GATE_ERRORS[403],
  429: READ_GATE_ERRORS[429],
} as const;

/** WRITE_GATE_ERRORS plus the same `requireUserSession` failure modes. */
const USER_WRITE_GATE_ERRORS = {
  401: USER_READ_GATE_ERRORS[401],
  403: WRITE_GATE_ERRORS[403],
  429: READ_GATE_ERRORS[429],
} as const;

const CheckoutBody = z.object({
  planSlug: z.string().min(1).max(40),
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  couponCode: z.string().min(1).max(40).optional(),
  // Registry-derived (P4): adding a provider module extends checkout's
  // accepted values without touching this file.
  provider: providerNameSchema.optional(),
  country: z.string().regex(COUNTRY_INPUT).optional(),
  currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  onUnavailableCurrency: z.enum(['fallback', 'refuse']).optional(),
  /** Buy for an org (owner+beneficiary). Caller must be OWNER/ADMIN of it. */
  organizationId: z.string().min(1).optional(),
  /**
   * Proceed at full price for a buyer who has already used their free trial.
   * A per-request acknowledgement from the call site that rendered the price.
   */
  allowWithoutTrial: z.boolean().optional(),
  mode: z.enum(['redirect', 'embedded']).optional(),
});

/**
 * An EMBEDDED checkout served on the provider's page because a readiness
 * check failed. The security event is what the panel's fallback count reads.
 */
function reportEmbeddedFallback(
  req: FastifyRequest,
  failed: CheckoutReadinessCheck,
  context: { provider: string; paymentMode: string; checkoutSessionId: string },
): CheckoutFellBackWarning {
  const app = req.application!;
  req.log.warn(
    { applicationId: app.id, check: failed.id, ...context, code: 'CHECKOUT_EMBEDDED_FELL_BACK' },
    'Rekey checkout page unavailable for this checkout, served on the provider page',
  );
  void recordSecurityEvent({
    type: 'app.checkout_embedded_fallback',
    actorType: 'end_user',
    actorId: req.endUser!.id,
    tenantId: app.tenantId,
    applicationId: app.id,
    ...requestContext(req),
    metadata: { check: failed.id, message: failed.message, fix: failed.fix, ...context },
  });
  // The check's own message and fix stay in the audit log above: this warning
  // can reach a browser, and they name internal URLs, plan slugs and dates.
  return {
    code: 'CHECKOUT_EMBEDDED_FELL_BACK',
    check: failed.id,
    message: "The Rekey checkout page could not take this checkout, so `url` is the provider's page.",
    fix: `The Application's operator can see why ("${failed.id}") in Panel → your product → Settings → Billing setup → Checkout page.`,
  };
}

/**
 * BILLING_PROVIDER_INBOUND_ONLY worded for trial eligibility: the question is
 * whether a trial can start here, not whether a checkout can be hosted.
 */
function inboundOnlyForTrials(applicationId: string, cause: RekeyError): RekeyError {
  const provider = String(cause.details?.provider ?? 'external');
  return new RekeyError({
    statusCode: cause.statusCode,
    code: cause.code,
    message: `Provider "${provider}" only receives events from an external billing system, so no trial can be started through Rekey for this Application and there is no trial eligibility to report.`,
    fix: `Trials run by the external billing system are recorded when it posts subscription.activated with \`trialEndsAt\`, and judged by the same one-per-buyer rule. To offer trials through Rekey, connect a hosted payment provider in Panel → your product → Settings → Billing setup → Providers (/applications/${applicationId}/billing/providers).`,
  });
}

/** `POST /billing/subscribe` adds whether THIS call activated the free tier. */
const FREE_TIER_ACTIVATED = {
  type: 'object',
  properties: {
    activated: {
      type: 'boolean',
      description: 'True when this call activated the free tier (201), false when it was already on it (200).',
    },
  },
  required: ['activated'],
};

const EntitlementsQuery = z.object({ organizationId: z.string().min(1).optional() });

const PlansQuery = z.object({ country: z.string().regex(COUNTRY_INPUT).optional() });

/**
 * The signed-in buyer when the request carries their token, so the catalogue
 * can price for the currency they already pay in. A pricing page needs no
 * token, so its absence is not an error; a token that is present and invalid
 * is refused as it is everywhere else.
 */
async function optionalEndUserId(req: FastifyRequest, reply: FastifyReply): Promise<string | undefined> {
  if (typeof req.headers['x-rekey-user-token'] !== 'string') return undefined;
  try {
    await requireUserSession(req, reply);
  } catch (err) {
    // An unenrolled user under `mfa: required` reads public data as a visitor would.
    if (err instanceof RekeyError && err.code === 'MFA_ENROLLMENT_REQUIRED') {
      delete req.endUser;
      return undefined;
    }
    throw err;
  }
  return req.endUser?.id;
}

/** Entitlement keys are at most 80 characters (the plan entitlement PUT). */
const FeatureParam = z.object({ key: z.string().min(1).max(80) });
const FEATURE_PARAM_SCHEMA = {
  type: 'object',
  required: ['key'],
  properties: { key: { type: 'string', minLength: 1, maxLength: 80, description: 'The feature key.' } },
} as const;

/** The secret-key routes that name an end-user: 404 unless it is in the key's Application. */
async function namedEndUser(applicationId: string, endUserId: string): Promise<{ id: string }> {
  const endUser = await prisma.endUser.findUnique({
    where: { id: endUserId },
    select: { id: true, applicationId: true },
  });
  if (!endUser || endUser.applicationId !== applicationId) {
    throw new RekeyError({
      statusCode: 404,
      code: 'END_USER_NOT_FOUND',
      message: `End-user "${endUserId}" not found in this Application.`,
      fix: 'Confirm the id belongs to the Application this secret key represents.',
    });
  }
  return endUser;
}

const TrialEligibilityQuery = z.object({
  organizationId: z.string().min(1).optional(),
  planSlug: z.string().min(1).max(40).optional(),
  country: z.string().regex(COUNTRY_INPUT).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

const SubscriptionQuery = z.object({
  organizationId: z.string().min(1).optional(),
  /**
   * Deliberately not `z.coerce.boolean()` (which the two `includeInactive`
   * query params use): coercion is JS truthiness, so a raw `?includeEnded=false`
   * that reached zod without ajv having narrowed it would parse as TRUE. A flag
   * whose "off" spelling switches it on is worse than no flag. Booleans arrive
   * here already coerced by the querystring schema below; the string arm is the
   * belt to that braces.
   */
  includeEnded: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((v) => v === true || v === 'true'),
});

const PaymentsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

const PaymentUpdateBody = z
  .object({
    subscriptionId: z.string().min(1).max(64).optional(),
    organizationId: z.string().min(1).optional(),
    returnUrl: z.string().min(1).max(2048).optional(),
  })
  .default({});

const ResumeBody = z.object({
  organizationId: z.string().min(1).optional(),
  subscriptionId: z.string().min(1).max(64).optional(),
});

const CancelBody = z
  .object({
    atPeriodEnd: z.boolean().optional(),
    organizationId: z.string().min(1).optional(),
    subscriptionId: z.string().min(1).max(64).optional(),
    reason: z.enum(CANCEL_REASONS).optional(),
    feedback: z.string().trim().min(1).max(CANCEL_FEEDBACK_MAX).optional(),
  })
  .refine((b) => b.feedback === undefined || b.reason !== undefined, {
    message: 'Send `reason` with `feedback`; use `other` when none fits.',
    path: ['feedback'],
  })
  .default({});

/** Public billing surface, Application API key auth, optionally + user session. */
export async function billingRoutes(app: FastifyInstance): Promise<void> {
  // GET /plans is application-scope only (no user session needed,
  // pricing pages are public). Subscription + checkout require a user.
  app.get(
    '/plans',
    {
      // Public catalogue, a pricing page in a browser-only app must reach this
      // with no backend, so it accepts the publishable key (or a secret key).
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read')],
      schema: {
        tags: ['Public · Billing'],
        summary: 'List active plans for the calling application',
        description:
          'Returns the public plan catalogue. End-users typically reach this via your pricing page. ' +
          'Each plan carries `checkout.ready`: false when a buyer sent to checkout for it would be ' +
          'refused by a provider they could be routed to (no provider connected, the plan was ' +
          'never registered with one, or it offers a trial a provider cannot express), so a ' +
          'pricing page can hide it. It is also false, for a signed-in buyer only, when the provider ' +
          'they pay through can no longer charge the currency they pay in: `price` is then the price ' +
          'they are bound to, and their checkout is refused with BILLING_CURRENCY_CONFLICT. Only the ' +
          'boolean: the operator plan list names the provider and the repair. It describes checkout ' +
          'only; a free default plan applies without one.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        querystring: {
          type: 'object',
          properties: {
            ...paginationJsonSchema,
            country: {
              type: 'string',
              description:
                "The buyer's ISO 3166-1 alpha-2 country, from a server caller. Each plan's `price` is the one " +
                'checkout would charge a buyer there. A browser caller is placed by the CDN instead.',
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                items: { type: 'array', items: ref('PublicPlan'), description: 'The rows of this page.' },
                page: ref('PageMeta'),
                defaultPlanSlug: {
                  type: 'string',
                  nullable: true,
                  description:
                    "The Application's free default plan, the one POST /billing/subscribe activates; " +
                    'null when it has none. Offer a no-checkout start on that plan only.',
                },
              },
              required: ['items', 'page', 'defaultPlanSlug'],
            },
            'A page of active plans for the calling application, and which one is the free default.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...READ_GATE_ERRORS,
          }),
        },
      },
    },
    async (req, reply) => {
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [plans, total] = await Promise.all([
        billingService.listActivePlans(req.application!, { take, skip }),
        billingService.countActivePlans(req.application!),
      ]);
      const { country } = PlansQuery.parse(req.query);
      const billingConfig = BillingConfigSchema.parse(req.application!.billingConfig);
      const endUserId = await optionalEndUserId(req, reply);
      const items = await serializePlans(req.application!.id, plans, 'public', {
        buyer: resolveBuyerCountry(req, country),
        callerIsSecretKey: req.authKind === 'secret',
        localPrices: billingConfig.localPrices,
        unpricedCurrency: billingConfig.reportingCurrency,
        endUserId,
        // The organization a checkout from this session would bill: its
        // subscriptions are what bind the price, not the buyer's own.
        beneficiaryOrgId:
          endUserId === undefined
            ? undefined
            : await billingSubjectOrganization(req.application!, {
                applicationId: req.application!.id,
                endUserId,
                activeOrganizationId: req.activeOrganizationId,
              }),
      });
      return {
        success: true,
        data: { ...paged(items, total, take, skip), defaultPlanSlug: billingConfig.defaultPlanSlug ?? null },
      };
    },
  );

  app.get(
    '/entitlements',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: "Resolve the calling end-user's current entitlements",
        description:
          'Union of the benefits granted by the user\'s ACTIVE subscriptions: feature flags ' +
          '(key → typed value), the live credit balance, and the raw resolved entitlement list. ' +
          'Default subject: in an org-billed Application (`billingSubject: "org"`) whose session ' +
          'acts for an organization the caller still belongs to, that organization\'s view and ' +
          'shared pool; otherwise the user view (own subs + subs of orgs they belong to), even ' +
          'from a session switched into a team. The same subject `include=entitlements` and ' +
          '/entitlements/features/:key resolve. Pass `?organizationId=` (member-only) for that ' +
          'org\'s view + shared pool. Requires the user JWT.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: { type: 'object', properties: { organizationId: { type: 'string' } } },
        response: {
          200: ok(RESOLVED_ENTITLEMENTS_SCHEMA, "The caller's resolved entitlements."),
          ...errs({
            ...USER_READ_GATE_ERRORS,
            403:
              USER_READ_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of that organization.',
          }),
        },
      },
    },
    async (req) => {
      const { organizationId: explicit } = EntitlementsQuery.parse(req.query);
      let orgView: string | undefined;
      if (explicit) {
        // Explicit ask → strict: confirm the caller belongs to the org (403 if not).
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId: explicit,
        });
        orgView = explicit;
      } else {
        // The subject every self read uses. The active organization only where
        // organizations are what the Application bills: in a user-billed one an
        // organization holds no subscription, so its view read as `features: {}`
        // for a paying user who had switched into a team.
        orgView = await billingSubjectOrganization(req.application!, {
          applicationId: req.application!.id,
          endUserId: req.endUser!.id,
          activeOrganizationId: req.activeOrganizationId,
        });
      }
      return {
        success: true,
        data: await entitlementsService.resolveForEndUser(
          req.application!.id,
          req.endUser!.id,
          orgView ? { organizationId: orgView } : undefined,
        ),
      };
    },
  );

  app.get(
    '/entitlements/for-user',
    {
      // Secret key ONLY. The route above resolves the token's own subject; this
      // one resolves whoever the caller names, which a browser-shipped
      // publishable key must never be able to do. `requireApiKey` refuses
      // publishable keys outright.
      onRequest: [requireApiKey, requireBillingEnabled, requireScope('billing:read')],
      schema: {
        tags: ['Public · Billing'],
        summary: "Resolve a named end-user's entitlements (server-side)",
        description:
          'The same union GET /billing/entitlements returns, for the end-user named by ' +
          '`?endUserId=` instead of by a user token. For your own backend, a licence server, ' +
          'a support tool, a batch job, which holds a secret key but not the user\'s session. ' +
          'Pass `?organizationId=` for the org view (the end-user must be a member).',
        security: [{ apiKey: [] }],
        querystring: {
          type: 'object',
          required: ['endUserId'],
          properties: {
            endUserId: { type: 'string', minLength: 1 },
            organizationId: { type: 'string' },
          },
        },
        response: {
          200: ok(RESOLVED_ENTITLEMENTS_SCHEMA, "The named end-user's resolved entitlements."),
          ...errs({
            400: 'VALIDATION_ERROR: `endUserId` is missing.',
            401: 'API_KEY_MISSING / API_KEY_INVALID: the secret key is missing, unknown, revoked, or expired (a publishable key is refused here).',
            403:
              "IP_NOT_ALLOWED: caller IP outside the secret key's allowlist; or BILLING_DISABLED; or " +
              'API_KEY_SCOPE_INSUFFICIENT: the key lacks `billing:read`; or ORGANIZATION_NOT_MEMBER: ' +
              '`organizationId` was passed but the end-user is not a member of it.',
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            429: READ_GATE_ERRORS[429],
          }),
        },
      },
    },
    async (req) => {
      const { endUserId, organizationId } = z
        .object({ endUserId: z.string().min(1), organizationId: z.string().min(1).optional() })
        .parse(req.query);
      const endUser = await namedEndUser(req.application!.id, endUserId);
      if (organizationId) {
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: endUser.id,
          organizationId,
        });
      }
      return {
        success: true,
        data: await entitlementsService.resolveForEndUser(
          req.application!.id,
          endUser.id,
          organizationId ? { organizationId } : undefined,
        ),
      };
    },
  );

  app.get(
    '/entitlements/features/:key',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: 'Check one feature for the calling end-user',
        description:
          'Whether the caller holds one feature, and its value: `{ key, granted, value }`. The ' +
          'value is what `features[key]` holds in GET /billing/entitlements, or null when nothing ' +
          'grants the key; `granted` is `Boolean(value)`, the test `if (features[key])` makes, so ' +
          'a false flag, a 0 limit and an unknown key are all not granted (compare `value` for a ' +
          'numeric limit). An unknown key is not an error. The subject is the one ' +
          '`include=entitlements` on /auth/me resolves: the active organization in an org-billed ' +
          'Application while the caller still belongs to it, otherwise the end-user. Pass ' +
          '`?organizationId=` (member-only) for that organization\'s view. Skips the credit ' +
          'balance read the full entitlements call makes.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        params: FEATURE_PARAM_SCHEMA,
        querystring: { type: 'object', properties: { organizationId: { type: 'string' } } },
        response: {
          200: ok(ref('FeatureCheck'), 'The feature\'s value for the caller.'),
          ...errs({
            400: 'BAD_REQUEST: `key` is empty or longer than 80 characters.',
            ...USER_READ_GATE_ERRORS,
            403:
              USER_READ_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of that organization.',
          }),
        },
      },
    },
    async (req) => {
      const { key } = FeatureParam.parse(req.params);
      const { organizationId: explicit } = EntitlementsQuery.parse(req.query);
      let organizationId: string | undefined;
      if (explicit) {
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId: explicit,
        });
        organizationId = explicit;
      } else {
        organizationId = await billingSubjectOrganization(req.application!, {
          applicationId: req.application!.id,
          endUserId: req.endUser!.id,
          activeOrganizationId: req.activeOrganizationId,
        });
      }
      return {
        success: true,
        data: await entitlementsService.resolveFeature(
          req.application!.id,
          req.endUser!.id,
          key,
          organizationId ? { organizationId } : undefined,
        ),
      };
    },
  );

  app.get(
    '/entitlements/for-user/features/:key',
    {
      // Secret key ONLY, for the same reason as /entitlements/for-user.
      onRequest: [requireApiKey, requireBillingEnabled, requireScope('billing:read')],
      schema: {
        tags: ['Public · Billing'],
        summary: "Check one feature for a named end-user (server-side)",
        description:
          'The single-feature check for the end-user named by `?endUserId=`, as ' +
          '/entitlements/for-user is to /entitlements: the same `{ key, granted, value }` for ' +
          'the subject for-user resolves (the end-user, or with `?organizationId=` that ' +
          'organization, which the end-user must belong to).',
        security: [{ apiKey: [] }],
        params: FEATURE_PARAM_SCHEMA,
        querystring: {
          type: 'object',
          required: ['endUserId'],
          properties: {
            endUserId: { type: 'string', minLength: 1 },
            organizationId: { type: 'string' },
          },
        },
        response: {
          200: ok(ref('FeatureCheck'), "The feature's value for the named end-user."),
          ...errs({
            400: 'BAD_REQUEST: `endUserId` is missing, or `key` is empty or longer than 80 characters.',
            401: 'API_KEY_MISSING / API_KEY_INVALID: the secret key is missing, unknown, revoked, or expired (a publishable key is refused here).',
            403:
              "IP_NOT_ALLOWED: caller IP outside the secret key's allowlist; or BILLING_DISABLED; or " +
              'API_KEY_SCOPE_INSUFFICIENT: the key lacks `billing:read`; or ORGANIZATION_NOT_MEMBER: ' +
              '`organizationId` was passed but the end-user is not a member of it.',
            404: 'END_USER_NOT_FOUND: no end-user with that id in this Application.',
            429: READ_GATE_ERRORS[429],
          }),
        },
      },
    },
    async (req) => {
      const { key } = FeatureParam.parse(req.params);
      const { endUserId, organizationId } = z
        .object({ endUserId: z.string().min(1), organizationId: z.string().min(1).optional() })
        .parse(req.query);
      const endUser = await namedEndUser(req.application!.id, endUserId);
      if (organizationId) {
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: endUser.id,
          organizationId,
        });
      }
      return {
        success: true,
        data: await entitlementsService.resolveFeature(
          req.application!.id,
          endUser.id,
          key,
          organizationId ? { organizationId } : undefined,
        ),
      };
    },
  );

  app.get(
    '/subscription',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: 'Get the current active subscription (the user\'s own, or an org\'s), or null',
        description:
          'Returns null when there is no active/pending/past-due subscription. Pass ' +
          '`?organizationId=` (member-only) to read an organization\'s subscription on an ' +
          'org-billed app. Pass `?includeEnded=true` to fall back to the most recent CANCELED ' +
          'or EXPIRED subscription when there is no live one, for a portal that has to say ' +
          'what a customer used to be on and when it ended, instead of showing a former ' +
          'subscriber the same empty state as someone who never subscribed. The flag can only ' +
          'turn a null into a row: when a live subscription exists it is still the one ' +
          'returned. A caller holding several live subscriptions gets one: a recurring paid plan, ' +
          'then a one-time purchase (credit pack or perpetual licence), then the free tier, the ' +
          'most recently created within each (ties broken by id). ' +
          "`GET /billing/subscriptions` lists them all. The response never carries the row's " +
          '`metadata`. Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
            includeEnded: {
              type: 'boolean',
              description:
                'Fall back to the most recent CANCELED/EXPIRED subscription when there is no ' +
                'active, pending or past-due one. Never replaces a live subscription. Default false.',
            },
          },
        },
        response: {
          200: ok(NULLABLE_SUBSCRIPTION_SCHEMA, 'The current subscription, or null when none exists.'),
          ...errs({
            400: 'VALIDATION_ERROR: `includeEnded` is not a boolean.',
            ...USER_READ_GATE_ERRORS,
            403:
              USER_READ_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of that organization.',
          }),
        },
      },
    },
    async (req) => {
      const { organizationId, includeEnded } = SubscriptionQuery.parse(req.query);
      if (organizationId) {
        // Reading an org's subscription, caller must be a member (403 if not).
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId,
        });
      }
      return {
        success: true,
        data: await readCurrentSubscription(req.application!, req.endUser!, {
          ...(organizationId && { organizationId }),
          includeEnded,
        }),
      };
    },
  );

  app.get(
    '/subscriptions',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: 'List every live subscription of the caller (or of an org)',
        description:
          'Every ACTIVE, TRIALING and PAST_DUE subscription of the calling end-user, or of ' +
          '`?organizationId=` (member-only) on an org-billed app. A buyer can hold several at ' +
          'once, for instance two plans bought separately, and `GET /billing/subscription` ' +
          'returns only one of them. Items are in the order that route ranks them: recurring ' +
          'paid plans, then one-time purchases, then the free tier, newest first within each, ' +
          'so `items[0]` is what it returns. ' +
          'Subscriptions paused at their provider follow, with `status: PENDING` and a ' +
          '`providerSubId`: they grant nothing but resume billing there, so they can be ' +
          'cancelled by id, and checkout refuses that plan with BILLING_SUBSCRIPTION_PAUSED. ' +
          'At most 100 rows, the newest; a subject holds at most one row per plan. ' +
          'Read this before offering a checkout, so a buyer is never offered a plan they already ' +
          'hold. Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: { type: 'object', properties: { organizationId: { type: 'string' } } },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { items: { type: 'array', items: ref('SelfSubscription') } },
              required: ['items'],
            },
            'The live subscriptions, current one first, then any paused at their provider. At most 100.',
          ),
          ...errs({
            ...USER_READ_GATE_ERRORS,
            403:
              USER_READ_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of that organization.',
          }),
        },
      },
    },
    async (req) => {
      const { organizationId } = z.object({ organizationId: z.string().min(1).optional() }).parse(req.query);
      if (organizationId) {
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId,
        });
      }
      const rows = await billingService.listLiveSubscriptions(req.application!, req.endUser!, {
        ...(organizationId && { organizationId }),
      });
      return { success: true, data: { items: rows.map(toSelfSubscription) } };
    },
  );

  app.get(
    '/payments',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: "List the calling end-user's own payments",
        description:
          'Payment history for the authenticated end-user only, newest first, default 50 ' +
          '(max 100 via ?limit=). Each row carries a `receiptUrl` when the provider receipt ' +
          'link is known, else null. Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0, maximum: 2147483647 },
          },
        },
        response: {
          // A distinct projection from `Payment` (TenantPaymentDto): it drops
          // endUserId/providerPaymentId/endUserEmail (already known to the
          // caller / internal) and adds planSlug + receiptUrl, so it is
          // modelled inline rather than via `ref('Payment')`.
          200: okPage(
            {
              type: 'object',
              properties: {
                id: { type: 'string' },
                amount: { type: 'integer', description: 'Smallest currency unit.' },
                currency: { type: 'string' },
                status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] },
                refundedAmount: {
                  type: 'integer',
                  description: 'How much of `amount` has been refunded, smallest currency unit. 0 when nothing has.',
                },
                description: { type: 'string', nullable: true },
                createdAt: { type: 'string', format: 'date-time' },
                subscriptionId: { type: 'string', nullable: true },
                planSlug: { type: 'string', nullable: true },
                receiptUrl: { type: 'string', format: 'uri', nullable: true },
              },
              required: ['id', 'amount', 'currency', 'status', 'refundedAmount', 'createdAt'],
            },
            "A page of the calling end-user's own payments, newest first.",
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...USER_READ_GATE_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const q = PaymentsQuery.parse(req.query);
      const page = await billingService.listPaymentsForEndUser(req.application!, req.endUser!.id, {
        ...(q.limit !== undefined && { limit: q.limit }),
        ...(q.offset !== undefined && { offset: q.offset }),
      });
      return {
        success: true,
        // `limit`/`offset` come back from the service because it applies its
        // own clamps (1..100, >=0), reporting the values the caller SENT
        // would describe a window the server did not serve.
        data: paged(page.items, page.total, page.limit, page.offset),
      };
    },
  );

  app.post(
    '/subscription/cancel',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write'), requireUserSession],
      // Generic Idempotency-Key header support (scoped to the Application).
      config: { idempotency: true },
      schema: {
        tags: ['Public · Billing'],
        summary: "Cancel the calling end-user's current subscription, or a named one",
        description:
          'Cancels the subscription `GET /billing/subscription` returns, or the one ' +
          '`subscriptionId` names when the caller holds several (list them with ' +
          '`GET /billing/subscriptions`). ' +
          'Default = cancel at period end (provider-backed ACTIVE subscriptions stay ACTIVE ' +
          'with `cancelAt` set until the provider webhook terminates them). Pass ' +
          '`{"atPeriodEnd": false}` to cancel immediately. PENDING checkouts and ' +
          'subscriptions with no provider-side record are canceled locally right away. ' +
          'Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: {
          type: 'object',
          properties: {
            atPeriodEnd: {
              type: 'boolean',
              description: 'true (default) = stop at period end; false = stop immediately.',
            },
            organizationId: {
              type: 'string',
              description: "Cancel an organization's subscription. Requires OWNER or ADMIN of it.",
            },
            subscriptionId: {
              type: 'string',
              description:
                'Cancel this subscription of the billing subject instead of the current one. An ' +
                'id belonging to anyone else answers 404.',
            },
            reason: {
              type: 'string',
              enum: [...CANCEL_REASONS],
              description:
                'Why they are leaving, when they said. Stored on the subscription, shown in the panel, ' +
                'and carried as `data.subscription.cancellation` on its webhooks.',
            },
            feedback: {
              type: 'string',
              maxLength: CANCEL_FEEDBACK_MAX,
              description: "Their own words, sent with a `reason` (`other` when none fits). Erasing the end user deletes it.",
            },
          },
        },
        response: {
          200: ok(ref('SelfSubscription'), 'The (now canceling or canceled) subscription.'),
          ...errs({
            400:
              'VALIDATION_ERROR: the body failed schema validation; or CHECKOUT_RETURN_URL_INVALID, ' +
              'meaning `successUrl` or `cancelUrl` is not an http(s) URL; or IDEMPOTENCY_KEY_INVALID: ' +
              'the Idempotency-Key header is empty or exceeds 200 characters.',
            ...USER_WRITE_GATE_ERRORS,
            403:
              USER_WRITE_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of it; or ORGANIZATION_ROLE_INSUFFICIENT: canceling an organization\'s ' +
              'subscription requires OWNER or ADMIN.',
            404:
              'SUBSCRIPTION_NOT_FOUND: the caller has no active/pending/past-due subscription to ' +
              "cancel, or `subscriptionId` is not one of the billing subject's subscriptions.",
            409:
              'IDEMPOTENCY_KEY_IN_FLIGHT: a request with this Idempotency-Key is still being ' +
              'processed; or IDEMPOTENCY_KEY_REUSED: the key was already used for a different ' +
              'method, path, or body; or SUBSCRIPTION_CHECKOUT_UNFINISHED: `subscriptionId` ' +
              'names a checkout that was never completed; or SUBSCRIPTION_NOT_CANCELABLE: the ' +
              'subscription is a one-time purchase (credit pack or perpetual licence), which has ' +
              'no renewal to cancel.',
          }),
        },
      },
    },
    async (req) => {
      const body = CancelBody.parse(req.body ?? {});
      if (body.organizationId) {
        // Canceling an org's subscription is an OWNER/ADMIN action.
        await organizationsService.requireRole(
          {
            application: req.application!,
            actorEndUserId: req.endUser!.id,
            organizationId: body.organizationId,
          },
          ['OWNER', 'ADMIN'],
        );
      }
      const subscription = await billingService.cancelCurrentSubscription(
        req.application!,
        { ...req.endUser!, passwordHash: null } as never,
        {
          ...(body.atPeriodEnd !== undefined && { atPeriodEnd: body.atPeriodEnd }),
          ...(body.organizationId && { organizationId: body.organizationId }),
          ...(body.subscriptionId && { subscriptionId: body.subscriptionId }),
          ...(body.reason && { reason: body.reason }),
          ...(body.feedback && { feedback: body.feedback }),
        },
      );
      return { success: true, data: toSelfSubscription(subscription) };
    },
  );

  app.post(
    '/subscription/resume',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write'), requireUserSession],
      config: { idempotency: true },
      schema: {
        tags: ['Public · Billing'],
        summary: 'Withdraw a cancellation scheduled for the end of the period',
        description:
          "Clears `cancelAt` on the caller's current subscription, or on the one `subscriptionId` " +
          'names, so it renews as before, and tells the payment provider the same. A subscription ' +
          'that is not cancelling is returned unchanged. Use this, not a new checkout, when a ' +
          'customer changes their mind: a checkout for a plan they still hold is refused with ' +
          '`BILLING_ALREADY_SUBSCRIBED`. Today Stripe supports it; PayPal and Razorpay end the ' +
          'agreement when it is cancelled, so those answer 409 `SUBSCRIPTION_RESUME_NOT_AVAILABLE`. ' +
          'Sends `subscription.resumed`. Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: {
          type: 'object',
          properties: {
            subscriptionId: { type: 'string', description: 'A subscription of the billing subject. Default: the current one.' },
            organizationId: { type: 'string', description: "Resume an organization's subscription. Requires OWNER or ADMIN of it." },
          },
        },
        response: {
          200: ok(ref('SelfSubscription'), 'The subscription, with `cancelAt` null.'),
          ...errs({
            400: 'VALIDATION_ERROR: the body failed schema validation.',
            ...USER_WRITE_GATE_ERRORS,
            403:
              USER_WRITE_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER or ORGANIZATION_ROLE_INSUFFICIENT: `organizationId` was passed ' +
              'and the caller is not an OWNER or ADMIN of it.',
            404: "SUBSCRIPTION_NOT_FOUND: the caller has no live subscription, or `subscriptionId` is not one of the billing subject's.",
            409:
              'SUBSCRIPTION_RESUME_NOT_AVAILABLE: the provider ended the agreement when it was cancelled, ' +
              'or the cancellation date has passed; or IDEMPOTENCY_KEY_IN_FLIGHT / IDEMPOTENCY_KEY_REUSED.',
            502: 'BILLING_PROVIDER_ERROR: the payment provider refused or could not be reached.',
          }),
        },
      },
    },
    async (req) => {
      const body = ResumeBody.parse(req.body ?? {});
      if (body.organizationId) {
        await organizationsService.requireRole(
          { application: req.application!, actorEndUserId: req.endUser!.id, organizationId: body.organizationId },
          ['OWNER', 'ADMIN'],
        );
      }
      const subscription = await resumeCurrentSubscription(
        req.application!,
        { ...req.endUser!, passwordHash: null } as never,
        {
          ...(body.organizationId && { organizationId: body.organizationId }),
          ...(body.subscriptionId && { subscriptionId: body.subscriptionId }),
        },
      );
      return { success: true, data: toSelfSubscription(subscription) };
    },
  );

  await planChangeRoutes(app, USER_WRITE_GATE_ERRORS);
  await guestCheckoutRoutes(app, WRITE_GATE_ERRORS);

  app.post(
    '/subscription/payment-update-link',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write'), requireUserSession],
      schema: {
        tags: ['Public · Billing'],
        summary: 'Get a link where the payer replaces the card a subscription charges',
        description:
          "Returns the payment provider's own page for updating the payment method of the " +
          "caller's current subscription, or of the one `subscriptionId` names. Send the payer " +
          'there; Stripe sends them back to `returnUrl` (default: the hosted portal), and PayPal, ' +
          'whose page lists all of the payer\'s automatic payments, does not. ' +
          'This is where a failed-payment email should lead. Stripe and PayPal offer this; a ' +
          'subscription on another provider answers 409 `PAYMENT_UPDATE_NOT_AVAILABLE`. ' +
          'Requires the user JWT in X-Rekey-User-Token.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: {
          type: 'object',
          properties: {
            subscriptionId: { type: 'string', description: 'A subscription of the billing subject. Default: the current one.' },
            organizationId: { type: 'string', description: "An organization's subscription. Requires OWNER or ADMIN of it." },
            returnUrl: {
              type: 'string',
              description: 'Where the provider sends the payer afterwards. Must be on a registered origin.',
            },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { url: { type: 'string' }, subscriptionId: { type: 'string' } },
              required: ['url', 'subscriptionId'],
            },
            'The page to send the payer to. Short-lived: ask for it when they click, do not store it.',
          ),
          ...errs({
            400:
              'PAYMENT_UPDATE_RETURN_URL_INVALID: `returnUrl` is not an http(s) URL on a registered origin; or ' +
              'PAYMENT_UPDATE_RETURN_URL_REQUIRED: no `returnUrl` and no hosted portal to default to; or ' +
              'VALIDATION_ERROR: the body failed schema validation.',
            ...USER_WRITE_GATE_ERRORS,
            403:
              USER_WRITE_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER / ORGANIZATION_ROLE_INSUFFICIENT: `organizationId` needs OWNER or ADMIN.',
            404: 'SUBSCRIPTION_NOT_FOUND: the billing subject has no such live subscription.',
            409: "PAYMENT_UPDATE_NOT_AVAILABLE: the subscription's provider has no such page.",
            502: 'BILLING_PROVIDER_ERROR: the payment provider refused or could not be reached.',
          }),
        },
      },
    },
    async (req) => {
      const body = PaymentUpdateBody.parse(req.body ?? {});
      if (body.organizationId) {
        await organizationsService.requireRole(
          { application: req.application!, actorEndUserId: req.endUser!.id, organizationId: body.organizationId },
          ['OWNER', 'ADMIN'],
        );
      }
      const link = await paymentUpdateLink(req.application!, { ...req.endUser!, passwordHash: null } as never, {
        ...(body.subscriptionId && { subscriptionId: body.subscriptionId }),
        ...(body.organizationId && { organizationId: body.organizationId }),
        ...(body.returnUrl && { returnUrl: body.returnUrl }),
      });
      return { success: true, data: link };
    },
  );

  app.post(
    '/checkout',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:write'), requireUserSession],
      // Generic Idempotency-Key header support (scoped to the Application).
      config: { idempotency: true },
      schema: {
        tags: ['Public · Billing'],
        summary: 'Start a checkout session for the current end-user',
        description:
          'Creates (or reuses) a PENDING Subscription locally and returns a provider-hosted ' +
          'checkout URL. Activation happens via the provider\'s webhook, not synchronously here.\n\n' +
          '`successUrl` and `cancelUrl` should be on an origin the Application has registered ' +
          '(its App URL, a redirect URL, or its hosted portal). An unregistered origin is allowed ' +
          'for now and reported in `warnings` as `CHECKOUT_RETURN_URL_UNREGISTERED`; the next ' +
          'minor release refuses it. A non-http(s) URL is refused with `CHECKOUT_RETURN_URL_INVALID`.\n\n' +
          'When the Application has the Rekey checkout page switched on for this checkout\'s payment ' +
          'mode (the mode of the chosen provider\'s credentials), `url` is that page and `mode` is ' +
          '`embedded`. If a readiness check fails, the checkout falls back to the provider\'s page ' +
          'with a `CHECKOUT_EMBEDDED_FELL_BACK` warning, or is refused, per the Application\'s ' +
          'failure behaviour. On the Rekey page an unregistered return URL is always a fallback or ' +
          'a refusal, never a warning.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: {
          type: 'object',
          required: ['planSlug', 'successUrl', 'cancelUrl'],
          properties: {
            planSlug: { type: 'string', minLength: 1, maxLength: 40, description: 'The slug of the plan to buy.' },
            successUrl: {
              type: 'string',
              format: 'uri',
              description: 'Where the buyer is sent after paying. An http(s) URL.',
            },
            cancelUrl: {
              type: 'string',
              format: 'uri',
              description: 'Where the buyer is sent when they leave the checkout without paying. An http(s) URL.',
            },
            country: {
              type: 'string',
              pattern: COUNTRY_INPUT.source,
              description:
                "The buyer's country, ISO 3166-1 alpha-2, for routing when no `provider` is named. " +
                'From a secret key it is taken as fact and is the only country used: pass it, since ' +
                'the connection is your server\'s. From a publishable key it is a hint.\n\n' +
                'It also picks the price when the plan has prices in more than one currency: a ' +
                'price that names the country, else the price in that country\'s own currency, ' +
                'else the plan\'s default. A hint picks a local price only when the Application ' +
                'sets `billingConfig.localPrices` to `any`.',
            },
            currency: {
              type: 'string',
              pattern: '^[A-Za-z]{3}$',
              description:
                'Secret key only. Charge the plan\'s price in this ISO 4217 currency instead of ' +
                'the one the buyer\'s country selects. The plan must have a price in it ' +
                '(BILLING_PLAN_CURRENCY_UNAVAILABLE otherwise). From a publishable key the ' +
                'request is refused with BILLING_CURRENCY_NOT_ALLOWED. A buyer who already ' +
                'holds a subscription or an unfinished checkout keeps that currency. A ' +
                'currency no enabled provider can charge falls back to the default price or ' +
                'is refused (see `onUnavailableCurrency`).',
            },
            onUnavailableCurrency: {
              type: 'string',
              enum: ['fallback', 'refuse'],
              description:
                'What to do when no provider this checkout can use is set up to charge `currency`. ' +
                '`fallback` charges the plan\'s default price and reports it in `priceFallback`. ' +
                '`refuse` answers BILLING_NO_PROVIDER_FOR_CURRENCY instead. Left out, the ' +
                'Application\'s `billingConfig.onUnavailableCurrency` decides, which is `fallback` ' +
                'unless the operator changed it. A value sent here wins over that setting.',
            },
            couponCode: {
              type: 'string',
              minLength: 1,
              maxLength: 40,
              description: 'Optional coupon to apply. Validated server-side; a bad code rejects the whole checkout.',
            },
            organizationId: {
              type: 'string',
              description: 'Buy for an organization (owner+beneficiary). Caller must be OWNER/ADMIN of it.',
            },
            allowWithoutTrial: {
              type: 'boolean',
              description:
                'Proceed at full price for a buyer who has already used their free trial. Without ' +
                'it such a buyer is refused with BILLING_TRIAL_ALREADY_USED rather than charged ' +
                'for a plan they were shown as free. Send it only once the buyer has been told ' +
                'they will be charged today, and with a NEW Idempotency-Key.',
            },
            mode: {
              type: 'string',
              enum: ['redirect', 'embedded'],
              description:
                '`redirect` sends this checkout to the provider\'s own page even when the Application ' +
                'has the Rekey checkout page switched on. `embedded`, or omitting it, follows the ' +
                "Application's setting for this checkout's payment mode.",
            },
          },
        },
        response: {
          200: ok(ref('CheckoutResult'), 'The provider checkout session.'),
          ...errs({
            400:
              'BILLING_CURRENCY_NOT_ALLOWED: `currency` was sent with a publishable key; or ' +
              'BILLING_PLAN_CURRENCY_UNAVAILABLE: the plan has no price in the `currency` asked ' +
              'for; or BILLING_NO_PROVIDER_FOR_CURRENCY / BILLING_PROVIDER_CURRENCY_UNSUPPORTED: no ' +
              'enabled provider, or the one named, can charge the price selected; or ' +
              'VALIDATION_ERROR: the body failed schema validation; or CHECKOUT_RETURN_URL_INVALID, ' +
              'meaning `successUrl` or `cancelUrl` is not an http(s) URL; or IDEMPOTENCY_KEY_INVALID: ' +
              'the Idempotency-Key header is empty or exceeds 200 characters; or ' +
              'BILLING_ORGANIZATION_REQUIRED: this Application bills per organization and no ' +
              '`organizationId` was given; or PLAN_INACTIVE: the plan is not open for new ' +
              'sign-ups; or COUPON_INACTIVE / COUPON_NOT_YET_STARTED / COUPON_EXPIRED / ' +
              'COUPON_NOT_APPLICABLE / COUPON_CURRENCY_NOT_COVERED / COUPON_REDEMPTION_LIMIT_REACHED ' +
              '/ COUPON_USER_LIMIT_REACHED / COUPON_NO_DISCOUNT / COUPON_FULL_DISCOUNT_UNSUPPORTED: ' +
              'the coupon failed validation for this plan/user; or BILLING_CREDENTIALS_NOT_CONFIGURED: ' +
              'no provider is configured for this Application; or BILLING_PROVIDER_NOT_AVAILABLE: ' +
              'the requested `provider` is not configured/enabled.',
            ...USER_WRITE_GATE_ERRORS,
            403:
              USER_WRITE_GATE_ERRORS[403] +
              ' ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of it; or ORGANIZATION_ROLE_INSUFFICIENT: buying for an organization ' +
              'requires OWNER or ADMIN.',
            404: 'PLAN_NOT_FOUND: no plan with that slug in this application; or COUPON_NOT_FOUND: no active coupon matching the code.',
            409:
              'BILLING_TRIAL_ALREADY_USED: this billing subject has already used a free trial ' +
              "under the Application's `trialPolicy`; retry with `allowWithoutTrial: true` AND a " +
              'NEW Idempotency-Key to buy at full price; or ' +
              'IDEMPOTENCY_KEY_IN_FLIGHT: a request with this Idempotency-Key is still being ' +
              'processed; or IDEMPOTENCY_KEY_REUSED: the key was already used for a different ' +
              'method, path, or body; or BILLING_PROVIDER_SWITCH_BLOCKED, meaning `provider` ' +
              'names a processor other than the one this buyer is bound to anywhere in the ' +
              'application, by a live subscription or by a checkout they have not finished ' +
              '(omit it and the checkout is pinned to that one instead); or ' +
              'BILLING_BOUND_PROVIDER_UNAVAILABLE, meaning the buyer is bound to a provider ' +
              'that is no longer configured or enabled, which is answered before `provider` is ' +
              'judged and so is returned whether or not one was named; or ' +
              'BILLING_SUBSCRIPTION_SUBJECT_CONFLICT, meaning this buyer already holds a live ' +
              'subscription to this plan billed to a different subject (their personal account ' +
              'vs an organization), and one buyer holds a plan once. The checkout would move ' +
              'that subscription rather than start a second one; or ' +
              'COUPON_CHECKOUT_ALREADY_OPEN, meaning the caller already has an open checkout ' +
              'holding this coupon; or BILLING_PLAN_PRICE_NOT_READY, meaning the price selected is ' +
              'being registered with the provider by another checkout, or was changed while this ' +
              'one opened (retry); or CHECKOUT_EMBEDDED_NOT_READY, meaning the Application has ' +
              'the Rekey checkout page switched on with the failure behaviour "refuse", and a ' +
              'readiness check failed for this checkout (`fix` is that check\'s repair); or ' +
              'BILLING_REQUIRED_PLAN_NOT_HELD, meaning the plan has a `requiresPlan` this billing ' +
              'subject does not currently hold (`details.requiredPlan` names it); or ' +
              'BILLING_SUBSCRIPTION_PAUSED, meaning this buyer\'s subscription to the plan is ' +
              'paused at its provider and a second checkout would bill twice once it resumes ' +
              '(`details.subscriptionId` names it: cancel it by id, or resume it at the provider).',
            429:
              'RATE_LIMITED: too many requests; honour Retry-After. Or CHECKOUT_RATE_LIMITED: this ' +
              'end-user has started 10 checkouts in the last hour or 30 in the last day; `fix` says when to retry.',
          }),
        },
      },
    },
    async (req) => {
      const body = CheckoutBody.parse(req.body);
      const warnings = checkReturnUrls(req.application!, {
        successUrl: body.successUrl,
        cancelUrl: body.cancelUrl,
      });
      const buyer = resolveBuyerCountry(req, body.country);
      if (body.organizationId) {
        // Only an OWNER/ADMIN of the org may spend on its behalf.
        await organizationsService.requireRole(
          { application: req.application!, actorEndUserId: req.endUser!.id, organizationId: body.organizationId },
          ['OWNER', 'ADMIN'],
        );
      }
      // Card testing needs a processor session per batch of attempts, so the
      // number of checkouts one account may start is the brake. A checkout
      // that fails creates no session, so its slot is given back.
      const slot = await admitCheckout(
        getRedis(),
        {
          applicationId: req.application!.id,
          endUserId: req.endUser!.id,
          clientIp: req.clientIpVouched ? req.ip : null,
        },
        req.log,
      );
      // A secret-key caller is the operator's server: the buyer's address is
      // the one it declared for them, never the server's own.
      const buyerIp = attributedAuthClientIp(req);
      let result: Awaited<ReturnType<typeof billingService.createCheckoutSession>>;
      try {
        result = await billingService.createCheckoutSession({
          application: req.application!,
          endUser: { ...req.endUser!, passwordHash: null } as never,
          planSlug: body.planSlug,
          successUrl: body.successUrl,
          cancelUrl: body.cancelUrl,
          ...(body.couponCode !== undefined && { couponCode: body.couponCode }),
          // providerNameSchema guarantees a REGISTERED name; the credentials
          // service's literal union is exactly the registered set today.
          ...(body.provider !== undefined && { provider: body.provider as BillingProviderName }),
          ...(buyer !== null && { country: buyer.country, countrySource: buyer.source }),
          ...(body.currency !== undefined && { currency: body.currency }),
          ...(body.onUnavailableCurrency !== undefined && { onUnavailableCurrency: body.onUnavailableCurrency }),
          callerIsSecretKey: req.authKind === 'secret',
          ...(body.organizationId !== undefined && { beneficiaryOrgId: body.organizationId }),
          ...(body.allowWithoutTrial !== undefined && { allowWithoutTrial: body.allowWithoutTrial }),
          ...(body.mode !== undefined && { mode: body.mode }),
          ...(buyerIp !== null && { buyerIp }),
        });
      } catch (e) {
        await releaseCheckout(getRedis(), slot);
        throw e;
      }
      if (warnings.length > 0) reportUnregisteredReturnUrls(req, warnings);
      const allWarnings: CheckoutWarning[] = [...warnings];
      if (result.fellBack !== null) {
        allWarnings.push(
          reportEmbeddedFallback(req, result.fellBack, {
            provider: result.provider,
            paymentMode: result.paymentMode,
            checkoutSessionId: result.checkoutSessionId,
          }),
        );
      }
      return {
        success: true,
        data: {
          url: result.url,
          subscription: toSelfSubscription(result.subscription),
          discountAmount: result.discountAmount,
          currency: result.currency,
          unitAmount: result.unitAmount,
          price: toResolvedPriceDto(result.price),
          priceFallback: toPriceFallbackDto(result.price),
          provider: result.provider,
          warnings: allWarnings,
          mode: result.embedded ? 'embedded' : 'redirect',
          checkoutSessionId: result.checkoutSessionId,
        },
      };
    },
  );

  /**
   * Whether THIS buyer may start a trial, per plan.
   *
   * Deliberately not folded into `GET /billing/plans`: that route is public by
   * design and has no user, so a per-buyer answer on it would be either a lie
   * or a leak. Same gate as `POST /billing/coupons/validate`, which answers the
   * same shape of question.
   *
   * ADVISORY. The authoritative decision is taken under a lock at checkout, so
   * two tabs can both read `eligible: true` and only one gets the trial. What
   * this buys is a pricing page that renders "Start 14 days free" or
   * "Subscribe" from the answer rather than from the plan alone, finding out
   * at the button instead of at a 409.
   */
  app.get(
    '/trial-eligibility',
    {
      onRequest: [
        requirePublishableOrSecretKey,
        requireBillingEnabled,
        requireScope('billing:read'),
        requireUserSession,
      ],
      schema: {
        tags: ['Public · Billing'],
        summary: 'Whether the calling end-user may start a trial, per plan',
        description:
          'Answers, for each active plan, whether THIS buyer may start its free trial under the ' +
          "Application's `trialPolicy`. Read it before offering a trial: a buyer who is not " +
          'eligible should be shown the paid price, not a trial that checkout will refuse with ' +
          '`BILLING_TRIAL_ALREADY_USED`. It does not judge a plan\'s `requiresPlan`: an eligible trial ' +
          'can still be refused with BILLING_REQUIRED_PLAN_NOT_HELD.\n\n' +
          '`reason` is evaluated in a fixed order, first match wins:\n\n' +
          '- `PLAN_HAS_NO_TRIAL`, the plan offers none.\n' +
          '- `PLAN_TRIAL_MISCONFIGURED`, the plan carries a trial this checkout could never ' +
          'honour (a one-off purchase, or a provider that cannot run trials). The plan is ' +
          'currently UNBUYABLE, not merely trial-less: checkout answers 400. Hide it and fix ' +
          'the plan. `trialDays` still reports the plan\'s real value so the operator can see what ' +
          'is misconfigured.\n' +
          '- `TRIAL_IN_PROGRESS`, a trial is running on THIS plan, with `endsAt`.\n' +
          '- `ALREADY_REDEEMED`, some earlier trial spends the slot under this policy, with ' +
          '`redeemedAt`.\n\n' +
          '**Provider-dependent.** `PLAN_TRIAL_MISCONFIGURED` can be the resolved provider\'s ' +
          'answer. Each plan is judged against the provider its own checkout would go to for ' +
          'this buyer: the one they already pay through, else the one routing picks for the ' +
          'price their country selects. A recurring plan that offers a trial names it in its ' +
          'own `provider`. The top-level `provider` is the default for the buyer\'s country ' +
          'and can differ from a plan\'s. Re-read this when the buyer changes processor. ' +
          'Country comes from `?country=`, matching ' +
          '`GET /billing/providers`.\n\n' +
          '**Advisory.** The authoritative decision is taken under a lock at checkout.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string', description: 'Answer for this org (member-only).' },
            planSlug: { type: 'string', description: 'One plan. Omit for the whole catalogue.' },
            country: {
              type: 'string',
              pattern: COUNTRY_INPUT.source,
              description:
                "The buyer's country, ISO 3166-1 alpha-2. From a secret key it is taken as fact. " +
                'From a publishable key it is a hint, used only when no trusted proxy vouched for one.',
            },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0 },
          },
        },
        response: {
          // Declared explicitly rather than via `okPage`, which documents only
          // `items` + `page`. This route also returns `policy` and `provider`,
          // and the description tells callers to read `provider`, a typed SDK
          // generated from a spec that omits them cannot.
          200: ok(
            {
              type: 'object',
              properties: {
                items: { type: 'array', items: ref('TrialEligibilityItem') },
                page: ref('PageMeta'),
                policy: {
                  type: 'string',
                  enum: ['once_per_application', 'once_per_plan', 'unlimited'],
                  description: "The Application's trial policy, which decides what spends a slot.",
                },
                provider: {
                  type: 'string',
                  description:
                    "The default processor for the buyer's country. An item that depends on a " +
                    'provider carries its own `provider`, which is the one to read for that plan: ' +
                    'a plan can be unbuyable on one and fine on another.',
                },
              },
              required: ['items', 'page', 'policy', 'provider'],
            },
            'Per-plan trial eligibility for this buyer.',
          ),
          ...errs({
            ...USER_READ_GATE_ERRORS,
            403:
              'ORGANIZATION_NOT_MEMBER: `organizationId` was passed but the caller is not a ' +
              'member of it.',
            400:
              'BILLING_ORGANIZATION_REQUIRED: this Application bills per organization and none ' +
              'was given; or BILLING_ORGANIZATION_NOT_ACCEPTED: it bills per user and one was.',
          }),
        },
      },
    },
    async (req) => {
      const q = TrialEligibilityQuery.parse(req.query);
      const { take, skip } = parsePagination({ limit: q.limit, offset: q.offset });
      const billingConfig = BillingConfigSchema.parse(req.application!.billingConfig);

      // The subject is resolved the way CHECKOUT resolves it, from the explicit
      // parameter only, NOT the way `/entitlements` does it.
      //
      // `/entitlements` falls back to the session's active org, which is right
      // for a read of current state. This route predicts what checkout will
      // decide, and `createCheckoutSession` reads `beneficiaryOrgId` solely from
      // the request body and REFUSES an org-billed application that omits it.
      // Falling back here would answer for a different subject than the one
      // being billed: the page renders "Start 14 days free" for org A while
      // checkout charges org B and 409s. An advisory answer for the wrong
      // subject is the exact failure this endpoint exists to prevent.
      let orgId: string | undefined;
      if (q.organizationId) {
        await organizationsService.requireMembership({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId: q.organizationId,
        });
        orgId = q.organizationId;
      }
      if (billingConfig.billingSubject === 'org' && orgId === undefined) {
        throw new RekeyError({
          statusCode: 400,
          code: 'BILLING_ORGANIZATION_REQUIRED',
          message: 'This application bills per organization, so a trial is held against one.',
          fix: 'Pass `?organizationId=`, or sign the user in with an active organization.',
        });
      }
      if (billingConfig.billingSubject !== 'org' && q.organizationId !== undefined) {
        throw new RekeyError({
          statusCode: 400,
          code: 'BILLING_ORGANIZATION_NOT_ACCEPTED',
          message: 'This application bills per user, so `organizationId` does not apply.',
          fix: 'Omit `organizationId`, or switch the application to `billingSubject: "org"`.',
        });
      }

      // Paged in the DATABASE, not by fetching a fixed slab and slicing it. A
      // `take: 1000` with an in-memory slug filter answers `{items: []}` for a
      // real plan sorted past position 1000, and reports a `total` that
      // disagrees with `GET /plans`.
      const [window, total] = q.planSlug
        ? await (async () => {
            const row = await prisma.plan.findFirst({
              where: { applicationId: req.application!.id, slug: q.planSlug!, active: true },
              include: WITH_DEFAULT_PRICE,
            });
            const one = row === null ? null : await withDefaultPrice(row);
            return [one ? [one] : [], one ? 1 : 0] as const;
          })()
        : await Promise.all([
            billingService.listActivePlans(req.application!, { take, skip }),
            billingService.countActivePlans(req.application!),
          ]);

      const buyer = resolveBuyerCountry(req, q.country);
      // For one plan the answer is resolved against the provider its checkout
      // would get, which depends on the plan's currency. For the catalogue
      // there is one `provider` field, so it is the country's default.
      const onlyPlan = q.planSlug !== undefined ? window[0] : undefined;
      const provider = await pickProvider({
        application: req.application!,
        ...(buyer !== null && { country: buyer.country }),
        ...(onlyPlan !== undefined &&
          !costsNothing(onlyPlan) && {
            currency: onlyPlan.defaultPrice?.currency ?? reportingCurrency(req.application!),
          }),
      }).catch((e: unknown) => {
        throw e instanceof RekeyError && e.code === 'BILLING_PROVIDER_INBOUND_ONLY'
          ? inboundOnlyForTrials(req.application!.id, e)
          : e;
      });
      // Each plan against the provider its own checkout would go to. Only
      // plans whose answer depends on a provider are resolved. A plan whose
      // checkout would be refused (no provider can take it) keeps the default.
      const trialPlans = window.filter((plan) => (plan.trialDays ?? 0) > 0 && !isOneTimePlan(plan));
      const who = {
        application: req.application!,
        endUserId: req.endUser!.id,
        beneficiaryOrgId: orgId,
        buyer,
        callerIsSecretKey: req.authKind === 'secret',
      };
      // Read once for every plan, so the cost does not grow with the catalogue.
      const rows = trialPlans.length > 0 ? await loadCheckoutPreviewRows(who, trialPlans) : null;
      const providerByPlan = new Map<string, TrialProvider>();
      await Promise.all(
        trialPlans.map(async (plan) => {
          const own = await previewCheckoutProvider({ ...who, plan, rows: rows! }).catch((e: unknown) => {
            if (e instanceof RekeyError) return null;
            throw e;
          });
          if (own !== null) {
            providerByPlan.set(plan.slug, { provider: own, runsTrials: getModule(own)?.capabilities.trials === true });
          }
        }),
      );
      const items = await resolveTrialEligibility({
        applicationId: req.application!.id,
        plans: window,
        providerByPlan,
        subjectKey: trialSubjectKey({
          billingSubject: billingConfig.billingSubject,
          endUserId: req.endUser!.id,
          beneficiaryOrgId: orgId ?? null,
        }),
        policy: billingConfig.trialPolicy,
        provider,
        providerRunsTrials: getModule(provider)?.capabilities.trials === true,
      });

      return {
        success: true,
        data: { ...paged(items, total, take, skip), policy: billingConfig.trialPolicy, provider },
      };
    },
  );

  /**
   * Self-serve activation of the Application's free tier.
   *
   * Separate from `/checkout` rather than a branch inside it, because it is a
   * different act: a checkout asks a provider to move money and returns a URL to
   * send the buyer to, and this moves no money, contacts nobody, and finishes
   * synchronously. #392 is the reason there is no provider involved at all, a
   * provider answers "charge once" and "start recurring later", and a free plan
   * asks neither.
   *
   * Gated on the buyer's own token, not on the Application key alone. The actor
   * is the beneficiary, which is what separates this from the operator grant in
   * `billing-admin.routes.ts` and its warning about entitlement created on
   * somebody's say-so: nobody here can put anybody else on anything, and the one
   * plan reachable is the one the operator nominated as free.
   */
  app.post(
    '/subscribe',
    {
      config: { idempotency: true },
      onRequest: [
        requirePublishableOrSecretKey,
        requireBillingEnabled,
        requireScope('billing:write'),
        requireUserSession,
      ],
      schema: {
        tags: ['Public · Billing'],
        summary: "Put the calling end-user on the Application's free tier",
        description:
          "Activates the Application's nominated free plan (`billingConfig.defaultPlanSlug`) for " +
          'the calling end-user. No payment provider is involved and none needs to be configured: ' +
          'the plan costs nothing, so there is no money to move.\n\n' +
          'This is how a freemium product gives a new signup their included credits, licence or ' +
          'quota. `defaultPlanSlug` alone covers only the read-time half (feature flags and ' +
          'included usage); CREDIT and LICENSE entitlements are stateful and need a real ' +
          'subscription, which is what this creates.\n\n' +
          '**Idempotent.** A caller already entitled on that plan gets `200` and ' +
          '`activated: false`, with nothing written, re-provisioned or re-announced. A first ' +
          'activation answers `201` and emits `subscription.activated` through the same outbox a ' +
          'paid activation uses.\n\n' +
          '**Once per person when the plan hands over value.** A free plan carrying a CREDIT or ' +
          'LICENSE entitlement can be claimed once per calling end-user, across their personal ' +
          'account and every organization they administer. Activating it again for the ' +
          'beneficiary that holds the claim, after a cancellation, is allowed and issues nothing ' +
          'new. Any other beneficiary is refused with `409 BILLING_FREE_TIER_ALREADY_CLAIMED`, or ' +
          'with `409 BILLING_SUBSCRIPTION_SUBJECT_CONFLICT` when no claim was recorded but the ' +
          "caller's live subscription to the plan is billed to another beneficiary.\n\n" +
          '**FEATURE and USAGE only: every organization that asks.** On an Application that bills ' +
          'per organization, each call naming an organization records that organization\'s claim ' +
          'on the free tier (idempotent), and the org view of entitlements then applies the free ' +
          "plan's FEATURE flags and included USAGE quantity to it at read time. Its per-unit USAGE " +
          'price is not applied to organizations. A subscription is stored once per end-user and ' +
          'plan, so while the caller holds it live for one beneficiary, activating it for another ' +
          'answers `200` with `data: null`: nothing is stored for it beyond the claim. Another ' +
          "beneficiary's subscription is never returned. Organizations that never claimed the free " +
          'tier, and organizations on an Application that bills per user, get no free-tier fallback.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        body: {
          type: 'object',
          properties: {
            organizationId: {
              type: 'string',
              description:
                'Beneficiary organization, required when the Application bills per organization. ' +
                'The caller must be an OWNER or ADMIN of it. Defaults to the session\'s active ' +
                'organization when one is set.',
            },
            planSlug: {
              type: 'string',
              minLength: 1,
              maxLength: 40,
              description:
                'The free plan to start: any active plan with `isFree` true. Defaults to `billingConfig.defaultPlanSlug`.',
            },
          },
        },
        response: {
          200: ok(
            { nullable: true, allOf: [ref('SelfSubscription'), FREE_TIER_ACTIVATED] },
            'Already on the free tier; nothing changed. `null` when the organization is on a ' +
              'FEATURE or USAGE free tier through its claim, with no subscription row of its own.',
          ),
          201: ok({ allOf: [ref('SelfSubscription'), FREE_TIER_ACTIVATED] }, 'Now on the free tier.'),
          ...errs({
            400:
              'BILLING_ORGANIZATION_REQUIRED: the Application bills per organization and none ' +
              'was named or active on the session.',
            ...USER_WRITE_GATE_ERRORS,
            404:
              'BILLING_NO_FREE_PLAN: the Application nominates no default plan, so there is no ' +
              'free tier to join; or ORGANIZATION_NOT_FOUND: no such organization here.',
            409:
              'BILLING_FREE_PLAN_NOT_FREE: the nominated default plan charges money, on its ' +
              'amount or per metered unit, so it cannot be self-activated. Use POST ' +
              '/api/v1/billing/checkout. Or BILLING_FREE_TIER_ALREADY_CLAIMED: the plan grants ' +
              'credits or a licence and the caller already claimed it for another beneficiary. ' +
              'Or BILLING_SUBSCRIPTION_SUBJECT_CONFLICT: the plan grants credits or a licence and ' +
              'the caller already holds it live for a different billing subject (another ' +
              'organization, or their personal account). Or BILLING_REQUIRED_PLAN_NOT_HELD: the ' +
              'plan has a `requiresPlan` this billing subject does not currently hold.',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = z
        .object({ organizationId: z.string().min(1).optional(), planSlug: z.string().min(1).max(40).optional() })
        .parse(req.body ?? {});
      // Explicit beats the session's active org, and an absent one falls back to
      // it, matching how `GET /billing/entitlements` resolves the same subject.
      const organizationId = body.organizationId ?? req.activeOrganizationId;
      if (organizationId) {
        // Spending nothing is still acting for the org: it is the org's
        // entitlement, and only its OWNER/ADMIN may take it.
        await organizationsService.requireRole(
          { application: req.application!, actorEndUserId: req.endUser!.id, organizationId },
          ['OWNER', 'ADMIN'],
        );
      }
      const result = await subscriptionGrantsService.activateFreePlan({
        application: req.application!,
        endUserId: req.endUser!.id,
        ...(organizationId !== undefined && { organizationId }),
        ...(body.planSlug !== undefined && { planSlug: body.planSlug }),
      });
      return reply.status(result.activated ? 201 : 200).send({
        success: true,
        data: result.subscription && { ...toSelfSubscription(result.subscription), activated: result.activated },
      });
    },
  );

  // Public, list providers configured + enabled for the calling Application.
  // Front-ends use this to render a "Pay with..." picker. No user session
  // needed; this is the same trust level as /plans, so it accepts the
  // PUBLISHABLE key too (a browser-only / hosted-portal checkout can fetch the
  // picker list directly).
  app.get(
    '/providers',
    {
      onRequest: [requirePublishableOrSecretKey, requireBillingEnabled, requireScope('billing:read')],
      schema: {
        tags: ['Public · Billing'],
        summary: 'List enabled billing providers for the calling application',
        description:
          'Returns providers configured + enabled for this Application, in the order ' +
          'the router prefers them for the buyer\'s country. `routedProvider` is the one a checkout ' +
          'that names no provider is sent to. The country is `?country=`; for a browser caller a ' +
          'country vouched by a trusted proxy wins over it. It does not judge a plan\'s `requiresPlan`; ' +
          '`POST /billing/coupons/validate` and checkout do.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        querystring: {
          type: 'object',
          properties: {
            country: {
              type: 'string',
              pattern: COUNTRY_INPUT.source,
              description:
                "The buyer's country, ISO 3166-1 alpha-2. From a secret key it is taken as fact. " +
                'From a publishable key it is a hint, used only when no trusted proxy vouched for one.',
            },
            planSlug: {
              type: 'string',
              minLength: 1,
              maxLength: 40,
              description:
                'List only the providers a checkout of this plan accepts for this buyer, each judged at the ' +
                'price that checkout would charge (a plan can have a local price), and make `routedProvider` ' +
                'the one a checkout of it that names no provider is sent to. Without it a provider restricted ' +
                'to other currencies is listed too.',
            },
          },
        },
        response: {
          // Not okArray/okPage: the payload is `{country, providers}`, not a
          // bare list, and `providers` is bounded by construction (the fixed
          // provider registry, at most a handful of entries), not tenant data.
          200: ok(
            {
              type: 'object',
              properties: {
                country: { type: 'string', nullable: true, description: 'ISO 3166-1 alpha-2, or null when unresolvable.' },
                countrySource: {
                  type: 'string',
                  nullable: true,
                  enum: ['declared', 'vouched', 'hint', null],
                  description:
                    '`declared`: a secret-key caller said so. `vouched`: a trusted proxy or the portal ' +
                    'forwarded it. `hint`: a browser caller or an unverified CDN header said so.',
                },
                routedProvider: {
                  type: 'string',
                  nullable: true,
                  description: 'The provider a checkout that names none is routed to. Preselect it in a picker.',
                },
                providers: { type: 'array', items: ref('BillingProviderInfo') },
              },
              required: ['country', 'countrySource', 'routedProvider', 'providers'],
            },
            'Providers configured + enabled for this application, geo-ordered.',
          ),
          ...errs(READ_GATE_ERRORS),
        },
      },
    },
    async (req) => {
      const query = req.query as { country?: string; planSlug?: string };
      const buyer = resolveBuyerCountry(req, query.country);
      const country = buyer?.country;
      // "Where can I pay" is the question; an inbound-only provider is not an
      // answer to it, so it is left out even when configured and enabled.
      const configured = await billingCredentialsService.listCheckoutEnabled(req.application!.id, country);
      // With a plan named, only the providers its checkout would accept at the
      // price this caller would be charged: a picker must not offer one the
      // checkout would then refuse.
      // An unknown or inactive slug filters nothing: a public list must not
      // tell a caller which slugs exist.
      const plan =
        query.planSlug === undefined
          ? null
          : await prisma.plan
              .findFirst({
                where: { applicationId: req.application!.id, slug: query.planSlug, active: true },
                include: WITH_DEFAULT_PRICE,
              })
              .then((row) => (row === null ? null : withDefaultPrice(row)));
      const forPlan =
        plan === null
          ? null
          : await planProviders({
              application: req.application!,
              plan,
              buyer,
              callerIsSecretKey: req.authKind === 'secret',
              configured,
            });
      const visible = forPlan === null ? configured : forPlan.accepted;
      return {
        success: true,
        data: {
          country: country ?? null,
          countrySource: buyer?.source ?? null,
          routedProvider: forPlan === null ? (configured[0]?.provider ?? null) : forPlan.routed,
          // P4 discovery additions (label/docsUrl/capabilities) are ADDITIVE,
          // the original three fields and the geo-router ordering are pinned
          // by SDK + portal consumers and must not change.
          providers: visible.map((p) => {
            const m = getModule(p.provider);
            return {
              provider: p.provider,
              priority: p.priority,
              countries: p.countries,
              currencies: p.currencies,
              ...(m !== undefined && {
                label: m.display.label,
                docsUrl: m.display.docsUrl,
                capabilities: m.capabilities,
              }),
            };
          }),
        },
      };
    },
  );
}
