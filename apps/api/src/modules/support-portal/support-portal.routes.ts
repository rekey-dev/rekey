/**
 * The support portal's own routes: its public look, where a signed-in operator
 * finds an Application by slug, and the Application's support settings.
 *
 * The actions a support level performs are the existing operator routes under
 * `/api/v1/tenant/applications/:id`, each tagged with its support action. See
 * `lib/support-access.ts` for how a support grant is admitted to them.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  SUPPORT_ACTIONS,
  SUPPORT_ACTION_LABEL,
  SupportConfigSchema,
  isSupportGrantRole,
  parseSupportConfig,
  supportActionsFor,
  type SupportAction,
} from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { ok, errs, type JsonSchema } from '../../lib/openapi.js';
import { ensureAppAccess } from '../../lib/app-access.js';
import { resolveGrantSet } from '../../lib/access-context.js';
import { NO_SCOPES } from '../../lib/operator-scopes.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { hasSecondFactor } from '../../lib/support-access.js';
import { verifyTenantAccessToken } from '../../lib/tenant-jwt.js';
import { requireTenantRole, requireTenantSession } from '../../middleware/tenant-session.js';
import type { TenantMembershipKind, TenantRole } from '@prisma/client';
import { portalAccessFor, portalLook, portalStanding } from './portal-access.js';
import { HANDOFF_TTL_SECONDS, issueHandoff, portalRefusal, supportPortalNotFound } from './support-handoff.js';

const SlugParam = z.object({ slug: z.string().min(1).max(120) });
const SlugQuery = z.object({ slug: z.string().min(1).max(120) });
const AppParams = z.object({ id: z.string().min(1) });
const HandoffBody = z.object({ slug: z.string().min(1).max(120), binding: z.string().length(43) }).strict();

const PORTAL_ITEM = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    name: { type: 'string', description: "The portal's title." },
    enabled: { type: 'boolean', description: 'False while the Application has its portal switched off.' },
    requireMfa: { type: 'boolean', description: 'The portal refuses an account with no second factor.' },
  },
  required: ['slug', 'name', 'enabled', 'requireMfa'],
} as const;

/**
 * The portals one membership is an agent on, in its workspace: those where
 * its standing (`portalStanding`, the one rule) is a support level. An
 * owner, an admin or a full-access grant may use a portal too, but is not an
 * agent of it, and is not listed.
 */
async function portalsIn(
  tenantId: string,
  membership: { id: string; role: TenantRole; kind: TenantMembershipKind },
): Promise<Array<{ slug: string; name: string; enabled: boolean; requireMfa: boolean }>> {
  // Cached per membership and invalidated by every grant write.
  const grants = await resolveGrantSet({ tenantId, role: membership.role, membershipId: membership.id, scopes: NO_SCOPES });
  const supportIds = [...grants.byApplication]
    .filter(([, grant]) => {
      const standing = portalStanding(membership, grant);
      return standing !== null && isSupportGrantRole(standing);
    })
    .map(([id]) => id);
  if (supportIds.length === 0) return [];
  const applications = await prisma.application.findMany({
    where: { id: { in: supportIds }, tenantId, disabledAt: null },
    select: { slug: true, name: true, portalBranding: true, supportConfig: true },
    orderBy: { name: 'asc' },
  });
  return applications.map((a) => {
    const config = parseSupportConfig(a.supportConfig);
    return { slug: a.slug, name: portalLook(a).name, enabled: config.enabled, requireMfa: config.requireMfa };
  });
}

const LOOK_PROPERTIES = {
  name: { type: 'string', description: "The portal's title." },
  applicationName: { type: 'string' },
  logoUrl: { type: 'string', nullable: true },
  primaryColor: { type: 'string', nullable: true },
} as const;
const LOOK_REQUIRED = ['name', 'applicationName', 'logoUrl', 'primaryColor'] as const;

