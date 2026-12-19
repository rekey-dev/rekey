import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ApplicationGrantRole, TenantRole } from '@prisma/client';
import { resendInvitation } from './invitation-resend.js';
import { tenantWorkspacesService, workspaceCreationMode } from './tenant-workspaces.service.js';
import { InvitationAppGrantsSchema } from './invitation-grants.js';
import { tenantsService } from '../tenants/tenants.service.js';
import {
  isOperatorInviteToken,
  previewWorkspaceInvite,
  redeemWorkspaceInvite,
} from '../operator-invites/workspace-invite-redemption.js';
import { emailService } from '../email/email.service.js';
import {
  requireTenantSession,
  requireTenantRole,
} from '../../middleware/tenant-session.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { env } from '../../config/env.js';
import { ok, okPage, errs, ref, type JsonSchema } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { assertOperatorVerifiedForCredential } from '../tenant-auth/operator-claim.js';

/**
 * The 401/403 pair every `/api/v1/tenant/workspace/*` route shares,
 * `requireTenantSession` runs as an `onRequest` hook, so these precede any
 * route-specific failure.
 */
const TENANT_SESSION_ERRORS = {
  401:
    'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or ' +
    'TENANT_SESSION_INVALID: the access token is invalid, expired, or the operator account no longer exists.',
  // `SUPPORT_PORTAL_ONLY` is added to every operator route's 403 by the
  // document itself (lib/swagger.ts), so it is not repeated here.
  403: 'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of the active workspace.',
} as const;

/** Extra 403 raised by the `requireTenantRole(['OWNER', 'ADMIN'])` preHandler. */
const OWNER_ADMIN_ROLE_ERROR =
  'TENANT_ROLE_INSUFFICIENT: the operator\'s live role in this workspace is below OWNER/ADMIN.';

// `MemberGrantRow`/`MemberRow`/`InvitationRow` (tenant-workspaces.service.ts) now match the
// registered `MemberGrant`/`WorkspaceMember`/`WorkspaceInvitation` components field-for-field,
// verified against the service return types. Referenced directly via `ref(...)` below instead of
// duplicating the shapes here.

/**
 * `acceptInvitation()` returns the raw `TenantMembership` Prisma row (`{id, tenantUserId,
 * tenantId, role, createdAt}`), NOT a `MemberRow`, it is created/read inside the transaction
 * before any `email`/`name`/`grants` join happens. This does NOT match `WorkspaceMember`
 * (`membershipId`/`email`/`joinedAt`/`grants` are all absent, and `id`/`createdAt` mean something
 * different here), so it is modelled inline rather than via `ref('WorkspaceMember')`.
 */
const AcceptedMembershipRow: JsonSchema = {
  type: 'object',
  description:
    'The raw membership row created (or reused, if already a member) by accepting this ' +
    'invitation. Not the enriched `WorkspaceMember` shape, no `email`/`name`/`grants`.',
  properties: {
    id: { type: 'string' },
    tenantUserId: { type: 'string' },
    tenantId: { type: 'string' },
    role: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
    kind: {
      type: 'string',
      enum: ['STANDARD', 'SUPPORT'],
      description:
        'SUPPORT when the invitation was sent for a support agent (its `kind`): the account works in ' +
        'the support portal only. A membership that already existed keeps the kind and role it had.',
    },
    createdAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'tenantUserId', 'tenantId', 'role', 'kind', 'createdAt'],
};

/**
 * `getWorkspace()`, a trimmed `Tenant` projection (id, name, createdAt only). This is NOT the
 * `Tenant` component: `ownerEmail` and `updatedAt` are both required there but this handler's
 * `prisma.tenant.findUnique({ select: {...} })` never fetches them, so `ref('Tenant')` would
 * over-promise. Modelled inline instead.
 */
const WorkspaceDetail: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    createdAt: { type: 'string', format: 'date-time' },
    operatorMcpEnabled: {
      type: 'boolean',
      description: 'Whether the operator MCP server admits credentials for this workspace.',
    },
  },
  required: ['id', 'name', 'createdAt', 'operatorMcpEnabled'],
};

/**
 * `createWorkspaceForUser()` / `renameWorkspace()`, id + name only. Also not the `Tenant`
 * component for the same reason as `WorkspaceDetail` above (missing required `ownerEmail` /
 * `updatedAt`).
 */
const WorkspaceSummary: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    operatorMcpEnabled: {
      type: 'boolean',
      description:
        'Whether operators may reach this workspace through the operator MCP server. Off refuses ' +
        'every MCP credential bound to the workspace and grants no new consent; nothing is revoked, ' +
        'so turning it back on restores the same credentials.',
    },
  },
  required: ['id', 'name', 'operatorMcpEnabled'],
};

/**
 * A workspace-wide SYSTEM email send-log row (`emailService.listTenantLogs`), the `EmailLog`
 * component's fields plus the joined `application` summary this endpoint alone includes.
 */
const WorkspaceEmailLogRow: JsonSchema = {
  allOf: [
    ref('EmailLog'),
    {
      type: 'object',
      properties: {
        application: {
          type: 'object',
          nullable: true,
          description: 'Null for system mail, this endpoint only ever returns system mail.',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            slug: { type: 'string' },
          },
          required: ['id', 'name', 'slug'],
        },
      },
    },
  ],
};

const WorkspaceLogQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  // `suppressed` is the fourth outcome, written by the email kill switch
  // (application off, event off, or the address on the suppression list). It
  // has to be filterable: the Settings and Templates copy sends an operator
  // here to find out WHY a mail did not go, and without it the query 400s.
  status: z.enum(['sent', 'error', 'no_transport', 'suppressed', 'pending', 'unknown', 'scheduled', 'canceled']).optional(),
});

