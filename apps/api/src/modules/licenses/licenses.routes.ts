/**
 * License management routes.
 *
 * Tenant operator surface (under /api/v1/tenant/applications/:id/licenses)
 * lives in tenant-applications.routes.ts to keep all tenant-scoped
 * resources in one place.
 *
 * THIS file ships the public verification endpoint
 * (POST /api/v1/licenses/verify), that's what the customer's software
 * calls at startup with the raw license key + a machine fingerprint, and
 * the signed-in end-user's own list (GET /api/v1/users/me/licenses) with each
 * licence's machines, which they can free a seat from.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { licensesService } from './licenses.service.js';
import { licensesSelfService } from './licenses-self.service.js';
import { isDeviceBlocked, issueLicenseFile, refreshLicenseFile } from './license-file.service.js';
import { requirePublishableOrSecretKey, requireScope, requireScopeByMethod } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { licenseRateLimit } from '../../lib/rate-limit.js';
import { ok, okPage, errs, ref } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { resolveSelfBillingSubject } from '../billing/self-subject.js';

const VerifyBody = z.object({
  key: z.string().min(1).max(256),
  machineFingerprint: z.string().min(1).max(256),
  label: z.string().min(1).max(120).optional(),
});

const KeyAndMachineBody = z.object({
  key: z.string().min(1).max(256),
  machineFingerprint: z.string().min(1).max(256),
});

const PUBLIC_LICENSE_ERRORS = {
  400: 'VALIDATION_ERROR: the body failed schema validation.',
  401:
    'API_KEY_MISSING / API_KEY_INVALID: the secret key is missing, malformed, or ' +
    'unknown/revoked/expired; or PUBLISHABLE_KEY_INVALID: the publishable key is ' +
    'unknown or has rotated out.',
  403:
    "IP_NOT_ALLOWED: caller IP outside the secret key's allowlist; or " +
    "ORIGIN_NOT_ALLOWED: the Origin is outside the publishable key's CORS allowlist; " +
    'or BILLING_DISABLED: billing is not enabled for this application; or ' +
    'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks the `billing:write` scope.',
  429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
} as const;

export async function licensesPublicRoutes(app: FastifyInstance): Promise<void> {
  // A desktop/client app verifies its own license at startup with no backend,
  // so this accepts the publishable key (or a secret key). The actual
  // entitlement bearer is the license `key` in the body, the publishable key
  // only identifies which Application's licenses to check against.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireBillingEnabled);
  // /verify both reads license state and writes activation rows; treat as
  // billing:write since licenses are a billing-tier artefact (publishable
  // requests are pre-authorized by route membership).
  app.addHook('onRequest', requireScope('billing:write'));

  // Per (application, IP) bucket for both licence routes, see
  // licenseRateLimitKey. 60/min covers an office launching at nine and bounds
  // a key guesser to one attempt a second per address.
  const LICENSE_RATE_LIMIT = licenseRateLimit(60);

  app.post(
    '/verify',
    {
      config: { rateLimit: LICENSE_RATE_LIMIT },
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Verify a license key + record an activation for this machine',
        description:
          'Returns { ok, license?, licenseFile?, reason? }. `ok=false` is intentional for invalid licenses, ' +
          'the customer\'s software loops on this and we want a deterministic body, not an HTTP error. ' +
          'On `ok=true`, `licenseFile` is a signed offline licence file bound to this machine; keep it ' +
          'and renew it with /refresh before its `leaseUntil`. It is absent when an operator blocked ' +
          'this machine, or when the server could not sign one.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['key', 'machineFingerprint'],
          properties: {
            key: { type: 'string', minLength: 1, maxLength: 256 },
            machineFingerprint: { type: 'string', minLength: 1, maxLength: 256 },
            label: { type: 'string', minLength: 1, maxLength: 120 },
          },
        },
        response: {
          // Always 200, `verify()` never throws for an invalid/expired/
          // revoked/seats-exhausted license; `ok: false` + `reason` IS the
          // deterministic failure body the description promises.
          200: ok(ref('LicenseVerifyResult'), 'Verification outcome, check `ok` before `license`.'),
          ...errs(PUBLIC_LICENSE_ERRORS),
        },
      },
    },
    async (req) => {
      const body = VerifyBody.parse(req.body);
      const result = await licensesService.verify({
        applicationId: req.application!.id,
        rawKey: body.key,
        machineFingerprint: body.machineFingerprint,
        ...(body.label !== undefined && { label: body.label }),
      });
      if (!result.ok) return { success: true, data: result };
      if (await isDeviceBlocked(result.license!.applicationId, body.machineFingerprint)) {
        return { success: true, data: result };
      }
      // The seat is already taken, so a signing failure must not turn a valid
      // licence into a 500 for callers that never read the file.
      try {
        const licenseFile = await issueLicenseFile(result.license!, body.machineFingerprint);
        return { success: true, data: { ...result, licenseFile } };
      } catch (err) {
        req.log.error({ err }, 'licence file signing failed; verify answered without a file');
        return { success: true, data: result };
      }
    },
  );

  app.post(
    '/refresh',
    {
      config: { rateLimit: LICENSE_RATE_LIMIT },
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Get a new offline licence file for a machine that holds a seat',
        description:
          'Signs a fresh licence file with a new lease. Never takes a seat: the machine must have ' +
          'activated through /verify and not released its seat since, otherwise `ok=false` with ' +
          '`reason: "not_activated"`. A revoked, expired or suspended licence gets no file, so the ' +
          'lease is the longest a device keeps working after losing its licence. Same deterministic ' +
          'body as /verify, never an HTTP error for an invalid licence.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['key', 'machineFingerprint'],
          properties: {
            key: { type: 'string', minLength: 1, maxLength: 256 },
            machineFingerprint: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
        response: {
          200: ok(ref('LicenseRefreshResult'), 'Outcome, check `ok` before `licenseFile`.'),
          ...errs(PUBLIC_LICENSE_ERRORS),
        },
      },
    },
    async (req) => {
      const body = KeyAndMachineBody.parse(req.body);
      const result = await refreshLicenseFile({
        applicationId: req.application!.id,
        rawKey: body.key,
        machineFingerprint: body.machineFingerprint,
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/deactivate',
    {
      config: { rateLimit: LICENSE_RATE_LIMIT },
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Give back the seat this machine holds on a license',
        description:
          'The counterpart to /verify: the customer\'s software calls it before a re-image or on ' +
          'uninstall so the seat is free for the next machine. Same deterministic body, `ok=false` ' +
          '+ `reason` for an unknown, revoked or expired key, never an HTTP error. Idempotent: ' +
          '`released` is false when the machine held no seat. A later /verify from the same ' +
          'machine reactivates the seat in place if one is free.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['key', 'machineFingerprint'],
          properties: {
            key: { type: 'string', minLength: 1, maxLength: 256 },
            machineFingerprint: { type: 'string', minLength: 1, maxLength: 256 },
          },
        },
        response: {
          200: ok(ref('LicenseDeactivateResult'), 'Outcome, check `ok` before `released`.'),
          ...errs({
            400: 'VALIDATION_ERROR: the body failed schema validation.',
            401:
              'API_KEY_MISSING / API_KEY_INVALID: the secret key is missing, malformed, or ' +
              'unknown/revoked/expired; or PUBLISHABLE_KEY_INVALID: the publishable key is ' +
              'unknown or has rotated out.',
            403:
              "IP_NOT_ALLOWED: caller IP outside the secret key's allowlist; or " +
              "ORIGIN_NOT_ALLOWED: the Origin is outside the publishable key's CORS allowlist; " +
              'or BILLING_DISABLED: billing is not enabled for this application; or ' +
              'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks the `billing:write` scope.',
            429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req) => {
      const body = KeyAndMachineBody.parse(req.body);
      const result = await licensesService.deactivate({
        applicationId: req.application!.id,
        rawKey: body.key,
        machineFingerprint: body.machineFingerprint,
      });
      return { success: true, data: result };
    },
  );
}

/**
 * `GET /api/v1/users/me/licenses`: the signed-in end-user's own licences.
 *
 * Same credential tier as the other self-service billing reads
 * (`GET /billing/entitlements`): publishable or secret key plus the user
 * token, `billing:read` for a secret key, billing enabled. The token is the
 * authorizer and there is no id to aim it at anyone else.
 */