const CONFIG_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean', description: 'Off: support grants on this Application reach nothing.' },
    name: { type: 'string', maxLength: 60, description: "The portal's title. Absent: the Application's name plus \"Support\"." },
    requireMfa: { type: 'boolean', description: 'Refuse a support grant whose holder has no TOTP or passkey enrolled.' },
    requireReason: { type: 'boolean', description: 'Refuse a support action sent without a reason.' },
    agentActions: { type: 'array', items: { type: 'string', enum: [...SUPPORT_ACTIONS] } },
    seniorActions: { type: 'array', items: { type: 'string', enum: [...SUPPORT_ACTIONS] } },
  },
  required: ['enabled', 'requireMfa', 'requireReason', 'agentActions', 'seniorActions'],
};

export async function supportPortalPublicRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/config/:slug',
    {
      // Anonymous, so it is rate-limited per address: it must not be a cheap
      // way to learn which slugs have a support portal.
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Public · Support portal'],
        security: [],
        summary: "Title and look of one Application's support portal",
        description:
          'What the support portal shows before anyone signs in. 404 when the Application does not ' +
          'exist, is disabled or has the support portal switched off; the three are indistinguishable.',
        params: { type: 'object', required: ['slug'], properties: { slug: { type: 'string' } } },
        response: {
          200: ok(
            { type: 'object', properties: { slug: { type: 'string' }, ...LOOK_PROPERTIES }, required: ['slug', ...LOOK_REQUIRED] },
            "The portal's title and look.",
          ),
          ...errs({
            400: 'VALIDATION_ERROR: the slug exceeds 120 characters.',
            404: 'SUPPORT_PORTAL_NOT_FOUND: no support portal at this slug.',
            429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
          }),
        },
      },
    },
    async (req) => {
      const { slug } = SlugParam.parse(req.params);
      const application = await prisma.application.findUnique({
        where: { slug },
        select: { slug: true, name: true, portalBranding: true, supportConfig: true, disabledAt: true },
      });
      if (!application || application.disabledAt !== null || !parseSupportConfig(application.supportConfig).enabled) {
        throw supportPortalNotFound();
      }
      return { success: true, data: { slug: application.slug, ...portalLook(application) } };
    },
  );
}

