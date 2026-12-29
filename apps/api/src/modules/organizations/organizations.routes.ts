/**
 * End-user organization routes. Two plugins, registered under different
 * prefixes in `app.ts`:
 *
 *   - `organizationsAuthenticatedRoutes` (the routes listed below, under
 *     `/api/v1/users/me/organizations`)
 *   - `organizationsAcceptInvitationRoutes` (under `/api/v1/auth/organizations`)
 *
 * Both accept the **publishable OR secret** key plus the end-user JWT, so a
 * browser-only portal can manage teams and accept invitations with no secret
 * key. The JWT is the authorizer: it names the single end-user the route may act
 * on, and its `applicationId` claim must match the presented key's Application.
 *
 *   POST   /api/v1/users/me/organizations                            create
 *   GET    /api/v1/users/me/organizations                            list-mine
 *   GET    /api/v1/users/me/organizations/roles                      assignable role catalog
 *   GET    /api/v1/users/me/organizations/:id                        get
 *   PATCH  /api/v1/users/me/organizations/:id                        update (name/metadata)
 *   GET    /api/v1/users/me/organizations/:id/members                list members
 *   POST   /api/v1/users/me/organizations/:id/invitations            create invite
 *   GET    /api/v1/users/me/organizations/:id/invitations            list pending invites
 *   POST   /api/v1/users/me/organizations/:id/invitations/:invId/resend
 *   POST   /api/v1/users/me/organizations/:id/invitations/:invId/revoke
 *   DELETE /api/v1/users/me/organizations/:id/members/:euid          remove a member (or self)
 *   PATCH  /api/v1/users/me/organizations/:id/members/:euid          change member role
 *   POST   /api/v1/users/me/organizations/:id/leave                  self-remove
 *
 * Accept an invitation lives separately because the caller may not yet
 * be a member:
 *
 *   POST   /api/v1/auth/organizations/accept-invitation              consume token
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { organizationsService } from './organizations.service.js';
import { organizationRolesService } from '../organization-roles/organization-roles.service.js';
import { authService } from '../auth/auth.service.js';
import {
  requirePublishableOrSecretKey,
  requireScope,
  requireScopeByMethod,
} from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { ok, okPage, errs, ref, type JsonSchema } from '../../lib/openapi.js';
import { requestClient } from '../../lib/client-platform.js';
import { ORG_AUTH_ERRORS } from './organization-route-errors.js';
import {
  INVITATION_CREATED_SCHEMA,
  INVITE_URL_JSON_SCHEMA,
  InviteUrl,
  invitationCreatedBody,
  registerPendingInvitationRoutes,
} from './organization-invitations.routes.js';


/**
 * `setMemberRole` / `acceptInvitation` return a trimmed membership row without
 * `email` (unlike `OrganizationMemberDtoSchema`, which requires it), write it
 * inline rather than `ref('OrganizationMember')` so the doc does not claim a
 * field these two responses never carry.
 */
const ORG_MEMBERSHIP_CORE_PROPERTIES = {
  id: { type: 'string' },
  organizationId: { type: 'string' },
  endUserId: { type: 'string' },
  role: {
    type: 'string',
    description:
      'A role NAME from this Application\'s organization-role catalog. `OWNER`, `ADMIN` and ' +
      '`MEMBER` are built in; an operator can define more (e.g. `content-manager`). ' +
      'GET /api/v1/users/me/organizations/roles lists the assignable names.',
  },
  baseRole: {
    type: 'string',
    enum: ['OWNER', 'ADMIN', 'MEMBER'],
    description:
      'The authority tier the role name maps to. Rekey gates on this, never on the name. ' +
      'Compare against it if you need to know what a custom role can actually do.',
  },
} as const;

const OrgMembershipCore: JsonSchema = {
  type: 'object',
  properties: ORG_MEMBERSHIP_CORE_PROPERTIES,
  required: ['id', 'organizationId', 'endUserId', 'role', 'baseRole'],
};

const OrgMembershipWithCreatedAt: JsonSchema = {
  type: 'object',
  properties: {
    ...ORG_MEMBERSHIP_CORE_PROPERTIES,
    createdAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'organizationId', 'endUserId', 'role', 'baseRole', 'createdAt'],
};

const RemovedFlag: JsonSchema = {
  type: 'object',
  properties: { removed: { type: 'boolean' } },
  required: ['removed'],
};

