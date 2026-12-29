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
 * licence's machines, which they can free a seat from, and a new key for a
 * licence of theirs.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { licensesService, toEndUserLicense } from './licenses.service.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { licensesSelfService } from './licenses-self.service.js';
import { startLicenseTrial } from './license-trials.service.js';
import { issueLicenseFile, refreshLicenseFile } from './license-file.service.js';
import { subscriptionEndedAmong } from './licence-ends-with-subscription.js';
import { requirePublishableOrSecretKey, requireScope, requireScopeByMethod } from '../../middleware/api-key-auth.js';
import { requireBillingEnabled } from '../../middleware/billing-enabled.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { attributedAuthClientIp, authRateLimit, licenseRateLimit } from '../../lib/rate-limit.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { ok, okPage, errs, ref } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { resolveSelfBillingSubject } from '../billing/self-subject.js';

const KeyAndMachineBody = z.object({
  key: z.string().min(1).max(256),
  machineFingerprint: z.string().min(1).max(256),
});

const RefreshBody = KeyAndMachineBody.extend({
  appVersion: z.string().optional(),
  os: z.string().optional(),
});

const VerifyBody = RefreshBody.extend({ label: z.string().min(1).max(120).optional() });

const TrialBody = z.object({
  planSlug: z.string().min(1).max(40),
  fingerprint: z.string().min(1).max(256),
  label: z.string().min(1).max(120).optional(),
});