export async function supportPortalSessionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.get(
    '/resolve',
    {
      config: { access: { open: true }, supportSurface: 'self' },
      schema: {
        tags: ['Tenant · Support portal'],
        security: [{ tenantSession: [] }],
        summary: 'Find the Application a support portal address names, for the signed-in operator',
        description:
          'Answers which Application and workspace a slug belongs to, when the operator may use its ' +
          'support portal: an owner or admin of that workspace, or a member holding `APP_ADMIN`, ' +
          '`APP_SUPPORT` or `APP_SUPPORT_SENIOR` on the Application (a portal-only account: one of ' +
          'the two support levels only). The operator may belong to it through a workspace other ' +
          'than the active one; `activeWorkspace` says whether a workspace switch is needed first. ' +
          'Someone who is not in the workspace that owns the slug gets 404, the same answer as for a ' +
          'slug that does not exist. A member of that workspace who may not use it gets 403 ' +
          '`SUPPORT_PORTAL_NO_LEVEL` and nothing more, whether the portal is on or off. Someone who ' +
          'may use it, with the portal switched off, gets 403 `SUPPORT_PORTAL_DISABLED` with the ' +
          "portal's title in `details.portalName`.",
        querystring: { type: 'object', required: ['slug'], properties: { slug: { type: 'string', maxLength: 120 } } },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                applicationId: { type: 'string' },
                tenantId: { type: 'string' },
                activeWorkspace: { type: 'boolean' },
              },
              required: ['applicationId', 'tenantId', 'activeWorkspace'],
            },
            'The Application behind this support portal address.',
          ),
          ...errs({
            401: 'TENANT_SESSION_MISSING or TENANT_SESSION_INVALID: no operator session, or not a valid one.',
            403:
              'SUPPORT_PORTAL_NO_LEVEL: a member of the workspace who may not use this portal; ' +
              'SUPPORT_PORTAL_DISABLED: the portal is switched off; or TENANT_MEMBERSHIP_REVOKED: the ' +
              'operator is no longer a member of the active workspace.',
            404: 'SUPPORT_PORTAL_NOT_FOUND: no such portal, or the operator is not in its workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { slug } = SlugQuery.parse(req.query);
      const access = await portalAccessFor(req.tenantUser!.id, slug);
      if (access.kind !== 'ok') throw portalRefusal(access);
      return {
        success: true,
        data: {
          applicationId: access.application.id,
          tenantId: access.application.tenantId,
          activeWorkspace: access.application.tenantId === req.tenantId,
        },
      };
    },
  );

  app.post(
    '/handoff',
    {
      // One bucket per operator: a code is minted per click, and nobody clicks
      // "Open support" twenty times a minute. Not per address: the panel calls
      // this server-side, so the address is the panel's for every operator,
      // and one of them could spend everyone's codes. A vouched client address
      // is still capped by the global limiter's per-address ceiling.
      config: {
        access: { open: true },
        supportSurface: 'self',
        rateLimit: {
          max: 20,
          timeWindow: '1 minute',
          keyGenerator: (r) => (r.tenantUser ? `support-handoff:op:${r.tenantUser.id}` : `support-handoff:ip:${r.ip}`),
        },
      },
      schema: {
        tags: ['Tenant · Support portal'],
        security: [{ tenantSession: [] }],
        summary: 'Issue a one-time code that signs the caller in to one support portal',
        description:
          'Browser sessions only: a personal access token or an MCP client cannot call it. The code ' +
          `lives ${HANDOFF_TTL_SECONDS} seconds, is spent once by \`POST /api/v1/tenant/auth/support-handoff\`, ` +
          'works only for this `slug`, and only together with the value whose SHA-256 is `binding` ' +
          '(the support portal holds that value in a cookie of its own, so a code works only in the ' +
          'browser that started the sign-in). The caller must be able to use the portal, in any of ' +
          'their workspaces. See docs/support-portal.md, "Signing in from the panel".',
        body: {
          type: 'object',
          required: ['slug', 'binding'],
          additionalProperties: false,
          properties: {
            slug: { type: 'string', minLength: 1, maxLength: 120 },
            binding: { type: 'string', minLength: 43, maxLength: 43, description: 'base64url SHA-256 of the value the portal holds.' },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                code: { type: 'string', description: 'Single use. Never log it.' },
                expiresAt: { type: 'string', format: 'date-time' },
              },
              required: ['code', 'expiresAt'],
            },
            'The code.',
          ),
          ...errs({
            400: 'VALIDATION_ERROR: `binding` is not 43 base64url characters.',
            401: 'TENANT_SESSION_MISSING or TENANT_SESSION_INVALID: no operator session, or not a valid one.',
            403:
              'SUPPORT_PORTAL_NO_LEVEL: the caller is in the workspace but may not use this portal (no details); ' +
              'SUPPORT_PORTAL_DISABLED: the portal is switched off (`details.portalName`); or TENANT_MEMBERSHIP_REVOKED.',
            404: 'SUPPORT_PORTAL_NOT_FOUND: no such portal, or the caller is not in its workspace.',
            429: 'RATE_LIMITED: too many codes. Honour the Retry-After header.',
            503: 'DEPENDENCY_UNAVAILABLE: Redis, where the codes are kept, cannot be reached.',
          }),
        },
      },
    },
    async (req) => {
      const body = HandoffBody.parse(req.body ?? {});
      const header = req.headers.authorization ?? '';
      const claims = header.startsWith('Bearer ') ? verifyTenantAccessToken(header.slice(7)) : null;
      const ua = req.headers['user-agent'];
      const issued = await issueHandoff({
        tenantUserId: req.tenantUser!.id,
        slug: body.slug,
        binding: body.binding,
        sessionStamp: req.tenantSessionStamp ?? null,
        sessionId: claims?.sid ?? null,
        ip: req.ip || null,
        userAgent: typeof ua === 'string' && ua.length > 0 ? ua.slice(0, 512) : null,
      });
      return { success: true, data: { code: issued.code, expiresAt: issued.expiresAt.toISOString() } };
    },
  );

  app.get(
    '/mine',
    {
      config: { access: { open: true }, supportSurface: 'self' },
      schema: {
        tags: ['Tenant · Support portal'],
        security: [{ tenantSession: [] }],
        summary: 'The support portals the signed-in operator holds a support level on, in the active workspace',
        description:
          'Where to send a support agent after sign-in. `supportOnly` is true when the active ' +
          'membership is of kind SUPPORT (the same fact as `memberships[].kind` on ' +
          '`GET /tenant/auth/me`): such a session is refused outside its own account and its ' +
          'Applications with 403 `SUPPORT_PORTAL_ONLY`, so the operator panel sends it to one of ' +
          '`portals` instead. `portals` lists the Applications in the active workspace on which the ' +
          'membership holds a support level, and is empty for an agent nobody has given one yet. ' +
          '`elsewhere` lists the same for the operator\'s other workspaces where they are a support ' +
          'agent, so one page can offer every portal without switching workspace. `hasSecondFactor` ' +
          'says whether the account has an authenticator app or a passkey, which a portal with ' +
          '`requireMfa` needs. An owner or admin gets `supportOnly: false` and no portals in the ' +
          'active workspace.',
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                supportOnly: { type: 'boolean' },
                hasSecondFactor: { type: 'boolean' },
                portals: { type: 'array', items: PORTAL_ITEM },
                elsewhere: {
                  type: 'array',
                  items: {
                    ...PORTAL_ITEM,
                    properties: { ...PORTAL_ITEM.properties, tenantId: { type: 'string' }, tenantName: { type: 'string' } },
                    required: [...PORTAL_ITEM.required, 'tenantId', 'tenantName'],
                  },
                },
              },
              required: ['supportOnly', 'hasSecondFactor', 'portals', 'elsewhere'],
            },
            'Whether the active membership is a support agent, and its portals.',
          ),
          ...errs({
            401: 'TENANT_SESSION_MISSING or TENANT_SESSION_INVALID: no operator session, or not a valid one.',
            403: 'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of the active workspace.',
          }),
        },
      },
    },
    async (req) => {
      const userId = req.tenantUser!.id;
      const activeId = req.tenantId!;
      // An unread kind is taken as the narrower one: it lists the same support
      // levels and never more.
      const membership = { id: req.tenantMembershipId!, role: req.tenantRole!, kind: req.tenantMembershipKind ?? 'SUPPORT' };
      // The other workspaces where this account is a support agent. A handful
      // of rows for anyone; most operators have none.
      const others = await prisma.tenantMembership.findMany({
        where: { tenantUserId: userId, kind: 'SUPPORT', tenantId: { not: activeId } },
        select: { id: true, role: true, kind: true, tenantId: true, tenant: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      });
      const [hasFactor, active, elsewhere] = await Promise.all([
        hasSecondFactor(userId),
        portalsIn(activeId, membership),
        Promise.all(
          others.map(async (m) =>
            (await portalsIn(m.tenantId, m)).map((p) => ({ ...p, tenantId: m.tenantId, tenantName: m.tenant.name })),
          ),
        ).then((lists) => lists.flat()),
      ]);
      return {
        success: true,
        data: {
          supportOnly: req.tenantMembershipKind === 'SUPPORT',
          hasSecondFactor: hasFactor,
          portals: active,
          elsewhere,
        },
      };
    },
  );
}