/**
 * A role NAME, not a fixed tier. Existence is checked against the
 * Application's catalog in the service (400 ORGANIZATION_ROLE_UNKNOWN), which
 * is the only place that can know which names an operator has defined. The
 * bound here mirrors the catalog's own name limit.
 */
const OrgRoleZ = z.string().min(1).max(40);

const CreateOrgBody = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(40),
  metadata: z.record(z.unknown()).optional(),
});

const UpdateOrgBody = z.object({
  name: z.string().min(1).max(120).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const InviteBody = z.object({
  email: z.string().email().max(254),
  /** Optional. Falls back to the Application's default organization role. */
  role: OrgRoleZ.optional(),
  inviteUrl: InviteUrl.optional(),
});

const ChangeRoleBody = z.object({
  role: OrgRoleZ,
});

const AcceptBody = z.object({
  token: z.string().min(1).max(512),
});

const OrgParam = z.object({ id: z.string().min(1) });
const OrgMemberParam = z.object({ id: z.string().min(1), euid: z.string().min(1) });
const OrgInvParam = z.object({ id: z.string().min(1), invId: z.string().min(1) });

/**
 * Routes mounted under `/api/v1/users/me/organizations`. Credential:
 * **publishable OR secret** key in `Authorization: Bearer`, AND the end-user
 * JWT in `X-Rekey-User-Token`, both, always.
 */
export async function organizationsAuthenticatedRoutes(app: FastifyInstance): Promise<void> {
  // End-user self-service team management, list/create orgs, members, invites,
  // role changes. All require the caller's own user token (requireUserSession)
  // and are role-gated per route, so they accept the publishable key too (a
  // browser portal manages teams + billing with no secret key), exactly like
  // the self-service billing tier.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  // Reading your own organizations, roles and members needs `auth:read`;
  // creating, inviting, changing roles, leaving and switching need `auth:write`.
  app.addHook('onRequest', requireScopeByMethod({ read: 'auth:read', write: 'auth:write' }));
  app.addHook('onRequest', requireUserSession);
  await registerPendingInvitationRoutes(app);

  app.post(
    '/',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Create an organization; caller becomes the OWNER',
        body: {
          type: 'object',
          required: ['name', 'slug'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            slug: { type: 'string', minLength: 1, maxLength: 40 },
            metadata: { type: 'object' },
          },
        },
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          201: ok(
            {
              type: 'object',
              properties: { organization: ref('Organization'), membership: OrgMembershipWithCreatedAt },
              required: ['organization', 'membership'],
            },
            'The created organization and the caller\'s (OWNER) membership.',
          ),
          ...errs({
            ...ORG_AUTH_ERRORS,
            400:
              'ORGANIZATIONS_NOT_ENABLED: `authConfig.organizationsEnabled` is false on this ' +
              'Application; or ORGANIZATION_SLUG_INVALID: slug fails `[a-z0-9-]`, 1-40 chars.',
            409: 'ORGANIZATION_SLUG_TAKEN: another organization on this Application already uses that slug.',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = CreateOrgBody.parse(req.body);
      const result = await organizationsService.create({
        application: req.application!,
        creatorEndUserId: req.endUser!.id,
        name: body.name,
        slug: body.slug,
        ...(body.metadata !== undefined && { metadata: body.metadata }),
      });
      return reply.status(201).send({ success: true, data: shapeOrgWithMembership(result) });
    },
  );

  app.get(
    '/',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'List the caller\'s organizations (with their role in each)',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('OrganizationWithRole'), 'A page of organizations the caller belongs to.'),
          ...errs(ORG_AUTH_ERRORS),
        },
      },
    },
    async (req) => {
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [rows, total] = await Promise.all([
        organizationsService.listMine({
          application: req.application!,
          endUserId: req.endUser!.id,
          take,
          skip,
        }),
        organizationsService.countMine({
          application: req.application!,
          endUserId: req.endUser!.id,
        }),
      ]);
      return {
        success: true,
        data: paged(
          rows.map((r) => ({ ...shapeOrg(r), role: r.role, baseRole: r.baseRole })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  // The role catalog, readable by any signed-in end-user of the Application.
  //
  // An org OWNER/ADMIN assigns roles with their OWN access token (PATCH
  // /:id/members/:euid, POST /:id/invitations) with no operator in that loop,
  // so their UI needs to know which names exist to populate a picker. Without this
  // the only way to discover a custom role name would be to guess it.
  //
  // Deliberately not membership-gated: the catalog is Application-level
  // vocabulary, identical for every organization, and reveals nothing about who
  // belongs to what. Registered before `/:id` for readability; Fastify's router
  // prefers the static segment regardless of order.
  app.get(
    '/roles',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'List the organization roles assignable in this Application',
        description:
          'Returns the Application\'s organization-role catalog: the built-in OWNER / ADMIN / ' +
          'MEMBER plus any custom roles the operator defined. `baseRole` is the authority tier ' +
          'a name maps to. Rekey gates on the tier, never on the name, so a custom ' +
          '`content-manager` on tier MEMBER can do exactly what MEMBER can. Use `name` when ' +
          'assigning a role; use `baseRole` when deciding what a member is allowed to do.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(
            {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  description: { type: 'string', nullable: true },
                  baseRole: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                  isDefault: {
                    type: 'boolean',
                    description: 'Assigned when an invitation omits a role.',
                  },
                  isBuiltIn: {
                    type: 'boolean',
                    description: 'True for OWNER / ADMIN / MEMBER. Cannot be renamed or deleted.',
                  },
                  disabled: {
                    type: 'boolean',
                    description:
                      'Currently revoked: holders are refused and it cannot be assigned. Filter these out of a role picker.',
                  },
                },
                required: ['name', 'baseRole', 'isDefault', 'isBuiltIn', 'disabled'],
              },
            },
            'The assignable organization roles for this Application.',
          ),
          ...errs(ORG_AUTH_ERRORS),
        },
      },
    },
    async (req) => {
      const roles = await organizationRolesService.list(req.application!.id);
      return {
        success: true,
        data: roles.map((r) => ({
          name: r.name,
          description: r.description,
          baseRole: r.baseRole,
          isDefault: r.isDefault,
          isBuiltIn: r.isBuiltIn,
          disabled: r.disabled,
        })),
      };
    },
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Fetch one organization the caller belongs to',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(ref('OrganizationWithRole'), 'The organization, with the caller\'s role.'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403: `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member of this organization.`,
          }),
        },
      },
    },
    async (req) => {
      const { id } = OrgParam.parse(req.params);
      const row = await organizationsService.get({
        application: req.application!,
        endUserId: req.endUser!.id,
        organizationId: id,
      });
      return { success: true, data: { ...shapeOrg(row), role: row.role, baseRole: row.baseRole } };
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Update org name / metadata (OWNER + ADMIN)',
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            metadata: { type: 'object' },
          },
        },
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(ref('Organization'), 'The updated organization.'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403:
              `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member ` +
              'of this organization; or ORGANIZATION_ROLE_INSUFFICIENT: the caller is a MEMBER ' +
              '(update requires OWNER or ADMIN).',
          }),
        },
      },
    },
    async (req) => {
      const { id } = OrgParam.parse(req.params);
      const body = UpdateOrgBody.parse(req.body);
      const result = await organizationsService.update({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
        ...(body.name !== undefined && { name: body.name }),
        ...(body.metadata !== undefined && { metadata: body.metadata }),
      });
      return { success: true, data: shapeOrg(result) };
    },
  );

  app.get(
    '/:id/members',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'List members of an org the caller belongs to',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('OrganizationMember'), 'A page of members of the organization.'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403: `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member of this organization.`,
          }),
        },
      },
    },
    async (req) => {
      const { id } = OrgParam.parse(req.params);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [rows, total] = await Promise.all([
        organizationsService.listMembers({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId: id,
          take,
          skip,
        }),
        organizationsService.countMembers({
          application: req.application!,
          actorEndUserId: req.endUser!.id,
          organizationId: id,
        }),
      ]);
      return {
        success: true,
        data: paged(
          rows.map((r) => ({
            id: r.id,
            organizationId: r.organizationId,
            endUserId: r.endUserId,
            email: r.email,
            role: r.role,
            baseRole: r.baseRole,
            createdAt: r.createdAt.toISOString(),
          })),
          total,
          take,
          skip,
        ),
      };
    },
  );

  app.post(
    '/:id/invitations',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Invite a user (OWNER + ADMIN). Emails the link; returns the raw token once.',
        description:
          'Emails the invited address a link in the Application\'s branding (the ' +
          '`organization_invitation` email). The link is `inviteUrl` when given, else the app\'s ' +
          '`/accept-invitation` page on its App URL, else its hosted portal\'s `/invitation-link`. ' +
          'The mail counts against the address\'s auth-email cap and obeys the Application\'s email ' +
          'switches; `emailSent` says whether it went out.',
        body: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', maxLength: 254 },
            role: {
              type: 'string',
              description:
                'A role name from the catalog (GET /users/me/organizations/roles). Built-ins: ' +
                "OWNER, ADMIN, MEMBER. Omit to use the Application's default role.",
            },
            inviteUrl: INVITE_URL_JSON_SCHEMA,
          },
        },
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          201: ok(INVITATION_CREATED_SCHEMA, 'The created invitation.'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403:
              `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member ` +
              'of this organization; or ORGANIZATION_ROLE_INSUFFICIENT: the caller\'s role ' +
              'cannot invite to the requested role (ADMIN cannot invite an OWNER).',
            400:
              'AUTH_URL_INVALID / AUTH_URL_NOT_ALLOWED: `inviteUrl` is not an http(s) URL on an origin ' +
              'this Application registered.',
            409: 'ORGANIZATION_ALREADY_MEMBER: that email is already a member of this organization.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = OrgParam.parse(req.params);
      const body = InviteBody.parse(req.body);
      const result = await organizationsService.createInvitation({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
        email: body.email,
        ...(body.role !== undefined && { role: body.role }),
        inviteUrl: body.inviteUrl,
      });
      return reply.status(201).send({ success: true, data: invitationCreatedBody(result) });
    },
  );

  app.post(
    '/:id/invitations/:invId/revoke',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Revoke a pending invitation (OWNER + ADMIN)',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(
            {
              type: 'object',
              properties: { revoked: { type: 'boolean' } },
              required: ['revoked'],
            },
            'Whether the invitation was revoked (false if it was already accepted/revoked).',
          ),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403:
              `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member ` +
              'of this organization; or ORGANIZATION_ROLE_INSUFFICIENT: the caller is a MEMBER ' +
              '(revoke requires OWNER or ADMIN).',
            404: 'ORGANIZATION_INVITATION_NOT_FOUND: no invitation with that id in this organization.',
          }),
        },
      },
    },
    async (req) => {
      const { id, invId } = OrgInvParam.parse(req.params);
      const result = await organizationsService.revokeInvitation({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
        invitationId: invId,
      });
      return { success: true, data: result };
    },
  );

  app.patch(
    '/:id/members/:euid',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Change a member\'s role (OWNER manages anyone; ADMIN manages MEMBER + ADMIN)',
        body: {
          type: 'object',
          required: ['role'],
          properties: {
            role: {
              type: 'string',
              description:
                'A role name from the catalog (GET /users/me/organizations/roles). Built-ins: ' +
                'OWNER, ADMIN, MEMBER.',
            },
          },
        },
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(OrgMembershipCore, "The target's updated membership."),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403:
              `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member ` +
              "of this organization; or ORGANIZATION_ROLE_INSUFFICIENT: the caller's role " +
              "cannot manage the target's current or requested role.",
            404: 'ORGANIZATION_MEMBER_NOT_FOUND: that user is not a member of this organization.',
            409: 'ORGANIZATION_LAST_OWNER: cannot demote the only OWNER; promote another member first.',
          }),
        },
      },
    },
    async (req) => {
      const { id, euid } = OrgMemberParam.parse(req.params);
      const body = ChangeRoleBody.parse(req.body);
      const result = await organizationsService.setMemberRole({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
        targetEndUserId: euid,
        newRole: body.role,
      });
      return {
        success: true,
        data: {
          id: result.id,
          baseRole: result.baseRole,
          organizationId: result.organizationId,
          endUserId: result.endUserId,
          role: result.role,
        },
      };
    },
  );

  app.delete(
    '/:id/members/:euid',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Remove a member (or self). Refuses removing the last OWNER.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(RemovedFlag, 'Whether the member was removed (false if they were never a member).'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403:
              `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member ` +
              "of this organization; or ORGANIZATION_ROLE_INSUFFICIENT: the caller's role " +
              'cannot remove the target. Removing yourself is the same as /leave.',
            409:
              'ORGANIZATION_LAST_OWNER: cannot remove the only OWNER; transfer ownership first. ' +
              'Or ORGANIZATION_OWNER_CANNOT_LEAVE: the caller targeted themselves while an OWNER.',
          }),
        },
      },
    },
    async (req) => {
      const { id, euid } = OrgMemberParam.parse(req.params);
      const result = await organizationsService.removeMember({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
        targetEndUserId: euid,
      });
      return { success: true, data: result };
    },
  );

  app.delete(
    '/:id',
    {
      preHandler: refuseWhileImpersonating('delete an organization'),
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Delete a team you own',
        description:
          'OWNER only. Removes the team, its members and its invitations. Refused while the team still holds a live plan, a working licence or unspent credits, since those would be deleted with it.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(
            { type: 'object', properties: { deleted: { type: 'boolean' } }, required: ['deleted'] },
            'Whether the team was deleted.',
          ),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403: `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member; or ORGANIZATION_ROLE_INSUFFICIENT: the caller is not an OWNER.`,
            409: 'ORGANIZATION_HAS_PAID_ITEMS: the team holds a live plan, a working licence or unspent credits.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = OrgParam.parse(req.params);
      const result = await organizationsService.deleteByOwner({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/:id/leave',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Self-leave. OWNERs cannot leave (billing is tied to them). Transfer ownership first.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(RemovedFlag, 'Whether the caller was removed.'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            403: `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member of this organization.`,
            409: 'ORGANIZATION_OWNER_CANNOT_LEAVE: an OWNER cannot leave; transfer ownership first.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = OrgParam.parse(req.params);
      const result = await organizationsService.leave({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
      });
      return { success: true, data: result };
    },
  );

  // Active-org switch (the `oid` claim). Re-mints the {access, refresh} pair so
  // the new active org is carried on the token + persisted on the refresh row.
  //
  // Both switch routes refuse an impersonated session. The pair they mint is an
  // ordinary 30-day session with no `imp` claim, so handing it to an operator
  // turned a 5-minute, revocable, attributed token into one that survives the
  // end of the impersonation, skips MFA, and reads as the end-user's own.
  // `issuePair` refuses too, so a future route cannot reopen this by forgetting
  // the guard.
  app.post(
    '/:id/switch',
    {
      preHandler: refuseWhileImpersonating('switch the active organization'),
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Make an org the session\'s active org; re-mints the token pair with the `oid` claim',
        description:
          'Member-only. Returns a fresh {accessToken, refreshToken} pair carrying the active org. ' +
          'Read endpoints (e.g. GET /billing/entitlements) then default to this org\'s view + pool ' +
          'without an explicit `organizationId`. The active org survives refresh until you switch ' +
          'again, clear it, or leave the org.',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(ref('AuthResult'), 'A fresh session pair carrying the active org.'),
          ...errs({
            ...ORG_AUTH_ERRORS,
            401: `${ORG_AUTH_ERRORS[401]} Or SESSION_DEVICE_RELEASED: the device this session is bound to was released; sign in again.`,
            403: `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_NOT_MEMBER: the caller is not a member of this organization; or DEVICE_BLOCKED: an operator blocked the device this session is bound to.`,
          }),
        },
      },
    },
    async (req) => {
      const { id } = OrgParam.parse(req.params);
      await organizationsService.requireMembership({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        organizationId: id,
      });
      const result = await authService.switchActiveOrganization({
        application: req.application!,
        endUserId: req.endUser!.id,
        activeOrganizationId: id,
        impersonation: req.impersonation,
        sessionStamp: req.sessionStamp ?? null,
        slotlessSession: req.slotlessSession ?? null,
        // Re-mint on the device the current session is bound to (the `dev`
        // claim), never a new one, switching teams is not a sign-in.
        device: {
          userAgent: requestClient(req).userAgent,
          ip: req.ip,
          deviceId: req.deviceId ?? null,
          primary: false,
          client: requestClient(req),
        },
      });
      return { success: true, data: result };
    },
  );

  app.post(
    '/clear-active-organization',
    {
      preHandler: refuseWhileImpersonating('switch the active organization'),
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Clear the active org (back to the personal pool); re-mints the token pair',
        security: [{ apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }],
        response: {
          200: ok(ref('AuthResult'), 'A fresh session pair with no active org.'),
          ...errs(ORG_AUTH_ERRORS),
        },
      },
    },
    async (req) => {
      const result = await authService.switchActiveOrganization({
        application: req.application!,
        endUserId: req.endUser!.id,
        activeOrganizationId: null,
        impersonation: req.impersonation,
        sessionStamp: req.sessionStamp ?? null,
        slotlessSession: req.slotlessSession ?? null,
        device: {
          userAgent: requestClient(req).userAgent,
          ip: req.ip,
          deviceId: req.deviceId ?? null,
          primary: false,
          client: requestClient(req),
        },
      });
      return { success: true, data: result };
    },
  );
}

