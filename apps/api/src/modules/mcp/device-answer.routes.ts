/**
 * What a hosted page calls for a sign-in from another device (RFC 8628): the
 * hosted portal, or a verification page of the Application's own. The same
 * callers, and the same refusals, as `/oauth/authorize/preview` and `/grant`.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Application } from '@prisma/client';
import { z } from 'zod';
import { RekeyError } from '../../lib/error.js';
import { attributedAuthClientIp, authRateLimit } from '../../lib/rate-limit.js';
import { TOKEN_BODY_LIMIT } from '../../lib/body-limits.js';
import { errs } from '../../lib/openapi.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { requirePublishableOrSecretKey, requireScope } from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { refuseWhileImpersonating } from '../../middleware/impersonation.js';
import { consentOrganizationChoices } from './oauth.service.js';
import { handoffOrganization } from './handoff-organization.js';
import { authorizationNeedsDeviceSession, requirePortalCallerForPublishableKey } from './portal-authorize.js';
import { formatUserCode } from './device-codes.js';
import {
  approveDeviceRequest,
  denyDeviceRequest,
  openDeviceRequest,
  resolveDeviceApp,
  type OpenDeviceRequest,
} from './device-authorization.js';

const SlugParam = z.object({ slug: z.string().min(1).max(40) });

const UserCode = z.string().min(1).max(64);
const PreviewBody = z.object({ user_code: UserCode }).strict();
const AnswerBody = z
  .object({
    user_code: UserCode,
    allow: z.boolean(),
    organization_id: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

export const DEVICE_GATE_404 =
  'DEVICE_AUTHORIZATION_DISABLED: `authConfig.deviceAuthorizationEnabled` is off; or MCP_NOT_FOUND: the ' +
  'Application does not exist, or neither `authConfig.mcpEnabled` nor `authConfig.oidcEnabled` is on.';
const CODE_REFUSED =
  'DEVICE_USER_CODE_INVALID: the code is wrong, has expired, or was already answered.';
const WRONG_CODES_LIMITED =
  'RATE_LIMITED: too many requests, or too many wrong codes from this account or address. Honour the `Retry-After` header.';

const answeredByHostedPage = [
  requirePublishableOrSecretKey,
  requirePortalCallerForPublishableKey,
  requireScope('auth:write'),
  requireUserSession,
  refuseWhileImpersonating('approve a sign-in on another device'),
];

/** The request a hosted page names, with the checks `/oauth/authorize/preview` and `/grant` make of the same callers. */
async function openForHostedPage(
  req: FastifyRequest,
  typed: string,
): Promise<{ application: Application; endUser: { id: string; email: string }; open: OpenDeviceRequest }> {
  const { slug } = SlugParam.parse(req.params);
  const application = await resolveDeviceApp(slug);
  if (req.application?.id !== application.id) {
    throw new RekeyError({
      statusCode: 403,
      code: 'SESSION_HANDOFF_FORBIDDEN',
      message: 'The presented key belongs to a different Application.',
      fix: `Use the key for the Application "${slug}".`,
    });
  }
  const endUser = req.endUser!;
  const open = await openDeviceRequest({
    application,
    endUserId: endUser.id,
    address: attributedAuthClientIp(req),
    typed,
  });
  // Security invariant: a portal or website session holds no device slot, so on
  // an Application that binds every sign-in to one it may not approve another.
  if (req.slotlessSession) throw authorizationNeedsDeviceSession(open.client.clientName);
  return { application, endUser, open };
}

export function recordDeviceApproval(
  req: FastifyRequest,
  application: Application,
  endUserId: string,
  open: OpenDeviceRequest,
  organizationId: string | null,
  via: 'portal' | 'secret_key' | 'api_page',
): void {
  void recordSecurityEvent({
    type: 'user.device_code_approved',
    actorType: 'end_user',
    actorId: endUserId,
    applicationId: application.id,
    ...requestContext(req),
    metadata: {
      clientId: open.client.id,
      scope: open.grant.scope,
      ...(open.grant.resource && { resource: open.grant.resource.uri }),
      organizationId,
      via,
    },
  });
}