const SelfLicensesQuery = PaginationQuery.extend({ organizationId: z.string().min(1).optional() });
const LicenseParam = z.object({ licenseId: z.string().min(1) });
const ActivationParam = LicenseParam.extend({ activationId: z.string().min(1) });

const SELF_ERRORS = {
  401:
    'API_KEY_MISSING / API_KEY_INVALID / PUBLISHABLE_KEY_INVALID: the Application key is ' +
    'missing or unknown; or USER_TOKEN_MISSING / USER_TOKEN_INVALID / ' +
    'USER_TOKEN_WRONG_APPLICATION / IMPERSONATION_SESSION_ENDED: the user JWT is missing, ' +
    'invalid, issued by another Application, or its impersonation has ended.',
  403:
    "IP_NOT_ALLOWED: a secret-key caller's IP is outside the allowlist; or " +
    "ORIGIN_NOT_ALLOWED: a publishable-key caller's Origin is outside the CORS allowlist; " +
    'or BILLING_DISABLED: billing is not enabled for this application; or ' +
    'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks `billing:read` (GET) or `billing:write` (DELETE).',
  429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
} as const;

export async function licensesSelfRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireBillingEnabled);
  app.addHook('onRequest', requireScopeByMethod({ read: 'billing:read', write: 'billing:write' }));
  app.addHook('onRequest', requireUserSession);

  app.get(
    '/',
    {
      schema: {
        tags: ['Public · Licenses'],
        summary: "List the current end-user's licences",
        description:
          'Every licence issued to the caller (personal, and any they bought for a team), newest ' +
          'first. In an org-billed Application (`billingSubject: "org"`) whose session acts for an ' +
          'organization the caller still belongs to, the licences pooled to that organization are ' +
          'included too, whoever bought them: the same subject `include=entitlements` resolves. ' +
          'Pass `?organizationId=` (member-only) to include that organization\'s pooled licences ' +
          'instead. No raw keys: only a hash of each key is stored, so a row carries its display ' +
          "`keyPrefix`. The operator's licence `metadata` is not on this surface.",
        security: [{ publishableKey: [], userToken: [] }, { apiKey: [], userToken: [] }],
        querystring: {
          type: 'object',
          properties: { organizationId: { type: 'string' }, ...paginationJsonSchema },
        },
        response: {
          200: okPage(ref('EndUserLicense'), "A page of the end-user's licences."),
          ...errs({
            400: 'BAD_REQUEST: `limit` or `offset` is out of range.',
            401:
              'API_KEY_MISSING / API_KEY_INVALID / PUBLISHABLE_KEY_INVALID: the Application key is ' +
              'missing or unknown; or USER_TOKEN_MISSING / USER_TOKEN_INVALID / ' +
              'USER_TOKEN_WRONG_APPLICATION / IMPERSONATION_SESSION_ENDED: the user JWT is missing, ' +
              'invalid, issued by another Application, or its impersonation has ended.',
            403:
              "IP_NOT_ALLOWED: a secret-key caller's IP is outside the allowlist; or " +
              "ORIGIN_NOT_ALLOWED: a publishable-key caller's Origin is outside the CORS allowlist; " +
              'or BILLING_DISABLED: billing is not enabled for this application; or ' +
              'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks `billing:read`; or ' +
              'ORGANIZATION_NOT_MEMBER: `organizationId` names an organization the caller is not a ' +
              'member of.',
            429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req) => {
      const q = SelfLicensesQuery.parse(req.query);
      const { take, skip } = parsePagination(q);
      // The rule every self read shares: an explicit organization is
      // member-only, otherwise the session's subject. The caller's own licences
      // are listed either way; an organization adds its pool.
      const subject = await resolveSelfBillingSubject(req, q.organizationId);
      const organizationId = 'organizationId' in subject ? subject.organizationId : undefined;
      const { items, total } = await licensesService.listForEndUser(req.application!.id, req.endUser!.id, {
        ...(organizationId && { organizationId }),
        take,
        skip,
      });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.get(
    '/:licenseId/activations',
    {
      schema: {
        tags: ['Public · Licenses'],
        summary: 'List the machines on one of your licences',
        description:
          'Every machine that verified the licence, those holding a seat (`ACTIVE`) first. The ' +
          'licence must be issued to the caller or pooled to an organization they belong to; any ' +
          'other id is 404. The fingerprint is shortened to `fingerprintHint`.',
        security: [{ publishableKey: [], userToken: [] }, { apiKey: [], userToken: [] }],
        params: { type: 'object', properties: { licenseId: { type: 'string' } }, required: ['licenseId'] },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('EndUserLicenseActivation'), "A page of the licence's machines."),
          ...errs({
            ...SELF_ERRORS,
            404: 'LICENSE_NOT_FOUND: the licence is not issued to the caller nor pooled to an organization they belong to.',
          }),
        },
      },
    },
    async (req) => {
      const { licenseId } = LicenseParam.parse(req.params);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await licensesSelfService.listActivationsForEndUser({
        applicationId: req.application!.id,
        endUserId: req.endUser!.id,
        licenseId,
        take,
        skip,
      });
      return {
        success: true,
        data: paged(
          items.map((a) => ({
            ...a,
            firstSeenAt: a.firstSeenAt.toISOString(),
            lastSeenAt: a.lastSeenAt.toISOString(),
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.delete(
    '/:licenseId/activations/:activationId',
    {
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Free the seat a machine holds on one of your licences',
        description:
          'Gives the seat back without the licence key, for a machine the customer no longer has. ' +
          'Same policy and `license.deactivated` webhook (`releasedBy: "end_user"`) as POST ' +
          '/licenses/deactivate, and the same body: `ok: false` with `reason` for a revoked or ' +
          'expired licence, `released: false` when the machine held no seat. A personal licence is ' +
          "its holder's to manage; one pooled to an organization needs that organization's OWNER " +
          'or ADMIN tier.',
        security: [{ publishableKey: [], userToken: [] }, { apiKey: [], userToken: [] }],
        params: {
          type: 'object',
          properties: { licenseId: { type: 'string' }, activationId: { type: 'string' } },
          required: ['licenseId', 'activationId'],
        },
        response: {
          200: ok(ref('LicenseDeactivateResult'), 'Outcome, check `ok` before `released`.'),
          ...errs({
            ...SELF_ERRORS,
            403:
              `${SELF_ERRORS[403]} Or ORGANIZATION_ROLE_INSUFFICIENT: the licence is pooled to an ` +
              'organization where the caller is on the MEMBER tier; or ORGANIZATION_ROLE_DISABLED: ' +
              "the caller's role there is switched off.",
            404:
              'LICENSE_NOT_FOUND: the licence is not issued to the caller nor pooled to an organization ' +
              'they belong to; or LICENSE_ACTIVATION_NOT_FOUND: no activation with that id on the licence.',
          }),
        },
      },
    },
    async (req) => {
      const { licenseId, activationId } = ActivationParam.parse(req.params);
      const result = await licensesSelfService.releaseActivationForEndUser({
        applicationId: req.application!.id,
        endUserId: req.endUser!.id,
        licenseId,
        activationId,
      });
      return { success: true, data: result };
    },
  );
}