const InviteBody = z.object({
  email: z.string().email().max(254),
  role: z.enum(['OWNER', 'ADMIN', 'MEMBER']),
  appGrants: InvitationAppGrantsSchema.optional(),
});
const ResendBody = z.object({ appGrants: InvitationAppGrantsSchema.optional() }).optional();
// The JSON schema twin of InviteAppGrants for the OpenAPI document.
const appGrantsJsonSchema = {
  type: 'array',
  maxItems: 100,
  description:
    'MEMBER invitations only: the apps they get on joining, applied with the membership. ' +
    'Refused with APP_GRANT_MEMBER_ONLY on an OWNER or ADMIN invitation.',
  items: {
    type: 'object',
    required: ['applicationId', 'role'],
    properties: {
      applicationId: { type: 'string' },
      role: { type: 'string', enum: ['APP_ADMIN', 'APP_BILLING', 'APP_VIEWER', 'APP_SUPPORT', 'APP_SUPPORT_SENIOR'] },
    },
  },
} as const;
// Name and the MCP switch on one route: both are "what this workspace is",
// and both are OWNER/ADMIN. Either may be omitted; at least one must be present.
const WorkspacePatchBody = z
  .object({
    name: z.string().min(2).max(80).optional(),
    operatorMcpEnabled: z.boolean().optional(),
  })
  .refine((b) => b.name !== undefined || b.operatorMcpEnabled !== undefined, {
    message: 'Provide name, operatorMcpEnabled, or both.',
  });
const CreateBody = z.object({ name: z.string().min(2).max(80) });
const InvIdParam = z.object({ id: z.string().min(1) });
const MemberIdParam = z.object({ id: z.string().min(1) });
// Role and scopes on one route: both are "what may this member do", and an
// admin editing one is usually looking at the other. Either may be omitted;
// at least one must be present. `scopes: null` lifts every restriction.
const MemberPatchBody = z
  .object({
    role: z.enum(['OWNER', 'ADMIN', 'MEMBER']).optional(),
    scopes: z.array(z.string().min(1).max(64)).max(64).nullable().optional(),
  })
  .refine((b) => b.role !== undefined || b.scopes !== undefined, {
    message: 'Provide role, scopes, or both.',
  })
  // Scopes apply to MEMBER only, and promotion clears them. Refusing the
  // combination up front keeps the two writes below from half-applying:
  // the role would flip and the scopes clear before the scope write is
  // refused.
  .refine((b) => b.role === undefined || b.role === 'MEMBER' || b.scopes === undefined, {
    message: 'Scopes apply to MEMBER only. Send the role alone; promotion clears the member\'s scopes.',
  });
const MemberKindBody = z.object({ kind: z.enum(['STANDARD', 'SUPPORT']) });
const GrantBody = z.object({
  applicationId: z.string().min(1),
  role: z.enum(['APP_ADMIN', 'APP_BILLING', 'APP_VIEWER', 'APP_SUPPORT', 'APP_SUPPORT_SENIOR']),
});
const GrantParam = z.object({ id: z.string().min(1), applicationId: z.string().min(1) });
const AcceptBody = z.object({ token: z.string().min(1).max(512) });
const PreviewQuery = z.object({ token: z.string().min(1).max(512) });

/**
 * Authenticated workspace routes, invitations + members.
 * Mounted under /api/v1/tenant/workspace.
 */
