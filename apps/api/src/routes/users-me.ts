/**
 * GET / PATCH /api/v1/users/me
 *
 * Returns, and now updates, the EndUser identified by the JWT in
 * `X-Rekey-User-Token`, scoped to the Application identified by the key in
 * `Authorization`.
 *
 * The PATCH exists because `EndUser.metadata` was readable and unwritable: the
 * schema advertises it as the place for display name, avatar and custom
 * fields, but every write path was operator-side, so an integrator could show
 * a profile and never let the user edit it. It is a self-service route in the
 * strictest sense, there is no id anywhere in it, so "someone else's record"
 * is not a request this route can express.
 *
 * This is the per-user counterpart to `/api/v1/me`, which returns the
 * *Application*. The two have deliberately DIFFERENT credential tiers, and the
 * difference is the point:
 *
 *   - This route takes the publishable key, because the end-user session is the
 *     authorizer and the response is that user's own record. A browser-only app
 *     reading its signed-in user's profile is the whole use case.
 *   - `/api/v1/me` stays secret-key-only, because it returns the Application's
 *     entire `authConfig` and `billingConfig`. Those are operator configuration,
 *     not user data, and handing them to anything holding a browser-shipped key
 *     would disclose the app's auth policy and billing setup.
 *
 * Nothing here needs redacting for a browser: `authService.getById` returns a
 * `PublicEndUser` (`passwordHash` stripped), and an erased user is rejected
 * before this handler runs, so `erasedBy` is always null on this path.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { organizationsService } from '../modules/organizations/organizations.service.js';
import { organizationRolesService } from '../modules/organization-roles/organization-roles.service.js';
import { requirePublishableOrSecretKey, requireScope } from '../middleware/api-key-auth.js';
import { assertMfaEnrolledUnlessImpersonating, requireUserSession } from '../middleware/user-session.js';
import { RekeyError } from '../lib/error.js';
import { authService } from '../modules/auth/auth.service.js';
import { eraseEndUser } from '../modules/tenant-applications/end-user-erasure.service.js';
import { prisma } from '../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../lib/security-events.js';
import { refuseWhileImpersonating } from '../middleware/impersonation.js';
import { authRateLimit } from '../lib/rate-limit.js';
import { CREDENTIAL_BODY_LIMIT } from '../lib/body-limits.js';
import { requestEmailChange } from '../modules/auth/email-change.js';
import { assertAccountProof, type AccountProofFields } from '../modules/auth/account-proof.js';
import { AuthConfigSchema, EmailChangeRequestSchema } from '@rekey.dev/shared-types';
import { ok, errs, ref } from '../lib/openapi.js';
import {
  ME_INCLUDED_PROPERTIES_SCHEMA,
  ME_INCLUDE_ERRORS,
  ME_INCLUDE_QUERYSTRING,
  ME_INCLUDE_SCOPES,
  parseMeInclude,
  resolveMeIncludes,
} from '../modules/auth/me-include.js';

// ---------------------------------------------------------------------------
// Shared error fragments, every route here sits behind
// requirePublishableOrSecretKey + requireScope('auth:read') + requireUserSession
// (see middleware/api-key-auth.ts, middleware/user-session.ts).
// ---------------------------------------------------------------------------

const USERS_ME_401 =
  'API_KEY_MISSING: no `Authorization: Bearer` header; or API_KEY_INVALID: the secret key is ' +
  'unknown, revoked, or expired; or PUBLISHABLE_KEY_INVALID: the publishable key is unknown or ' +
  'has rotated out of its grace window; or USER_TOKEN_MISSING: no `X-Rekey-User-Token` header; ' +
  'or USER_TOKEN_INVALID: the user token is invalid, expired, or signed with a different ' +
  'secret; or USER_TOKEN_WRONG_APPLICATION: the token was issued by a different Application; ' +
  'or IMPERSONATION_SESSION_ENDED: the impersonation session backing this token has ended.';

const USERS_ME_ERRORS = {
  401: USERS_ME_401,
  403:
    "IP_NOT_ALLOWED: a secret-key caller's IP is outside the Application's `ipAllowlist`; or " +
    "ORIGIN_NOT_ALLOWED: a publishable-key caller's `Origin` is outside `corsOrigins`; or " +
    'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks the required scope (`auth:read` for GET, ' +
    '`auth:read` + `auth:write` for PATCH).',
  404: 'END_USER_NOT_FOUND: the end-user behind this session no longer exists in this Application.',
  410: 'END_USER_ERASED: this end-user was erased (GDPR) and can no longer authenticate.',
  429: 'RATE_LIMITED: too many requests for this window. Honour the `Retry-After` header.',
} as const;

/**
 * `{...EndUser, activeOrganizationId, …}`, the shape both GET and PATCH return.
 *
 * This `allOf` was **unsatisfiable** until 2.0.0-rc.3. The `EndUser` component
 * is generated from `EndUserDtoSchema`, a `.strict()` zod object, and the
 * generator stamped `additionalProperties: false` on it. That made
 * `activeOrganizationId` simultaneously required by the second branch and
 * forbidden by the first: no JSON object could ever validate against this
 * declaration. `fromZod` (lib/openapi.ts) now strips the closed flag, those
 * components describe a floor, not a ceiling, which is what their own docblock
 * always claimed.
 *
 * The second branch also names the four fields the handler returns straight off
 * the Prisma row that `EndUserDto` does not model. They were undeclared before,
 * which under a closed schema was the same violation a second time.
 */
