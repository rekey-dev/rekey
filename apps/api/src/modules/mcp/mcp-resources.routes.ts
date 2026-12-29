/**
 * `GET` and `PUT /api/v1/tenant/applications/:id/mcp-resources`: the MCP
 * servers of its own that an Application accepts Rekey sign-ins on.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AuthConfigSchema,
  MCP_RESOURCES_MAX,
  MCP_RESOURCE_SCOPES_MAX,
  McpResourcesSchema,
  canonicalResourceUri,
  type McpResource,
} from '@rekey.dev/shared-types';
import { ensureAppAccess } from '../../lib/app-access.js';
import { RekeyError } from '../../lib/error.js';
import { errs, ok } from '../../lib/openapi.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import { assertOperatorVerifiedForCredential } from '../tenant-auth/operator-confirmation.js';
import { mcpIssuer } from './oauth.service.js';

const Params = z.object({ id: z.string().min(1) });
const Body = z.object({ resources: McpResourcesSchema }).strict();

const RESOURCES_JSON_SCHEMA = {
  type: 'array',
  maxItems: MCP_RESOURCES_MAX,
  items: {
    type: 'object',
    required: ['uri', 'name'],
    properties: {
      uri: {
        type: 'string',
        maxLength: 500,
        description:
          'The https URL clients connect to (http on localhost only), with no fragment. Stored with the scheme ' +
          'and host in lower case; the path is compared exactly, trailing slash included. It is the `aud` of ' +
          "the server's tokens.",
      },
      name: { type: 'string', maxLength: 60, description: 'What the consent screen calls the server.' },
      description: { type: 'string', maxLength: 200, description: 'Shown under the permissions on the consent screen.' },
      scopes: {
        type: 'array',
        maxItems: MCP_RESOURCE_SCOPES_MAX,
        description: 'Scopes clients may ask for. `openid`, `profile`, `email` and `mcp:account` are refused.',
        items: {
          type: 'object',
          required: ['name', 'description'],
          properties: {
            name: { type: 'string', maxLength: 64 },
            description: { type: 'string', maxLength: 200, description: 'What the consent screen says it allows.' },
          },
        },
      },
    },
  },
} as const;

const RESPONSE = ok(
  { type: 'object', properties: { resources: RESOURCES_JSON_SCHEMA }, required: ['resources'] },
  'The listed MCP servers.',
);

const SHARED_ERRORS = {
  401: 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID: no valid operator session.',
  404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
} as const;

function hostedServerListed(uri: string): RekeyError {
  return new RekeyError({
    statusCode: 400,
    code: 'MCP_RESOURCE_IS_HOSTED',
    message: `${uri} is the hosted account server Rekey runs for this Application, which needs no entry.`,
    fix: 'List the URL of an MCP server you run yourself.',
  });
}

/**
 * Replace the list under the row lock every other writer of `authConfig`
 * takes, so a save here and one on another settings page cannot undo each other.
 */
async function replaceMcpResources(applicationId: string, resources: McpResource[]): Promise<McpResource[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM applications WHERE id = ${applicationId} FOR NO KEY UPDATE`;
    const app = await tx.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { slug: true, authConfig: true },
    });
    const hosted = canonicalResourceUri(mcpIssuer(app.slug));
    if (resources.some((r) => r.uri === hosted)) throw hostedServerListed(mcpIssuer(app.slug));
    const next = AuthConfigSchema.parse({ ...AuthConfigSchema.parse(app.authConfig), mcpResources: resources });
    await tx.application.update({ where: { id: applicationId }, data: { authConfig: next as object } });
    return resources;
  });
}

/** Registered inside the tenant Applications routes, which hold the session check. */
export async function mcpResourceSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/:id/mcp-resources',
    {
      config: { access: { scope: 'auth-config:read' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: "List an Application's own MCP servers",
        description:
          'The MCP servers you run that accept Rekey sign-ins, each a `resource` clients may name (RFC 8707). ' +
          'Requires **read** access to this Application.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        response: {
          200: RESPONSE,
          ...errs({
            ...SHARED_ERRORS,
            403: 'SCOPE_INSUFFICIENT: the membership does not hold `auth-config:read`.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { authConfig } = await prisma.application.findUniqueOrThrow({ where: { id }, select: { authConfig: true } });
      return { success: true, data: { resources: AuthConfigSchema.parse(authConfig).mcpResources ?? [] } };
    },
  );

  app.put(
    '/:id/mcp-resources',
    {
      config: { access: { scope: 'auth-config:write' } },
      schema: {
        tags: ['Tenant · Applications'],
        security: [{ tenantSession: [] }],
        summary: "Set an Application's own MCP servers",
        description:
          'Replaces the whole list. Requires **write** access to this Application, OWNER/ADMIN, or a MEMBER with ' +
          'an `APP_ADMIN` grant on it.\n\n' +
          'Removing a server ends its tokens: they introspect as inactive and stop refreshing. Listing the same ' +
          'URL again makes them work again until they expire. Tokens are granted only while ' +
          '`authConfig.mcpEnabled` is on. See docs/mcp.md.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: { type: 'object', required: ['resources'], properties: { resources: RESOURCES_JSON_SCHEMA } },
        response: {
          200: RESPONSE,
          ...errs({
            ...SHARED_ERRORS,
            400:
              'BAD_REQUEST or VALIDATION_ERROR: a URL is not https, has a fragment or is listed twice, a text is too long, or a ' +
              'scope is reserved; MCP_RESOURCE_IS_HOSTED: the URL is the hosted account server.',
            403:
              'TENANT_ROLE_INSUFFICIENT / APP_ACCESS_DENIED / SCOPE_INSUFFICIENT: no write access here; or ' +
              'EMAIL_NOT_VERIFIED: the operator has not confirmed their own email address.',
          }),
        },
      },
    },
    async (req) => {
      const { id } = Params.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      await assertOperatorVerifiedForCredential(req.tenantUser!.id, 'change which MCP servers accept its sign-ins');
      const resources = await replaceMcpResources(id, Body.parse(req.body ?? {}).resources);
      void recordSecurityEvent({
        type: 'app.auth_config_updated',
        actorType: 'operator',
        actorId: req.tenantUser!.id,
        tenantId: req.tenantId!,
        applicationId: id,
        ...requestContext(req),
        metadata: { changed: ['mcpResources'], mcpResources: resources.map((r) => r.uri) },
      });
      return { success: true, data: { resources } };
    },
  );
}