export async function tenantWorkspacesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.get(
    '/creation-mode',
    {
      config: { access: { open: true } },
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Whether this deployment lets operators create additional workspaces',
        description:
          'UX hint, exactly like `GET /tenant/auth/signup-mode`: it lets the panel hide the ' +
          '"New workspace" affordance on a deployment where `POST /tenant/workspace` would ' +
          'refuse. Not a secret and not the enforcement, `assertWorkspaceCreationAllowed()` ' +
          'gates the creation path server-side regardless of what this reports.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: { mode: { type: 'string', enum: ['open', 'disabled'] } },
              required: ['mode'],
            },
            "The deployment's additional-workspace-creation mode.",
          ),
          ...errs(TENANT_SESSION_ERRORS),
        },
      },
    },
    async () => ({ success: true, data: { mode: workspaceCreationMode() } }),
  );

  app.get(
    '/subscription-grants-mode',
    {
      config: { access: { open: true } },
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Whether this deployment lets operators grant subscriptions',
        description:
          'UX hint, exactly like `GET /tenant/workspace/creation-mode` above: it lets the panel ' +
          'hide the "Grant subscription" affordance on a deployment where the grant route would ' +
          'answer 404. Not a secret and not the enforcement, the grant and cancel routes refuse ' +
          'with `TENANT_SUBSCRIPTION_GRANTS_DISABLED` regardless of what this reports.\n\n' +
          'Deployment-level rather than per-Application, which is why it lives here rather than ' +
          'under one Application: `TENANT_SUBSCRIPTION_GRANTS` is a single switch for the whole ' +
          'API process.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: { mode: { type: 'string', enum: ['enabled', 'disabled'] } },
              required: ['mode'],
            },
            "The deployment's operator-subscription-grant mode.",
          ),
          ...errs(TENANT_SESSION_ERRORS),
        },
      },
    },
    async () => ({ success: true, data: { mode: env.TENANT_SUBSCRIPTION_GRANTS } }),
  );

  app.get(
    '/limits',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: "Read the active workspace's resource ceilings and current usage",
        description:
          'Requires the **OWNER or ADMIN** workspace role. Read-only even then, only a ' +
          'deployment super-admin can change these, via ' +
          '`PUT /api/v1/admin/tenants/:id/limits`.\n\n' +
          'An **absent** key under `limits` means that resource is unlimited, which is the ' +
          'default for every workspace and the state of every self-host deployment that ' +
          'never sets one. Do not read a missing key as zero.\n\n' +
          'This exists so a client can tell a user *before* they act that an action will be ' +
          'refused, rather than after. It is a UX hint and nothing more: every quota is ' +
          'enforced server-side on the acting endpoint regardless of what this reports, so ' +
          'a client that skips the check gets a 403, not a bypass.\n\n' +
          '`usage.productionApps` counts production applications that are **running**, ' +
          '`environment: PRODUCTION` and not disabled. A disabled production application ' +
          'holds no slot, which is why disabling one frees capacity and re-enabling one can ' +
          'be refused.\n\n' +
          'MEMBERs are excluded deliberately. Both usage figures are workspace-wide, and the ' +
          'application list is grant-scoped precisely so a MEMBER with access to three ' +
          'applications is not told the workspace has forty, that is an existence oracle. This ' +
          'endpoint would hand them the same count plus a workspace-wide end-user headcount. ' +
          'Most actions these ceilings gate (creating, promoting, disabling and re-enabling an ' +
          'application) require OWNER or ADMIN anyway. Uploading installers does not: a MEMBER ' +
          'with a grant can upload, and reads what their ' +
          'Application may still add, and which limit is in the way, from ' +
          '`GET /api/v1/tenant/applications/:id/release-overview` (`storage.remainingBytes` and ' +
          '`storage.binding`), without the workspace totals.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                limits: {
                  type: 'object',
                  description:
                    'Ceilings in force. An absent key means unlimited for that resource.',
                  properties: {
                    maxProductionApps: {
                      type: 'integer',
                      nullable: true,
                      description:
                        'Maximum production applications this workspace may run at once. ' +
                        'Absent or null means unlimited.',
                    },
                    maxActiveEndUsers: {
                      type: 'integer',
                      nullable: true,
                      description:
                        'Maximum non-erased end-users across every application in the ' +
                        'workspace. Absent or null means unlimited.',
                    },
                    maxContacts: {
                      type: 'integer',
                      nullable: true,
                      description:
                        'Maximum contacts across every application. Absent or null means unlimited.',
                    },
                    maxContactLists: {
                      type: 'integer',
                      nullable: true,
                      description:
                        'Maximum lists that are not archived, across every application. Absent or ' +
                        'null means unlimited.',
                    },
                    maxReleaseStorageBytes: {
                      type: 'integer',
                      nullable: true,
                      description:
                        'Maximum bytes of installers in the managed release storage, across every ' +
                        'application. Absent or null means the workspace has no limit of its own, and ' +
                        "each application is bound only by the deployment's ceiling.",
                    },
                  },
                },
                usage: {
                  type: 'object',
                  properties: {
                    productionApps: {
                      type: 'integer',
                      description:
                        'Applications with `environment: PRODUCTION` that are not disabled.',
                    },
                    activeEndUsers: {
                      type: 'integer',
                      description:
                        'Non-erased end-users across every application in the workspace.',
                    },
                    contacts: {
                      type: 'integer',
                      description: 'Contacts across every application, one per address per application.',
                    },
                    contactLists: {
                      type: 'integer',
                      description: 'Lists that are not archived, across every application.',
                    },
                    releaseStorageBytes: {
                      type: 'integer',
                      description:
                        'Bytes of installers held in the managed release storage, across every ' +
                        'application. Counts files being checked, uploads no release names yet and ' +
                        'files waiting to be deleted.',
                    },
                  },
                  required: ['productionApps', 'activeEndUsers', 'contacts', 'contactLists', 'releaseStorageBytes'],
                },
              },
              required: ['limits', 'usage'],
            },
            "The active workspace's ceilings and the usage counted against them.",
          ),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403:
              'TENANT_ROLE_INSUFFICIENT: the operator is a MEMBER. Workspace usage is ' +
              'aggregate across every application, including ones a MEMBER has no grant on.',
            404: 'TENANT_NOT_FOUND: the active workspace no longer exists.',
          }),
        },
      },
    },
    async (req) => ({
      success: true,
      // Same service call the super-admin surface makes. Deliberately not a
      // second implementation: two ways to compute a quota is how the number an
      // operator is shown and the number the server enforces drift apart.
      data: await tenantsService.getLimits(req.tenantId!),
    }),
  );

  app.get(
    '/',
    {
      config: { access: { open: true } },
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Get the active workspace',
        response: {
          200: ok(WorkspaceDetail, 'The active workspace.'),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            404: 'TENANT_NOT_FOUND: the active workspace no longer exists.',
          }),
        },
      },
    },
    async (req) => ({
      success: true,
      data: await tenantWorkspacesService.getWorkspace(req.tenantId!),
    }),
  );

  app.post(
    '/',
    {
      config: { access: { open: true } },
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Create a new workspace for the current operator (becomes OWNER)',
        description:
          'Lets a signed-in user spin up an additional Tenant without registering a new account. ' +
          'After creation, switch into it via POST /api/v1/tenant/auth/switch-workspace.\n\n' +
          'A deployment can turn this off with `WORKSPACE_CREATION=disabled`, in which case ' +
          'this route (and only this route) refuses with 403 `WORKSPACE_CREATION_DISABLED`.',
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', minLength: 2, maxLength: 80 } },
        },
        response: {
          200: ok(WorkspaceSummary, 'The created workspace.'),
          ...errs({
            400: 'WORKSPACE_NAME_INVALID: name is not 2–80 characters after trimming.',
            ...TENANT_SESSION_ERRORS,
            403:
              `${TENANT_SESSION_ERRORS[403]} Or WORKSPACE_CREATION_DISABLED: this deployment ` +
              'has `WORKSPACE_CREATION=disabled`. Or SUPPORT_PORTAL_ONLY: the active membership is a ' +
              'support agent\'s, or the account is a support agent in every workspace it belongs to.',
          }),
        },
      },
    },
    async (req) => {
      const body = CreateBody.parse(req.body);
      const created = await tenantWorkspacesService.createWorkspaceForUser({
        tenantUserId: req.tenantUser!.id,
        name: body.name,
        actorEmail: req.tenantUser!.email,
      });
      return { success: true, data: created };
    },
  );

  app.patch(
    '/',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Update the active workspace',
        description:
          'Requires the **OWNER or ADMIN** workspace role. Rename it, switch the operator MCP ' +
          'server on or off for it, or both.',
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 80 },
            operatorMcpEnabled: { type: 'boolean' },
          },
        },
        response: {
          200: ok(WorkspaceSummary, 'The updated workspace.'),
          ...errs({
            400: 'WORKSPACE_NAME_INVALID: name is not 2–80 characters after trimming.',
            ...TENANT_SESSION_ERRORS,
            403: `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR}`,
          }),
        },
      },
    },
    async (req) => {
      const body = WorkspacePatchBody.parse(req.body);
      const data = await tenantWorkspacesService.updateWorkspace({
        tenantId: req.tenantId!,
        ...(body.name !== undefined && { name: body.name }),
        ...(body.operatorMcpEnabled !== undefined && { operatorMcpEnabled: body.operatorMcpEnabled }),
      });
      // Turning agent access off or on for a whole workspace is a security
      // control; the audit log is where an owner looks for who did that.
      if (body.operatorMcpEnabled !== undefined) {
        void recordSecurityEvent({
          type: 'workspace.operator_mcp_switched',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          ...requestContext(req),
          metadata: { enabled: body.operatorMcpEnabled },
        });
      }
      return { success: true, data };
    },
  );

  app.get(
    '/members',
    {
      config: { access: { project: 'workspace-members' } },
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'List members of the active workspace',
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('WorkspaceMember'), 'A page of members of the active workspace.'),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...TENANT_SESSION_ERRORS,
          }),
        },
      },
    },
    async (req) => {
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const [items, total] = await Promise.all([
        tenantWorkspacesService.listMembers(req.tenantId!, { take, skip }),
        tenantWorkspacesService.countMembers(req.tenantId!),
      ]);
      // The roster is for everyone, the panel shows teammates to any member.
      // Each member's GRANTS and SCOPES are not: this route was session-only
      // and returned every member's grant matrix, so a MEMBER learned their
      // own permissions by listing their colleagues'. Under scopes that would
      // be every operator reading everyone's complete permission set. The two
      // fields ride only for callers who could edit them (the team floor).
      // Whether a colleague has a second factor is account security posture,
      // so it rides with them.
      const canSeePermissions = req.tenantRole === 'OWNER' || req.tenantRole === 'ADMIN';
      const projected = canSeePermissions
        ? items
        : items.map(({ grants: _g, scopes: _s, legacyWorkspaceRead: _l, hasSecondFactor: _f, ...rest }) => rest);
      return { success: true, data: paged(projected, total, take, skip) };
    },
  );

  app.delete(
    '/members/:id',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Remove a member from the workspace',
        description:
          'Requires the **OWNER or ADMIN** workspace role.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { removed: { type: 'boolean', enum: [true] } },
              required: ['removed'],
            },
            'Member removed.',
          ),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403: `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR}`,
            404: 'MEMBERSHIP_NOT_FOUND: no membership with that id in this workspace.',
            400: 'CANNOT_REMOVE_LAST_OWNER: this is the workspace\'s only OWNER.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = MemberIdParam.parse(req.params);
      await tenantWorkspacesService.removeMember({
        tenantId: req.tenantId!,
        membershipId: id,
        actorTenantUserId: req.tenantUser!.id,
        actorRole: req.tenantRole!,
      });
      return { success: true, data: { removed: true } };
    },
  );

  app.patch(
    '/members/:id',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: "Change a member's role",
        description:
          'Requires the **OWNER or ADMIN** workspace role.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          properties: {
            role: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
            scopes: {
              type: 'array',
              nullable: true,
              items: { type: 'string' },
              description:
                'The member\'s scopes (`domain:level`, see the registry). Only valid on a ' +
                'MEMBER. `null` lifts every restriction; `[]` parks the member. Unknown ' +
                'scopes are refused, never dropped.',
            },
          },
        },
        response: {
          200: ok(ref('WorkspaceMember'), "The member's updated row."),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403: `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR}`,
            404: 'MEMBERSHIP_NOT_FOUND: no membership with that id in this workspace.',
            400:
              'CANNOT_REMOVE_LAST_OWNER: this would demote the workspace\'s only OWNER. ' +
              'SCOPES_MEMBER_ONLY: scopes only apply to MEMBER roles. ' +
              'SCOPE_INVALID: a scope is not one the registry knows.',
            409:
              'SUPPORT_MEMBERSHIP_ROLE: the member is support portal only (kind SUPPORT), which is always a MEMBER. ' +
              'Convert them with PUT /tenant/workspace/members/:id/kind first.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'change what a member of the workspace can do');
      const { id } = MemberIdParam.parse(req.params);
      const body = MemberPatchBody.parse(req.body);
      let member;
      if (body.role !== undefined) {
        member = await tenantWorkspacesService.changeMemberRole({
          tenantId: req.tenantId!,
          membershipId: id,
          actorRole: req.tenantRole!,
          newRole: body.role as TenantRole,
        });
      }
      if (body.scopes !== undefined) {
        member = await tenantWorkspacesService.setMemberScopes({
          tenantId: req.tenantId!,
          membershipId: id,
          actorRole: req.tenantRole!,
          scopes: body.scopes,
        });
      }
      return { success: true, data: member };
    },
  );

  app.put(
    '/members/:id/kind',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Convert a member between a workspace member and a support agent',
        description:
          'Requires the **OWNER or ADMIN** workspace role; an ADMIN converts MEMBERs only.\n\n' +
          '`SUPPORT` makes the member a support agent: their account works in the support portal ' +
          'and nowhere else. The operator panel and API refuse it with 403 `SUPPORT_PORTAL_ONLY`, ' +
          'a personal access token or MCP client for it is refused outright, and it cannot create a ' +
          'workspace while every workspace it belongs to has it as a support agent. The member must ' +
          'be a MEMBER and hold no level other than `APP_SUPPORT` and `APP_SUPPORT_SENIOR`. ' +
          'Converting also clears `legacyWorkspaceRead`, and **revokes** the member\'s personal ' +
          'access tokens and connected MCP clients for this workspace. They are not restored by ' +
          'converting back; the member makes new ones. Their tokens and MCP clients for other ' +
          'workspaces are untouched.\n\n' +
          '`STANDARD` makes them a workspace member again, with what any MEMBER has. Always ' +
          'allowed, and their grants stay as they are.\n\n' +
          'A membership created from an invitation of `kind: SUPPORT` starts as `SUPPORT`; every ' +
          'other membership starts as `STANDARD`. Removing an agent\'s last grant does not change ' +
          'the kind.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['kind'],
          properties: { kind: { type: 'string', enum: ['STANDARD', 'SUPPORT'] } },
        },
        response: {
          200: ok(ref('WorkspaceMember'), "The member's updated row."),
          ...errs({
            400: 'VALIDATION_ERROR: `kind` is missing or not one of STANDARD, SUPPORT.',
            ...TENANT_SESSION_ERRORS,
            403:
              `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR} Or TENANT_ROLE_INSUFFICIENT: ` +
              'an ADMIN caller tried to convert an ADMIN or OWNER. Or EMAIL_NOT_VERIFIED: the caller ' +
              'has not confirmed their email address.',
            404: 'MEMBERSHIP_NOT_FOUND: no membership with that id in this workspace.',
            409:
              'SUPPORT_MEMBERSHIP_ROLE: to SUPPORT, and the member is an OWNER or ADMIN. ' +
              'SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS: to SUPPORT, and the member holds a level other ' +
              'than the two support levels on some Application.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'change what a member of the workspace can do');
      const { id } = MemberIdParam.parse(req.params);
      const body = MemberKindBody.parse(req.body);
      const { member, previousKind, revoked } = await tenantWorkspacesService.setMemberKind({
        tenantId: req.tenantId!,
        membershipId: id,
        actorRole: req.tenantRole!,
        kind: body.kind,
      });
      // Opening or closing the whole panel to someone is an access change an
      // owner looks for in the log, like a grant. A repeat that changed
      // nothing is not recorded.
      if (previousKind !== member.kind) {
        void recordSecurityEvent({
          type: 'workspace.member_kind_changed',
          actorType: 'operator',
          actorId: req.tenantUser!.id,
          tenantId: req.tenantId!,
          ...requestContext(req),
          metadata: {
            membershipId: id,
            tenantUserId: member.tenantUserId,
            from: previousKind,
            to: member.kind,
            // What a conversion to a support agent revoked, so the log says
            // where the member's tokens went. Both 0 on the way back.
            revokedApiTokens: revoked.apiTokens,
            revokedMcpGrants: revoked.mcpGrants,
          },
        });
      }
      return { success: true, data: member };
    },
  );

  // ---------- Per-application grants (roadmap #8) ----------
  //
  // Scope a MEMBER's access down to specific Applications. OWNER/ADMIN only
  // (members see their own access via GET /members, which includes grants).
  // Semantics live in prisma `ApplicationGrant` + lib/app-access.ts: grants
  // are authoritative for a MEMBER, including when there are none (since
  // 2.0.0-rc.3, a member with no grants reaches no Application). The single
  // exception is a membership carrying `legacyWorkspaceRead`, set only by the
  // 2.0.0-rc.3 backfill for memberships that predate that default.

  app.get(
    '/members/:id/grants',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: "List a member's per-application grants",
        description:
          'Requires the **OWNER or ADMIN** workspace role.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('MemberGrant'), "A page of the member's per-application grants."),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...TENANT_SESSION_ERRORS,
            403: `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR}`,
            404: 'MEMBERSHIP_NOT_FOUND: no membership with that id in this workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = MemberIdParam.parse(req.params);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await tenantWorkspacesService.listMemberGrants({
        tenantId: req.tenantId!,
        membershipId: id,
        take,
        skip,
      });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.put(
    '/members/:id/grants',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Grant (or change) a MEMBER\'s role on one Application',
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\n' +
          'Upserts the (member, application) grant: APP_ADMIN (full app read/write), ' +
          'APP_BILLING (read + billing/plans/coupons writes only), or APP_VIEWER ' +
          '(read-only). Only valid on MEMBER memberships, OWNER/ADMIN already have ' +
          'full access.\n\n' +
          'Grants are how a MEMBER gets access at all: a member with none reaches no ' +
          'Application. Setting a grant also permanently clears `legacyWorkspaceRead` ' +
          'on memberships grandfathered by the 2.0.0-rc.3 backfill.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['applicationId', 'role'],
          properties: {
            applicationId: { type: 'string', minLength: 1 },
            role: { type: 'string', enum: ['APP_ADMIN', 'APP_BILLING', 'APP_VIEWER', 'APP_SUPPORT', 'APP_SUPPORT_SENIOR'] },
          },
        },
        response: {
          200: ok(ref('MemberGrant'), 'The upserted grant.'),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403: `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR}`,
            404:
              'MEMBERSHIP_NOT_FOUND: no membership with that id in this workspace; or ' +
              'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
            400:
              'APP_GRANT_MEMBER_ONLY: this membership is OWNER/ADMIN, which already has ' +
              'full access to every Application.',
            409:
              'SUPPORT_MEMBERSHIP_GRANT_ROLE: the member is support portal only (kind SUPPORT) and the role is not ' +
              'APP_SUPPORT or APP_SUPPORT_SENIOR. Convert them with ' +
              'PUT /tenant/workspace/members/:id/kind first.',
          }),
        },
      },
    },
    async (req) => {
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'grant a member access to an Application');
      const { id } = MemberIdParam.parse(req.params);
      const body = GrantBody.parse(req.body);
      const grant = await tenantWorkspacesService.setMemberGrant({
        tenantId: req.tenantId!,
        membershipId: id,
        applicationId: body.applicationId,
        role: body.role as ApplicationGrantRole,
      });
      void recordSecurityEvent({
        type: 'member.app_grant_set',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: body.applicationId,
        ...requestContext(req),
        metadata: { membershipId: id, role: body.role },
      });
      return { success: true, data: grant };
    },
  );

  app.delete(
    '/members/:id/grants/:applicationId',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: "Remove a member's grant on one Application",
        description:
          'Requires the **OWNER or ADMIN** workspace role.\n\n' +
          'Removing the LAST grant leaves the member with access to no Application. ' +
          'Before 2.0.0-rc.3 it instead returned them to workspace-wide read, a ' +
          'de-scoping call that widened access. Re-grant to restore.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, applicationId: { type: 'string' } },
          required: ['id', 'applicationId'],
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { removed: { type: 'boolean', enum: [true] } },
              required: ['removed'],
            },
            'Grant removed.',
          ),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403: `${TENANT_SESSION_ERRORS[403]} Or ${OWNER_ADMIN_ROLE_ERROR}`,
            404:
              'MEMBERSHIP_NOT_FOUND: no membership with that id in this workspace; or ' +
              'APP_GRANT_NOT_FOUND: no grant for that application on this membership.',
          }),
        },
      },
    },
    async (req) => {
      const { id, applicationId } = GrantParam.parse(req.params);
      await tenantWorkspacesService.removeMemberGrant({
        tenantId: req.tenantId!,
        membershipId: id,
        applicationId,
      });
      void recordSecurityEvent({
        type: 'member.app_grant_removed',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId,
        ...requestContext(req),
        metadata: { membershipId: id },
      });
      return { success: true, data: { removed: true } };
    },
  );

  app.get(
    '/invitations',
    {
      config: { access: { floor: true } },
      // OWNER/ADMIN, matching the POST directly below. The two halves of one
      // resource disagreed: creating an invitation was ADMIN-gated while
      // reading the list of them, pending invitee addresses and the workspace
      // role each was offered, was open to any MEMBER. A role floor that only
      // covers the write half is not a role floor.
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'List invitations for this workspace',
        description: 'Requires the **OWNER or ADMIN** workspace role, same as creating one.',
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(ref('WorkspaceInvitation'), 'A page of invitations for this workspace, newest first.'),
          ...errs({
            400: 'VALIDATION_ERROR: `limit` or `offset` is out of range.',
            ...TENANT_SESSION_ERRORS,
            403:
              `${TENANT_SESSION_ERRORS[403]}; or TENANT_ROLE_INSUFFICIENT: listing invitations ` +
              'requires OWNER or ADMIN, same as creating one.',
          }),
        },
      },
    },
    async (req) => {
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const { items, total } = await tenantWorkspacesService.listInvitations(req.tenantId!, {
        take,
        skip,
      });
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.post(
    '/invitations',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Create an invitation. Returns a one-time-show token to share via the link.',
        description:
          'Requires the **OWNER or ADMIN** workspace role.',
        body: {
          type: 'object',
          required: ['email', 'role'],
          properties: {
            email: { type: 'string', format: 'email' },
            role: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
            appGrants: appGrantsJsonSchema,
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: {
                invitation: ref('WorkspaceInvitation'),
                token: {
                  type: 'string',
                  description: 'Raw invitation token. Shown exactly once, store it now.',
                },
                emailSent: { type: 'boolean' },
                warning: { type: 'string' },
              },
              required: ['invitation', 'token', 'emailSent', 'warning'],
            },
            'The created invitation.',
          ),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403:
              `${TENANT_SESSION_ERRORS[403]} Or TENANT_ROLE_INSUFFICIENT: an ADMIN caller ` +
              'tried to invite an ADMIN or OWNER (ADMIN may only invite MEMBER).',
            400: 'APP_GRANT_MEMBER_ONLY: appGrants were sent on an OWNER or ADMIN invitation.',
            404: 'APPLICATION_NOT_FOUND: an appGrants entry names an application outside this workspace.',
            409: 'INVITE_TARGET_ALREADY_MEMBER: that email is already a member of this workspace.',
          }),
        },
      },
    },
    async (req, reply) => {
      const body = InviteBody.parse(req.body);
      const result = await tenantWorkspacesService.createInvitation({
        tenantId: req.tenantId!,
        invitedById: req.tenantUser!.id,
        invitedByRole: req.tenantRole!,
        email: body.email,
        role: body.role as TenantRole,
        ...(body.appGrants !== undefined && { appGrants: body.appGrants }),
      });
      return reply.status(201).send({
        success: true,
        data: {
          invitation: result.invitation,
          /** Raw token. Even when emailSent is true we still return it so operators can re-share manually if delivery fails. */
          token: result.rawToken,
          /** True if Rekey sent the invitation email via the default Resend pool. False otherwise (caller forwards manually). */
          emailSent: result.emailSent,
          warning: result.emailSent
            ? 'The invitation email was sent. The raw token is still here in case you need to re-share manually. It is shown only once.'
            : 'Store this token now. It is shown exactly once and cannot be recovered. Share via the URL: ' +
              '<panelUrl>/accept-invite?token=' + result.rawToken,
        },
      });
    },
  );

  app.post(
    '/invitations/:id/resend',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Send a pending or expired invitation again, with a fresh link',
        description:
          'Requires the **OWNER or ADMIN** workspace role. Issues a new link and a new 7-day expiry for ' +
          'the same email and role, and emails it where this deployment can send mail. The previous link ' +
          'stops working. Sending `appGrants` replaces the apps a MEMBER gets on joining; leaving it out ' +
          'keeps them.\n\n' +
          'The invitation\'s `kind` is never changed by a resend. One sent for a support agent ' +
          '(`kind: SUPPORT`) stays one when its apps are cleared, the invitee then joins as a support ' +
          'agent who reaches nothing yet, and it refuses an app grant that is not a support level. To ' +
          'invite the same person as a workspace member instead, revoke it and send a new invitation.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: { type: 'object', nullable: true, properties: { appGrants: appGrantsJsonSchema } },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                token: { type: 'string', description: 'Raw invitation token for the new link.' },
                emailSent: { type: 'boolean' },
                expiresAt: { type: 'string', format: 'date-time' },
                kind: {
                  type: 'string',
                  enum: ['STANDARD', 'SUPPORT'],
                  description: 'The kind of membership the invitation creates. As it was before the resend.',
                },
                appGrants: appGrantsJsonSchema,
              },
              required: ['token', 'emailSent', 'expiresAt', 'kind', 'appGrants'],
            },
            'The new link token, and whether it was emailed.',
          ),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403:
              `${TENANT_SESSION_ERRORS[403]} Or TENANT_ROLE_INSUFFICIENT: an ADMIN caller ` +
              "tried to resend an ADMIN's or OWNER's invitation.",
            404:
              'INVITATION_NOT_FOUND: no invitation with that id in this workspace; or APPLICATION_NOT_FOUND: ' +
              'an appGrants entry names an application outside this workspace.',
            400:
              'INVITATION_NOT_USABLE: already accepted or revoked; or APP_GRANT_MEMBER_ONLY: appGrants ' +
              'were sent on an OWNER or ADMIN invitation.',
            409:
              'INVITE_TARGET_ALREADY_MEMBER: that email has joined the workspace another way; or ' +
              'SUPPORT_MEMBERSHIP_GRANT_ROLE: the invitation is for a support portal only account (kind SUPPORT) and appGrants ' +
              'names a level that is not APP_SUPPORT or APP_SUPPORT_SENIOR.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = InvIdParam.parse(req.params);
      const appGrants = ResendBody.parse(req.body)?.appGrants;
      const result = await resendInvitation({
        tenantId: req.tenantId!,
        invitationId: id,
        actorId: req.tenantUser!.id,
        actorRole: req.tenantRole!,
        ...(appGrants !== undefined && { appGrants }),
      });
      return {
        success: true,
        data: {
          token: result.rawToken,
          emailSent: result.emailSent,
          expiresAt: result.expiresAt.toISOString(),
          kind: result.kind,
          appGrants: result.appGrants,
        },
      };
    },
  );

  app.delete(
    '/invitations/:id',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Revoke a pending invitation',
        description:
          'Requires the **OWNER or ADMIN** workspace role.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: ok(ref('WorkspaceInvitation'), 'The revoked invitation (idempotent, same row if already revoked).'),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            403:
              `${TENANT_SESSION_ERRORS[403]} Or TENANT_ROLE_INSUFFICIENT: an ADMIN caller ` +
              "tried to revoke an ADMIN's or OWNER's invitation.",
            404: 'INVITATION_NOT_FOUND: no invitation with that id in this workspace.',
            400:
              'INVITATION_ALREADY_ACCEPTED: already accepted; remove the resulting member instead.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = InvIdParam.parse(req.params);
      const inv = await tenantWorkspacesService.revokeInvitation({
        tenantId: req.tenantId!,
        invitationId: id,
        actorRole: req.tenantRole!,
      });
      return { success: true, data: inv };
    },
  );

  // ---------- Email logs (workspace-wide, read-only) ----------

  app.get(
    '/email-logs',
    {
      config: { access: { scope: 'activity:read' } },
      // OWNER/ADMIN, matching GET /api/v1/tenant/security-events. Both are
      // workspace-level operator audit surfaces and they disagreed: the
      // security-events log was ADMIN-only on the stated grounds that it
      // "carries IPs and event metadata a plain MEMBER shouldn't see", while
      // this one handed any MEMBER every operator's email address plus the
      // subject and delivery status of workspace password-reset, magic-link
      // and invitation mail. Same class of data, same floor.
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'List recent SYSTEM email send-logs for the workspace (operator/invite mail, not per-app)',
        description:
          'Requires the **OWNER or ADMIN** workspace role, same as the workspace security-event log.\n\n' +
          'System mail only, operator magic-link/password-reset + workspace invitations (sends not ' +
          'tied to an Application). Per-application email logs live under the Application itself.',
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 200 },
            offset: { type: 'integer', minimum: 0, maximum: 2147483647 },
            status: { type: 'string', enum: ['sent', 'error', 'no_transport', 'suppressed', 'pending', 'unknown', 'scheduled', 'canceled'] },
          },
        },
        response: {
          200: okPage(WorkspaceEmailLogRow, 'A page of system email send-logs for the workspace.'),
          ...errs(TENANT_SESSION_ERRORS),
        },
      },
    },
    async (req) => {
      const q = WorkspaceLogQuery.parse(req.query);
      // The service defaults to 100 when no limit is sent, mirror it so
      // `page.limit` describes the window that was served.
      const limit = q.limit ?? 100;
      const offset = q.offset ?? 0;
      const [rows, total] = await Promise.all([
        emailService.listTenantLogs({
          tenantId: req.tenantId!,
          systemOnly: true,
          limit,
          offset,
          ...(q.status !== undefined && { status: q.status }),
        }),
        emailService.countTenantLogs({
          tenantId: req.tenantId!,
          systemOnly: true,
          ...(q.status !== undefined && { status: q.status }),
        }),
      ]);
      return {
        success: true,
        data: paged(
          rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
          total,
          limit,
          offset,
        ),
      };
    },
  );
}