const END_USER_SELF_SCHEMA = {
  allOf: [
    ref('EndUser'),
    {
      type: 'object',
      properties: {
        activeOrganizationId: {
          type: 'string',
          nullable: true,
          description:
            "The organization this session is acting for, from the token's `oid` claim. " +
            'Null when the session has no active organization.',
        },
        activeOrganizationRole: {
          type: 'string',
          nullable: true,
          description:
            "The caller's role NAME inside the active organization. Null when there is no " +
            'active organization, or when membership lapsed since the token was minted. ' +
            'NOTE: this is a different axis from the sibling `role` field, which is ' +
            'application-wide and identical in every organization the user belongs to.',
        },
        activeOrganizationBaseRole: {
          type: 'string',
          enum: ['OWNER', 'ADMIN', 'MEMBER'],
          nullable: true,
          description:
            'The authority tier `activeOrganizationRole` maps to. Gate organization ' +
            'permissions on this, never on the role name and never on `role`.',
        },
        role: {
          type: 'string',
          description:
            "The end-user's APPLICATION-wide role: one value per (Application, end-user), " +
            'the same in every organization they belong to. For the organization-scoped role ' +
            'see `activeOrganizationRole`.',
        },
        updatedAt: { type: 'string', format: 'date-time' },
        erasedAt: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          description: 'Set when the record was erased under GDPR. Null for a live user.',
        },
        erasedBy: { type: 'string', nullable: true },
        hasPassword: {
          type: 'boolean',
          description: 'Whether this user has a password, so a client can offer "change" or "create". Never the hash.',
        },
      },
      required: [
        'activeOrganizationId',
        'activeOrganizationRole',
        'activeOrganizationBaseRole',
        'hasPassword',
        'role',
        'updatedAt',
      ],
    },
  ],
};

/** What GET returns: the self record plus whatever `?include=` asked for. */
const END_USER_SELF_WITH_INCLUDES_SCHEMA = {
  allOf: [...END_USER_SELF_SCHEMA.allOf, ME_INCLUDED_PROPERTIES_SCHEMA],
};

/**
 * Self-service write surface, a **closed** allowlist.
 *
 * `.strict()` matters as much as the field list: an unknown key is refused
 * loudly (400) rather than dropped silently, so an integrator who tries
 * `{ role: "admin" }` or `{ email: … }` learns immediately that this route
 * will never carry it, instead of shipping code that appears to work and
 * quietly does nothing. See `authService.updateSelf` for why the list is
 * closed rather than a deny-list.
 *
 * The allowlist is about the TOP level of the body. One key inside `metadata`
 * is reserved too, `oidc`, the OIDC identity claims, and refused on the same
 * loud-not-silent principle by `updateSelf`; see lib/oidc-profile.ts.
 */
const UpdateSelfBody = z
  .object({
    metadata: z.record(z.unknown()).nullable().optional(),
  })
  .strict();

/**
 * The self record both GET and PATCH return: the end-user row plus the
 * session's active organization and the caller's role in it. One builder, so
 * the PATCH cannot drift from the GET again (it returned
 * `activeOrganizationId` without the two role fields `END_USER_SELF_SCHEMA`
 * requires, and a typed client read `undefined`). Returns the role lookup too,
 * since the GET's includes reuse it.
 */