export async function tenantSupportPortalRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.get(
    '/:id/support-portal',
    {
      config: { access: { scope: 'end-users:read' } },
      schema: {
        tags: ['Tenant · Support portal'],
        security: [{ tenantSession: [] }],
        summary: "Get an Application's support portal settings and what the caller may do in it",
        description:
          'Requires **read** access to end-users on this Application. `viewer.actions` is what this ' +
          'caller may do: every action for an owner, an admin or an `APP_ADMIN` grant, the level\'s ' +
          'list for a support grant, and none for a billing or view-only grant.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                application: {
                  type: 'object',
                  properties: { id: { type: 'string' }, slug: { type: 'string' }, ...LOOK_PROPERTIES },
                  required: ['id', 'slug', ...LOOK_REQUIRED],
                },
                config: CONFIG_SCHEMA,
                actions: {
                  type: 'array',
                  description: 'Every support action, with the label the panel and portal show.',
                  items: {
                    type: 'object',
                    properties: { key: { type: 'string' }, label: { type: 'string' } },
                    required: ['key', 'label'],
                  },
                },
                viewer: {
                  type: 'object',
                  properties: {
                    level: { type: 'string', description: 'How this caller reaches the Application.' },
                    actions: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['level', 'actions'],
                },
              },
              required: ['application', 'config', 'actions', 'viewer'],
            },
            'The support portal settings.',
          ),
          ...errs({
            401: 'UNAUTHORIZED: no operator session.',
            403:
              'SUPPORT_PORTAL_DISABLED, SUPPORT_MFA_REQUIRED or SUPPORT_SESSION_REQUIRED for a support ' +
              'grant; SCOPE_INSUFFICIENT when the membership lacks end-users:read.',
            404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParams.parse(req.params);
      const access = await ensureAppAccess(req, id, 'read');
      const application = await prisma.application.findUniqueOrThrow({
        where: { id },
        select: { id: true, slug: true, name: true, portalBranding: true, supportConfig: true },
      });
      const config = parseSupportConfig(application.supportConfig);
      let actions: readonly SupportAction[] = [];
      if (access.level === 'workspace-admin' || access.level === 'APP_ADMIN') actions = SUPPORT_ACTIONS;
      else if (access.level !== 'legacy-member' && isSupportGrantRole(access.level)) {
        actions = supportActionsFor(config, access.level);
      }
      return {
        success: true,
        data: {
          application: { id: application.id, slug: application.slug, ...portalLook(application) },
          config,
          actions: SUPPORT_ACTIONS.map((key) => ({ key, label: SUPPORT_ACTION_LABEL[key] })),
          viewer: { level: access.level, actions },
        },
      };
    },
  );

  app.put(
    '/:id/support-portal',
    {
      config: { access: { floor: true } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Support portal'],
        security: [{ tenantSession: [] }],
        summary: "Replace an Application's support portal settings",
        description:
          'Workspace **owner or admin** only; no grant or scope unlocks it, because it decides what ' +
          'the support levels may do. The body replaces the settings whole; a key left out takes ' +
          'its default.',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        body: CONFIG_SCHEMA.properties ? { type: 'object', properties: CONFIG_SCHEMA.properties } : { type: 'object' },
        response: {
          200: ok(CONFIG_SCHEMA, 'The settings as saved.'),
          ...errs({
            400: 'VALIDATION_ERROR: an unknown key, an unknown action, or a name longer than 60 characters.',
            401: 'UNAUTHORIZED: no operator session.',
            403: 'TENANT_ROLE_INSUFFICIENT: the caller is not an owner or admin of this workspace.',
            404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = AppParams.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const config = SupportConfigSchema.parse(req.body ?? {});
      // Stored without duplicates so a list reads the way it was chosen.
      const stored = {
        ...config,
        agentActions: [...new Set(config.agentActions)],
        seniorActions: [...new Set(config.seniorActions)],
      };
      await prisma.application.update({ where: { id }, data: { supportConfig: stored } });
      void recordSecurityEvent({
        type: 'app.support_portal_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId ?? null,
        applicationId: id,
        ...requestContext(req),
        metadata: { ...stored },
      });
      return { success: true, data: stored };
    },
  );
}