/**
 * Redeem a workspace-bound operator invite (`rp_opinv_…`, minted by the
 * super-admin, e.g. by `rekey init --owner-email`) and audit it against the
 * workspace joined.
 */
async function redeemBoundOperatorInvite(
  req: FastifyRequest,
  rawToken: string,
): ReturnType<typeof redeemWorkspaceInvite> {
  const result = await redeemWorkspaceInvite({
    rawToken,
    tenantUserId: req.tenantUser!.id,
    sessionStamp: req.tenantSessionStamp ?? null,
  });
  void recordSecurityEvent({
    type: 'operator.invite_redeemed',
    actorType: 'operator',
    actorId: req.tenantUser!.id,
    tenantId: result.membership.tenantId,
    ...requestContext(req),
    metadata: { inviteId: result.inviteId, via: 'accept', joinedAs: result.membership.role },
  });
  return result;
}

/**
 * Endpoints for accepting / previewing an invitation token.
 *
 * - GET /preview is unauthenticated, the recipient can see the workspace
 *   name + role *before* they sign up, so they know what they're agreeing to.
 * - POST /accept requires a valid tenant session (the invitee must already
 *   have an account). The panel flow is: visit the invite URL → if not
 *   signed in, sign up or sign in → POST the token to accept.
 *
 * Both also take a workspace-bound operator invite (`rp_opinv_…`) and answer
 * with the same shapes and codes, so one panel page serves both links.
 */