async function selfRecord<U extends { id: string }>(req: FastifyRequest, endUser: U) {
  const active = await organizationsService.activeRoleFor({
    applicationId: req.application!.id,
    endUserId: endUser.id,
    organizationId: req.activeOrganizationId,
  });
  return {
    active,
    record: {
      ...endUser,
      activeOrganizationId: req.activeOrganizationId ?? null,
      activeOrganizationRole: active?.role ?? null,
      activeOrganizationBaseRole: active?.baseRole ?? null,
      hasPassword: req.endUserHasPassword === true,
    },
  };
}

export async function usersMeRoutes(app: FastifyInstance): Promise<void> {
  // Order matters: requireUserSession depends on request.application, which the
  // key hook sets.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  // No-ops for a publishable request by design, a publishable key carries no
  // scopes, so route membership plus the session is what constrains it.
  app.addHook('onRequest', requireScope('auth:read'));
  app.addHook('onRequest', requireUserSession);

  app.get(
    '/',
    {
      config: { allowWithoutMfaEnrollment: true },
      schema: {
        tags: ['Public · Auth'],
        summary: 'Get the current end-user (resolved from the user JWT)',
        description:
          'Requires an Application key (publishable or secret, Authorization header) AND the ' +
          'user JWT (X-Rekey-User-Token header). Callable from a browser with the publishable ' +
          'key, since the JWT is the authorizer and the response is that user\'s own record. ' +
          'Refuses to return data if the JWT was issued by a different Application than the ' +
          'key represents. Note `GET /api/v1/me` is different: it returns the Application, ' +
          'including its whole authConfig and billingConfig, so it stays secret-key-only. ' +
          'Pass `?include=` to add entitlements, the bound device, the current subscription, ' +
          'the active organization or the caller\'s licences to the same response. With a ' +
          'secret key, `entitlements`, `subscription` and `licenses` also need `billing:read`.',
        querystring: ME_INCLUDE_QUERYSTRING,
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(END_USER_SELF_WITH_INCLUDES_SCHEMA, "The current end-user's own record."),
          ...errs({
            ...USERS_ME_ERRORS,
            400: ME_INCLUDE_ERRORS[400],
            403:
              USERS_ME_ERRORS[403] +
              ' With a secret key, API_KEY_SCOPE_INSUFFICIENT also when `include` asks for ' +
              'entitlements, subscription or licenses without `billing:read` (the scope of the ' +
              'routes that serve them). ' +
              ME_INCLUDE_ERRORS[403],
          }),
        },
      },
    },
    async (req, reply) => {
      const include = parseMeInclude(req.query);
      if (include.size > 0) await assertMfaEnrolledUnlessImpersonating(req, req.application!, req.endUser!.id);
      // Each value needs the scope of the route that already serves it, so a
      // narrow key cannot read here what it is refused there. A publishable
      // request carries no scopes and passes, as it does on those routes.
      for (const scope of new Set([...include].map((value) => ME_INCLUDE_SCOPES[value]))) {
        if (scope) await requireScope(scope)(req, reply);
      }
      const { active, record } = await selfRecord(req, req.endUser!);
      const included = await resolveMeIncludes(include, {
        endUser: req.endUser!,
        deviceId: req.deviceId,
        activeOrganizationId: req.activeOrganizationId,
        activeOrganizationRole: active,
        loadApplication: async () => req.application!,
      });
      return { success: true, data: { ...record, ...included } };
    },
  );

  app.patch(
    '/',
    {
      // Same credential tier as the GET (the plugin hooks above), plus
      // `auth:write`, the read scope must not buy a write, and this is the
      // posture every other user-session write route in the codebase uses
      // (see modules/organizations/organizations.routes.ts). It stays a no-op
      // for publishable callers for the reason given above: route membership,
      // not scopes, is what authorizes them, and this route's membership is
      // deliberate, a browser updating its own signed-in user's profile is
      // the whole use case.
      onRequest: requireScope('auth:write'),
      schema: {
        tags: ['Public · Auth'],
        summary: "Update the current end-user's own record",
        description:
          'Updates the EndUser identified by the X-Rekey-User-Token JWT. The token IS the ' +
          'authorizer, so this can only ever write the caller\'s own row, there is no id in ' +
          'the path and the write is scoped to (token subject, key\'s Application). ' +
          '**MERGE SEMANTICS (read this):** `metadata` is merged SHALLOWLY at the top level. ' +
          'A key you omit is left untouched; a key you send REPLACES that top-level key ' +
          'wholesale (nested objects are not deep-merged); a key sent as `null` is DELETED; ' +
          'and `"metadata": null` clears the whole object. Omitting `metadata` entirely ' +
          'changes nothing. Fields other than `metadata` are rejected with 400, email, role, ' +
          'password and erasure state are not self-service and never will be on this route. ' +
          'One key INSIDE `metadata` is likewise refused (400 `METADATA_KEY_RESERVED`): `oidc`, ' +
          'which holds the OpenID Connect identity claims the Application asserts about this ' +
          'user to relying parties. Those are the operator\'s to write. Every other key, ' +
          'including ones that share a claim\'s name, stays yours.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          properties: {
            metadata: {
              // Nullable, hence no `type`, `null` is the "clear it" signal and
              // a bare `type: 'object'` would reject it before the handler.
              description:
                'Free-form per-app metadata. Shallow-merged over what is stored; a top-level ' +
                'key set to null is deleted; null for the whole field clears it. ' +
                'Capped at 16KB serialized after the merge.',
            },
          },
        },
        response: {
          200: ok(END_USER_SELF_SCHEMA, "The current end-user's own record, after the update."),
          ...errs({
            ...USERS_ME_ERRORS,
            400:
              'END_USER_UPDATE_INVALID: the body failed the closed `metadata`-only schema; or ' +
              'METADATA_KEY_RESERVED: `metadata.oidc` is reserved for the operator; or ' +
              'METADATA_TOO_LARGE: `metadata` exceeds 16KB serialized after the merge.',
          }),
        },
      },
    },
    async (req) => {
      const parsed = UpdateSelfBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new RekeyError({
          statusCode: 400,
          code: 'END_USER_UPDATE_INVALID',
          message:
            'The update body is not accepted. Only `metadata` (an object, or null to clear) may be set here.',
          fix: 'Send { "metadata": { … } }. Email, role and password changes have their own routes and are not self-service.',
        });
      }

      const endUser = await authService.updateSelf({
        applicationId: req.application!.id,
        endUserId: req.endUser!.id,
        ...(parsed.data.metadata !== undefined && { metadata: parsed.data.metadata }),
      });

      return { success: true, data: (await selfRecord(req, endUser)).record };
    },
  );

  app.post(
    '/email',
    {
      onRequest: requireScope('auth:write'),
      bodyLimit: CREDENTIAL_BODY_LIMIT,
      // Mails two addresses on every call; the per-recipient cap applies to the new one too.
      config: { rateLimit: authRateLimit(5) },
      preHandler: refuseWhileImpersonating("change this account's email address"),
      schema: {
        tags: ['Public · Auth'],
        summary: "Ask to change the current end-user's email address",
        description:
          'Mails a confirmation link to `newEmail` and a notice to the current address. A publishable ' +
          '(browser) caller must prove the account first with `password`, or `code` when MFA is enrolled, ' +
          'so a stolen token cannot move the account to an address its holder reads. An account with ' +
          'neither proves it with `emailCode`, from POST /api/v1/auth/email-code { "purpose": "change_email" }. ' +
          'A secret-key caller is the trusted gate and sends none of them. Nothing changes ' +
          'until the link is confirmed with POST /api/v1/auth/email-change/confirm, by a session of this ' +
          'account or with its current password. The answer is the same whether or not `newEmail` already ' +
          'has an account; when it does, that address is told so instead of getting a link, and the change ' +
          'cannot complete. The link works once, for an hour; a newer request, a password change, a reset ' +
          'or sign-out everywhere cancels it.\n\n' +
          '`confirmUrl` is the page the link opens, with a `{token}` placeholder, on a registered origin. ' +
          "Without it the link goes to `/email-change` on the app's URL, or to the hosted portal.",
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          required: ['newEmail'],
          properties: {
            newEmail: { type: 'string', format: 'email', maxLength: 254 },
            confirmUrl: { type: 'string', maxLength: 2048 },
            password: { type: 'string', maxLength: 1024 },
            code: { type: 'string', maxLength: 64 },
            emailCode: { type: 'string', maxLength: 16 },
          },
        },
        response: {
          202: ok(
            { type: 'object', properties: { sent: { type: 'boolean', enum: [true] } }, required: ['sent'] },
            'The confirmation link and the notice were mailed.',
          ),
          ...errs({
            400:
              'EMAIL_CHANGE_SAME_ADDRESS: `newEmail` is already the address on the account; or ' +
              'EMAIL_CHANGE_URL_REQUIRED: no `confirmUrl` and no app URL or hosted portal to link to; or ' +
              'AUTH_URL_INVALID / AUTH_URL_NOT_ALLOWED: `confirmUrl` is not an http(s) URL on a registered origin.',
            401:
              `${USERS_ME_ERRORS[401]} Or STEP_UP_REQUIRED: a browser caller sent no valid \`password\` or \`code\`; or ` +
              'EMAIL_CODE_REQUIRED: the account has no password and no MFA, and no `emailCode` came; or ' +
              'EMAIL_CODE_INVALID: `emailCode` is wrong, used, expired or out of tries.',
            403:
              `${USERS_ME_ERRORS[403]} Or EMAIL_CHANGE_DOMAIN_NOT_ALLOWED: the application does not accept ` +
              "accounts at that address's domain; or IMPERSONATION_ACTION_FORBIDDEN: the token is an operator impersonation session.",
            429: 'RATE_LIMITED; or AUTH_EMAIL_RECIPIENT_CAPPED: `newEmail` has had the most auth emails allowed for now.',
            503: 'EMAIL_CHANGE_NOT_SENT: the Application could not send the email; nothing was requested.',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = EmailChangeRequestSchema.parse(req.body);
      if (req.authKind === 'publishable') {
        await assertAccountProof({
          endUserId: req.endUser!.id,
          action: 'change your email address',
          emailCodePurpose: 'change_email',
          proof: body,
        });
      }
      const result = await requestEmailChange({
        application: req.application!,
        endUserId: req.endUser!.id,
        newEmail: body.newEmail,
        ...(body.confirmUrl !== undefined && { confirmUrl: body.confirmUrl }),
      });
      void recordSecurityEvent({
        type: 'user.email_change_requested',
        actorType: 'end_user',
        actorId: req.endUser!.id,
        tenantId: req.application!.tenantId,
        applicationId: req.application!.id,
        ...requestContext(req),
      });
      return reply.status(202).send({ success: true, data: result });
    },
  );

  app.delete(
    '/',
    {
      onRequest: requireScope('auth:write'),
      preHandler: refuseWhileImpersonating('delete this account'),
      schema: {
        tags: ['Public · Auth'],
        summary: "Delete the current end-user's own account",
        description:
          'Erases the caller exactly as an operator erasure does: the account is tombstoned, every ' +
          'session ends, personal data is scrubbed or deleted and `user.erased` fires. Payments and ' +
          'subscriptions stay as the financial record. It cannot be undone, and calling it again ' +
          'answers 410 END_USER_ERASED because the token died with the account. An operator\'s ' +
          'impersonation session is refused (403 IMPERSONATION_ACTION_FORBIDDEN).\n\n' +
          'A publishable (browser) caller must confirm with `password`, or `code` when MFA is enrolled, ' +
          'so a stolen token cannot delete an account. An account with neither confirms with `emailCode`, ' +
          'from POST /api/v1/auth/email-code { "purpose": "delete_account" }. A secret-key caller is the ' +
          'trusted gate and sends none of them.\n\n' +
          'The Application decides who may call it with `authConfig.accountDeletion`: `self_service` ' +
          '(default), `server_only` (secret key only) or `off`.\n\n' +
          'Refused with 409 `ACCOUNT_HAS_ACTIVE_SUBSCRIPTION` while a subscription is still billing ' +
          'through a payment provider: cancel it first, so nobody keeps charging an erased account.',
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        body: {
          type: 'object',
          properties: {
            password: { type: 'string', maxLength: 1024 },
            code: { type: 'string', maxLength: 64 },
            emailCode: { type: 'string', maxLength: 16 },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { erased: { type: 'boolean', enum: [true] }, erasedAt: { type: 'string', format: 'date-time' } },
              required: ['erased', 'erasedAt'],
            },
            'The account is erased.',
          ),
          ...errs({
            401:
              'STEP_UP_REQUIRED: a browser caller sent no valid `password` or `code`; or EMAIL_CODE_REQUIRED: the ' +
              'account has no password and no MFA, and no `emailCode` came; or EMAIL_CODE_INVALID: `emailCode` is ' +
              'wrong, used, expired or out of tries; or the user token is missing, invalid or already ended.',
            403:
              'API_KEY_SCOPE_INSUFFICIENT: a secret key without `auth:write`; or ' +
              'IMPERSONATION_ACTION_FORBIDDEN: the token is an operator impersonation session; or ' +
              'ACCOUNT_SELF_DELETION_DISABLED: the Application sets `authConfig.accountDeletion` to `off`, ' +
              'or to `server_only` and this is a publishable key.',
            410: 'END_USER_ERASED: the account was already erased.',
            409:
              'ACCOUNT_HAS_ACTIVE_SUBSCRIPTION: a subscription is still billing through a payment provider. ' +
              'Cancel it first. ACCOUNT_OWNS_ORGANIZATION: the account is the only owner of an organization that ' +
              'still has other members.',
          }),
        },
      },
      // `password`/`code` are optional, so a secret-key caller may send no body.
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) req.body = {};
      },
    },
    async (req) => {
      const endUserId = req.endUser!.id;
      const applicationId = req.application!.id;
      const { accountDeletion } = AuthConfigSchema.parse(req.application!.authConfig);
      if (accountDeletion === 'off' || (accountDeletion === 'server_only' && req.authKind !== 'secret')) {
        throw new RekeyError({
          statusCode: 403,
          code: 'ACCOUNT_SELF_DELETION_DISABLED',
          message:
            accountDeletion === 'off'
              ? 'This Application does not let accounts be deleted this way.'
              : 'This Application only lets its own server delete accounts.',
          fix:
            accountDeletion === 'off'
              ? "Ask the application's support to erase the account."
              : 'Delete the account from your backend with a secret key, or change Account deletion in the panel (Application, Auth).',
        });
      }
      if (req.authKind === 'publishable') {
        await assertAccountProof({
          endUserId,
          action: 'delete your account',
          emailCodePurpose: 'delete_account',
          proof: req.body as AccountProofFields,
        });
      }
      const billing = await prisma.subscription.count({
        where: {
          applicationId,
          endUserId,
          // PENDING with a provider id is paused at the provider and bills again if resumed.
          status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE', 'PENDING'] },
          provider: { not: null },
          providerSubId: { not: null },
          cancelAt: null,
        },
      });
      if (billing > 0) {
        throw new RekeyError({
          statusCode: 409,
          code: 'ACCOUNT_HAS_ACTIVE_SUBSCRIPTION',
          message: 'This account has a subscription that is still billing, so it cannot be deleted yet.',
          fix: 'Cancel the subscription first (POST /api/v1/billing/subscription/cancel, with `subscriptionId` from GET /api/v1/billing/subscriptions when there are several or one is paused), then delete the account.',
        });
      }
      // Deleting the only owner of a team that still has people in it would leave them a team nobody can run.
      const ownerNames = await organizationRolesService.ownerRoleNames(applicationId);
      const owned = await prisma.organizationMembership.findMany({
        where: { endUserId, role: { in: ownerNames }, organization: { applicationId } },
        select: { organizationId: true, organization: { select: { name: true } } },
      });
      const stranded: string[] = [];
      for (const membership of owned) {
        const others = await prisma.organizationMembership.findMany({
          where: { organizationId: membership.organizationId, endUserId: { not: endUserId }, endUser: { erasedAt: null } },
          select: { role: true },
        });
        if (others.length > 0 && !others.some((m) => ownerNames.includes(m.role))) stranded.push(membership.organization.name);
      }
      if (stranded.length > 0) {
        throw new RekeyError({
          statusCode: 409,
          code: 'ACCOUNT_OWNS_ORGANIZATION',
          details: { organizations: stranded },
          message: `This account is the only owner of ${stranded.join(', ')}, which still has other members.`,
          fix: 'Make another member an owner first, or remove the other members, then delete the account.',
        });
      }
      const result = await eraseEndUser({ applicationId, endUserId, actor: { type: 'end_user', id: endUserId } });
      void recordSecurityEvent({
        type: 'end_user.erased',
        actorType: 'end_user',
        actorId: endUserId,
        tenantId: req.application!.tenantId,
        applicationId,
        ...requestContext(req),
        metadata: { endUserId, erased: result.erased, counts: result.counts, selfService: true },
      });
      return { success: true, data: { erased: true, erasedAt: result.erasedAt } };
    },
  );
}