export async function deviceAnswerRoutes(app: FastifyInstance): Promise<void> {
  const hostedErrors = {
    401: 'API_KEY_MISSING / API_KEY_INVALID / USER_TOKEN_MISSING / USER_TOKEN_INVALID / USER_TOKEN_WRONG_APPLICATION.',
    403:
      'API_KEY_SCOPE_INSUFFICIENT: the secret key lacks `auth:write`; SESSION_HANDOFF_FORBIDDEN: the key belongs ' +
      'to another Application, or a publishable key came without the deployment caller secret; ' +
      'IMPERSONATION_ACTION_FORBIDDEN: the session is an operator’s; AUTHORIZATION_NEEDS_DEVICE_SESSION: a ' +
      'hosted-portal or website session on an Application that binds sign-in to a device.',
    404: DEVICE_GATE_404,
    429: WRONG_CODES_LIMITED,
  };

  app.post(
    '/:slug/oauth/device/preview',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      preHandler: answeredByHostedPage,
      config: { rateLimit: authRateLimit(30) },
      schema: {
        tags: ['MCP · OAuth'],
        summary: 'Describe a sign-in from another device before asking the end-user',
        description:
          'For the hosted portal, or a verification page of your own: the code the signed-in user typed, and what ' +
          'the consent screen must show for it. Same credentials as `/oauth/authorize/preview`. Allows nothing. ' +
          'Say on the page to go on only if they started this on their own device.',
        body: { type: 'object', required: ['user_code'], properties: { user_code: { type: 'string' } } },
        response: {
          200: {
            description: 'The code is live. Show these to the end-user and ask.',
            type: 'object',
            properties: {
              user_code: { type: 'string', description: 'As the device shows it, `XXXX-XXXX`.' },
              client_id: { type: 'string' },
              client_name: {
                type: 'string',
                nullable: true,
                description: 'The name the client gave itself at registration. Unverified: show it as a claim.',
              },
              scope: { type: 'string', description: 'The scopes a grant would carry, space-separated.' },
              resource: {
                type: 'object',
                nullable: true,
                description: 'The MCP server of your own the grant is for. Name it and the host of `uri`.',
                properties: {
                  uri: { type: 'string' },
                  name: { type: 'string' },
                  description: { type: 'string', nullable: true },
                  scopes: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { name: { type: 'string' }, description: { type: 'string' } },
                      required: ['name', 'description'],
                    },
                  },
                },
                required: ['uri', 'name', 'description', 'scopes'],
              },
              account: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
              organizations: {
                type: 'array',
                description: 'Organizations the grant could act for instead of the personal account.',
                items: {
                  type: 'object',
                  properties: { id: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' } },
                  required: ['id', 'name', 'role'],
                },
              },
            },
            required: ['user_code', 'client_id', 'client_name', 'scope', 'resource', 'account', 'organizations'],
          },
          ...errs({ 400: CODE_REFUSED, ...hostedErrors }),
        },
      },
    },
    async (req, reply) => {
      const { application, endUser, open } = await openForHostedPage(req, PreviewBody.parse(req.body ?? {}).user_code);
      const { client, grant, code } = open;
      return reply.header('cache-control', 'no-store').send({
        user_code: formatUserCode(code),
        client_id: client.id,
        client_name: client.clientName,
        scope: grant.scope,
        resource: grant.resource && {
          uri: grant.resource.uri,
          name: grant.resource.name,
          description: grant.resource.description ?? null,
          scopes: grant.resource.scopes ?? [],
        },
        account: { email: endUser.email },
        organizations: await consentOrganizationChoices(application, endUser.id, grant),
      });
    },
  );

  app.post(
    '/:slug/oauth/device/answer',
    {
      bodyLimit: TOKEN_BODY_LIMIT,
      preHandler: answeredByHostedPage,
      config: { rateLimit: authRateLimit(30) },
      schema: {
        tags: ['MCP · OAuth'],
        summary: 'Allow or deny a sign-in from another device',
        description:
          'Records the end-user’s answer to the code they typed. Call it only after showing them what `/preview` ' +
          'returned and getting a click. With `allow: true` the device gets its tokens on its next poll. A code is ' +
          'answered once.',
        body: {
          type: 'object',
          required: ['user_code', 'allow'],
          properties: {
            user_code: { type: 'string' },
            allow: { type: 'boolean' },
            organization_id: {
              type: 'string',
              nullable: true,
              description: 'The organization the grant acts for, from `/preview`. Omitted or `null`: personal.',
            },
          },
        },
        response: {
          200: {
            description: 'Recorded.',
            type: 'object',
            properties: { allowed: { type: 'boolean' } },
            required: ['allowed'],
          },
          ...errs({
            400: `${CODE_REFUSED} INVALID_GRANT_REQUEST: \`organization_id\` on a grant that cannot act for one.`,
            ...hostedErrors,
            403: `${hostedErrors[403]} ORGANIZATION_NOT_MEMBER / ORGANIZATION_ROLE_DISABLED: \`organization_id\` names an organization the end-user cannot act for.`,
          }),
        },
      },
    },
    async (req, reply) => {
      const body = AnswerBody.parse(req.body ?? {});
      const { application, endUser, open } = await openForHostedPage(req, body.user_code);
      reply.header('cache-control', 'no-store');
      if (!body.allow) {
        await denyDeviceRequest(application, open);
        return reply.send({ allowed: false });
      }
      const organizationId = await handoffOrganization({
        application,
        endUserId: endUser.id,
        grant: open.grant,
        requested: body.organization_id,
      });
      await approveDeviceRequest(application, open, {
        endUserId: endUser.id,
        organizationId,
        signedInAt: new Date(),
        // The stamp the session middleware admitted this request's user token against.
        sessionsInvalidBefore: req.sessionStamp ?? null,
      });
      recordDeviceApproval(req, application, endUser.id, open, organizationId, req.authKind === 'publishable' ? 'portal' : 'secret_key');
      return reply.send({ allowed: true });
    },
  );
}