export async function tenantInvitationPublicRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/preview',
    {
      schema: {
        tags: ['Tenant · Workspace'],
        security: [],
        summary: 'Preview an invitation by token (unauthenticated)',
        description:
          'Also takes a workspace-bound operator invite key (`rp_opinv_…`, minted by the super-admin ' +
          'with `tenantId`), with the same response and codes. An unbound operator invite key reads as ' +
          'INVITATION_NOT_FOUND: it is redeemed at sign-up, not here.',
        querystring: {
          type: 'object',
          required: ['token'],
          properties: { token: { type: 'string', minLength: 1, maxLength: 512 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                tenantId: { type: 'string' },
                tenantName: { type: 'string' },
                role: { type: 'string', enum: ['OWNER', 'ADMIN', 'MEMBER'] },
                kind: {
                  type: 'string',
                  enum: ['STANDARD', 'SUPPORT'],
                  description: 'SUPPORT: the invitee joins as a support agent and works in the support portal only.',
                },
                applications: {
                  type: 'array',
                  description: 'The Applications the invitation gives a level on. Empty for an operator invite key.',
                  items: {
                    type: 'object',
                    properties: { name: { type: 'string' }, slug: { type: 'string' }, level: { type: 'string' } },
                    required: ['name', 'slug', 'level'],
                  },
                },
                invitedEmail: { type: 'string', format: 'email' },
                expiresAt: { type: 'string', format: 'date-time' },
              },
              required: ['tenantId', 'tenantName', 'role', 'kind', 'applications', 'invitedEmail', 'expiresAt'],
            },
            'The workspace + role this invitation grants, without consuming it.',
          ),
          ...errs({
            404: 'INVITATION_NOT_FOUND: the token is unknown.',
            400:
              'INVITATION_REVOKED: the invitation was revoked; or ' +
              'INVITATION_ALREADY_ACCEPTED: already used; or ' +
              'INVITATION_EXPIRED: past its `expiresAt`.',
          }),
        },
      },
    },
    async (req) => {
      const { token } = PreviewQuery.parse(req.query);
      const result = isOperatorInviteToken(token)
        ? await previewWorkspaceInvite(token)
        : await tenantWorkspacesService.previewInvitation(token);
      return { success: true, data: result };
    },
  );
}