/**
 * Accept-invitation requires authentication (we need the caller's EndUser
 * id for the membership row) but is logically separate from the
 * "authenticated org admin" surface above, mounted under /auth/organizations.
 *
 * Same credential as the plugin above: publishable or secret key, plus the
 * invitee's own end-user JWT. Two bearer secrets have to line up, the session
 * proves who is accepting, and the invitation token proves they were asked.
 */
export async function organizationsAcceptInvitationRoutes(app: FastifyInstance): Promise<void> {
  // Accepts the publishable key, like the create/list invite siblings above:
  // `requireUserSession` is the real gate (the invitee's own JWT, bound to this
  // Application) and the invitation token is a second bearer secret. Without
  // this a browser portal could create and list invites but never accept one.
  app.addHook('onRequest', requirePublishableOrSecretKey);
  app.addHook('onRequest', requireScope('auth:write'));
  app.addHook('onRequest', requireUserSession);

  app.post(
    '/accept-invitation',
    {
      schema: {
        tags: ['Public · Organizations'],
        summary: 'Accept an organization invitation. Creates the membership.',
        description:
          'Callable from a browser with the publishable key plus the invitee\'s own ' +
          'end-user token. Creating an invitation already accepted the publishable ' +
          'key, so requiring a secret key here left the flow dead-ended: a portal ' +
          'could invite someone but never let them accept.\n\n' +
          'The signed-in user\'s email must MATCH the address the invitation names, ' +
          '403 `ORGANIZATION_INVITATION_EMAIL_MISMATCH` otherwise. An invite link travels ' +
          'by email or chat and can be forwarded, so without that binding anyone holding ' +
          'the link joins at the invited role (up to OWNER).',
        body: {
          type: 'object',
          required: ['token'],
          properties: { token: { type: 'string', minLength: 1, maxLength: 512 } },
        },
        security: [
          { publishableKey: [], userToken: [] },
          { apiKey: [], userToken: [] },
        ],
        response: {
          200: ok(
            {
              type: 'object',
              properties: { membership: OrgMembershipWithCreatedAt },
              required: ['membership'],
            },
            'The newly created membership.',
          ),
          ...errs({
            ...ORG_AUTH_ERRORS,
            400:
              'ORGANIZATION_INVITATION_NOT_USABLE: the token is missing, revoked, or already ' +
              'accepted; or ORGANIZATION_INVITATION_EXPIRED: past its `expiresAt`.',
            401: `${ORG_AUTH_ERRORS[401]} Or ORGANIZATION_INVITATION_WRONG_APPLICATION: the ` +
              'invitation belongs to a different Application than the presented key.',
            403:
              `${ORG_AUTH_ERRORS[403]} Or ORGANIZATION_INVITATION_EMAIL_MISMATCH: the signed-in ` +
              "end-user's email does not match the invited address.",
          }),
        },
      },
    },
    async (req) => {
      const body = AcceptBody.parse(req.body);
      const result = await organizationsService.acceptInvitation({
        application: req.application!,
        actorEndUserId: req.endUser!.id,
        rawToken: body.token,
      });
      return {
        success: true,
        data: {
          membership: {
            id: result.id,
            organizationId: result.organizationId,
            endUserId: result.endUserId,
            role: result.role,
            baseRole: result.baseRole,
            createdAt: result.createdAt.toISOString(),
          },
        },
      };
    },
  );
}

function shapeOrg(o: {
  id: string;
  applicationId: string;
  name: string;
  slug: string;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
}): {
  id: string;
  applicationId: string;
  name: string;
  slug: string;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
} {
  return {
    id: o.id,
    applicationId: o.applicationId,
    name: o.name,
    slug: o.slug,
    metadata: o.metadata ?? null,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

function shapeOrgWithMembership(args: {
  organization: {
    id: string;
    applicationId: string;
    name: string;
    slug: string;
    metadata: unknown;
    createdAt: Date;
    updatedAt: Date;
  };
  membership: {
    id: string;
    organizationId: string;
    endUserId: string;
    role: string;
    baseRole: string;
    createdAt: Date;
  };
}): Record<string, unknown> {
  return {
    organization: shapeOrg(args.organization),
    membership: {
      id: args.membership.id,
      organizationId: args.membership.organizationId,
      endUserId: args.membership.endUserId,
      role: args.membership.role,
      baseRole: args.membership.baseRole,
      createdAt: args.membership.createdAt.toISOString(),
    },
  };
}