const APP_DETAILS_JSON_SCHEMA = {
  appVersion: {
    type: 'string',
    description:
      'The version of the app making the call, shown to the operator beside this machine. Cut to 64 ' +
      'characters; characters other than letters, digits, spaces and `. _ + - ( ) /` are dropped, never refused.',
  },
  os: {
    type: 'string',
    description: 'The operating system the app runs on, such as `windows` or `darwin`. Tidied like `appVersion`.',
  },
} as const;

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
            ...APP_DETAILS_JSON_SCHEMA,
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
      const { result, deviceBlocked } = await licensesService.verifyOnMachine({
        applicationId: req.application!.id,
        rawKey: body.key,
        machineFingerprint: body.machineFingerprint,
        ...(body.label !== undefined && { label: body.label }),
        appVersion: body.appVersion,
        os: body.os,
      });
      if (!result.ok || deviceBlocked) return { success: true, data: result };
      // The seat is already taken, so a signing failure must not turn a valid
      // licence into a 500 for callers that never read the file.
      try {
        const licenseFile = await issueLicenseFile(result.license!, body.machineFingerprint, new Date(), req.application!);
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
            ...APP_DETAILS_JSON_SCHEMA,
          },
        },
        response: {
          200: ok(ref('LicenseRefreshResult'), 'Outcome, check `ok` before `licenseFile`.'),
          ...errs(PUBLIC_LICENSE_ERRORS),
        },
      },
    },
    async (req) => {
      const body = RefreshBody.parse(req.body);
      const result = await refreshLicenseFile({
        applicationId: req.application!.id,
        rawKey: body.key,
        machineFingerprint: body.machineFingerprint,
        appVersion: body.appVersion,
        os: body.os,
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/trial',
    {
      config: { rateLimit: LICENSE_RATE_LIMIT },
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Start a free trial on this machine, with no account',
        description:
          'Starts the trial a LICENSE plan offers with `licenseTrialDays` and returns a signed licence ' +
          'file whose `policy` is `trial` and whose lease ends with the trial. Later calls from the same ' +
          'machine return the same trial with the same end date and a fresh file. A machine gets one trial ' +
          'per product, whichever plan it asks for; once it has ended the answer is 403 `LICENSE_TRIAL_ENDED`, ' +
          'with `details.buyUrl` when the hosted portal is on. A trial holds no seat and issues no key.',
        security: [{ apiKey: [] }, { publishableKey: [] }],
        body: {
          type: 'object',
          required: ['planSlug', 'fingerprint'],
          properties: {
            planSlug: { type: 'string', minLength: 1, maxLength: 40 },
            fingerprint: {
              type: 'string',
              minLength: 1,
              maxLength: 256,
              description: 'The fingerprint this machine would send to /verify as `machineFingerprint`.',
            },
            label: { type: 'string', minLength: 1, maxLength: 120 },
          },
        },
        response: {
          200: ok(ref('LicenseTrialStart'), "This machine's trial and its licence file."),
          ...errs({
            ...PUBLIC_LICENSE_ERRORS,
            400: `${PUBLIC_LICENSE_ERRORS[400]} Or LICENSE_TRIAL_NOT_OFFERED: the plan has no such trial.`,
            403:
              `${PUBLIC_LICENSE_ERRORS[403]} Or LICENSE_TRIAL_ENDED: this machine has used its trial; or ` +
              'DEVICE_BLOCKED: an operator blocked this machine.',
            404: 'PLAN_NOT_FOUND: no plan with that slug on this Application.',
            429:
              'RATE_LIMITED: too many requests; or LICENSE_TRIAL_LIMIT_REACHED: too many new trials today ' +
              'from this network address or for this product. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req) => {
      const body = TrialBody.parse(req.body);
      const started = await startLicenseTrial({
        application: req.application!,
        ...body,
        clientIp: attributedAuthClientIp(req),
      });
      return { success: true, data: { ok: true, ...started } };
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
    'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks `billing:read` (GET) or `billing:write` (POST, DELETE).',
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
      const ended = await subscriptionEndedAmong(items.map((l) => l.id));
      const marked = items.map((l) => (ended.has(l.id) ? { ...l, subscriptionEnded: true } : l));
      return { success: true, data: paged(marked, total, take, skip) };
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

  app.get(
    '/:licenseId/key',
    {
      config: { rateLimit: authRateLimit(20) },
      preHandler: refuseWhileImpersonating("read this account's licence key"),
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Read the key of one of your licences',
        description:
          'Returns the licence\'s current key in `key`. Nothing changes: the key keeps working and every ' +
          'machine stays activated, so this is how a holder who lost their key gets it back. Rekey keeps an ' +
          'encrypted copy of each key it issues from 4.0 on; a licence from before, or one whose key was ' +
          'imported, answers 409 `LICENSE_KEY_NOT_STORED` and is replaced with POST on the same path. A ' +
          "licence pooled to an organization needs that organization's OWNER or ADMIN tier. An operator " +
          'impersonation session is refused.',
        security: [{ publishableKey: [], userToken: [] }, { apiKey: [], userToken: [] }],
        params: { type: 'object', properties: { licenseId: { type: 'string' } }, required: ['licenseId'] },
        response: {
          200: ok(ref('EndUserLicenseKey'), 'The current key. `activationsReset` is always 0 here.'),
          ...errs({
            ...SELF_ERRORS,
            403:
              `${SELF_ERRORS[403]} Or ORGANIZATION_ROLE_INSUFFICIENT: the licence is pooled to an ` +
              'organization where the caller is on the MEMBER tier; or IMPERSONATION_ACTION_FORBIDDEN: the ' +
              'token is an operator impersonation session.',
            404: 'LICENSE_NOT_FOUND: the licence is not issued to the caller nor pooled to an organization they belong to.',
            409: 'LICENSE_KEY_NOT_STORED: no copy of the key was kept; or LICENSE_REVOKED: the licence was revoked.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { licenseId } = LicenseParam.parse(req.params);
      const { license, rawKey } = await licensesSelfService.currentKeyForEndUser({
        applicationId: req.application!.id,
        endUserId: req.endUser!.id,
        licenseId,
      });
      void recordSecurityEvent({
        type: 'license.key_read_by_holder',
        actorType: 'end_user',
        actorId: req.endUser!.id,
        tenantId: req.application!.tenantId,
        applicationId: req.application!.id,
        ...requestContext(req),
        metadata: { licenseId, keyPrefix: license.keyPrefix },
      });
      void reply.header('Cache-Control', 'no-store');
      const { keyHash: _keyHash, ...publicLicense } = license;
      return { success: true, data: { license: toEndUserLicense(publicLicense), key: rawKey, activationsReset: 0 } };
    },
  );

  app.post(
    '/:licenseId/key',
    {
      // Each call ends the previous key, so nobody needs many a minute.
      config: { rateLimit: authRateLimit(5) },
      preHandler: refuseWhileImpersonating("replace this account's licence key"),
      schema: {
        tags: ['Public · Licenses'],
        summary: 'Get a new key for one of your licences',
        description:
          'Mints a new key for the licence and returns it in `key`, this once: only a hash is stored. ' +
          'A licence bought through checkout is issued without showing its key to anyone, so this is how ' +
          'its buyer gets one, and how a lost key is replaced. The previous key stops working and every ' +
          'machine activated with it must activate again (`activationsReset` says how many). A personal ' +
          "licence is its holder's to manage; one pooled to an organization needs that organization's " +
          'OWNER or ADMIN tier. An operator impersonation session is refused.',
        security: [{ publishableKey: [], userToken: [] }, { apiKey: [], userToken: [] }],
        params: { type: 'object', properties: { licenseId: { type: 'string' } }, required: ['licenseId'] },
        response: {
          200: ok(ref('EndUserLicenseKey'), 'The new key. It cannot be read again.'),
          ...errs({
            ...SELF_ERRORS,
            403:
              `${SELF_ERRORS[403]} Or ORGANIZATION_ROLE_INSUFFICIENT: the licence is pooled to an ` +
              'organization where the caller is on the MEMBER tier; or ORGANIZATION_ROLE_DISABLED: ' +
              "the caller's role there is switched off; or IMPERSONATION_ACTION_FORBIDDEN: the token is " +
              'an operator impersonation session.',
            404: 'LICENSE_NOT_FOUND: the licence is not issued to the caller nor pooled to an organization they belong to.',
            409: 'LICENSE_REVOKED: the licence was revoked, so it gets no new key.',
          }),
        },
      },
    },
    async (req) => {
      const { licenseId } = LicenseParam.parse(req.params);
      const result = await licensesSelfService.replaceKeyForEndUser({
        applicationId: req.application!.id,
        endUserId: req.endUser!.id,
        licenseId,
      });
      void recordSecurityEvent({
        type: 'license.key_replaced_by_holder',
        actorType: 'end_user',
        actorId: req.endUser!.id,
        tenantId: req.application!.tenantId,
        applicationId: req.application!.id,
        ...requestContext(req),
        metadata: { licenseId, keyPrefix: result.license.keyPrefix, activationsReset: result.activationsReset },
      });
      return {
        success: true,
        data: {
          license: toEndUserLicense(result.license),
          key: result.rawKey,
          activationsReset: result.activationsReset,
        },
      };
    },
  );
}