export async function tenantInvitationAuthRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.post(
    '/accept',
    {
      // Open to a support membership: an agent invited to a second workspace
      // accepts with the session they already have.
      config: { access: { open: true }, supportSurface: 'self' },
      schema: {
        tags: ['Tenant · Workspace'],
        security: [{ tenantSession: [] }],
        summary: 'Accept an invitation. Returns a session scoped to the joined workspace.',
        description:
          'Also redeems a workspace-bound operator invite key (`rp_opinv_…`), for an operator who ' +
          'already has an account: the signed-in email must be the one the key was minted for, and the ' +
          'key is consumed once.',
        body: {
          type: 'object',
          required: ['token'],
          properties: { token: { type: 'string', minLength: 1, maxLength: 512 } },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                membership: AcceptedMembershipRow,
                accessToken: { type: 'string' },
                accessTokenExpiresAt: { type: 'string', format: 'date-time' },
                refreshToken: { type: 'string' },
                refreshTokenExpiresAt: { type: 'string', format: 'date-time' },
              },
              required: [
                'membership',
                'accessToken',
                'accessTokenExpiresAt',
                'refreshToken',
                'refreshTokenExpiresAt',
              ],
            },
            'The new membership plus a session scoped to the joined workspace.',
          ),
          ...errs({
            ...TENANT_SESSION_ERRORS,
            400:
              'INVITATION_NOT_USABLE: missing, revoked, or already accepted; or ' +
              'INVITATION_EXPIRED: past its `expiresAt`.',
            403:
              'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of the active workspace. ' +
              "Or INVITATION_EMAIL_MISMATCH: the signed-in operator's email does not match the invitation's.",
          }),
        },
      },
    },
    async (req) => {
      const body = AcceptBody.parse(req.body);
      const result = isOperatorInviteToken(body.token)
        ? await redeemBoundOperatorInvite(req, body.token)
        : await tenantWorkspacesService.acceptInvitation({
            rawToken: body.token,
            tenantUserId: req.tenantUser!.id,
            sessionStamp: req.tenantSessionStamp ?? null,
          });
      return {
        success: true,
        data: {
          membership: result.membership,
          accessToken: result.accessToken,
          accessTokenExpiresAt: result.accessTokenExpiresAt.toISOString(),
          refreshToken: result.refreshToken,
          refreshTokenExpiresAt: result.refreshTokenExpiresAt.toISOString(),
        },
      };
    },
  );
}
