/**
 * Operator routes for the Lemon Squeezy licence-key import, under
 * `/api/v1/tenant/applications/:id/lemon-squeezy-imports`. Preview first,
 * apply second, as for the subscription import.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { ok, okPage, errs, ref } from '../../lib/openapi.js';
import { PaginationQuery, parsePagination, paged, paginationJsonSchema } from '../../lib/pagination.js';
import { ensureAppAccess } from '../../lib/app-access.js';
import { requireTenantRole, requireTenantSession } from '../../middleware/tenant-session.js';
import { lemonSqueezyImportService } from './lemon-squeezy-import.service.js';

const TENANT_ERRORS = {
  401:
    'TENANT_SESSION_MISSING: no `Authorization: Bearer` header; or TENANT_SESSION_INVALID: ' +
    'the token is invalid, expired, or the operator account no longer exists.',
  403:
    'TENANT_MEMBERSHIP_REVOKED: the operator is no longer a member of this workspace; or ' +
    "TENANT_ROLE_INSUFFICIENT / APP_ACCESS_DENIED: the operator's grant on this Application " +
    'does not allow this.',
} as const;

const OUTCOMES = ['create', 'skip_exists', 'skip_conflict', 'skip_invalid', 'skip_unverified_holder', 'error'] as const;

const AppParam = z.object({ id: z.string().min(1) });
const RunParams = AppParam.extend({ runId: z.string().min(1) });
const DryRunBody = z.object({
  apiKey: z.string().min(1).max(4096),
  storeId: z.number().int().positive().optional(),
});
const ApplyBody = z.object({ apiKey: z.string().min(1).max(4096), confirm: z.string().min(1) });

const API_KEY_FIELD = {
  type: 'string',
  description: 'A Lemon Squeezy API key that can read the store. Used for this request only, never stored.',
} as const;

const RUN = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    applicationId: { type: 'string' },
    status: { type: 'string', enum: ['ready', 'applying', 'applied', 'failed'] },
    startedBy: { type: 'string' },
    storeId: { type: 'integer', nullable: true, description: 'The Lemon Squeezy store the run reads, or null for all.' },
    counts: { type: 'object', additionalProperties: { type: 'integer' } },
    error: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    completedAt: { type: 'string', format: 'date-time', nullable: true },
  },
  required: ['id', 'status', 'counts', 'createdAt'],
} as const;

const ITEM = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    externalId: { type: 'string', description: "Lemon Squeezy's licence key id." },
    keyPrefix: { type: 'string', description: 'The first characters of the key, for recognising it.' },
    email: { type: 'string', nullable: true },
    outcome: { type: 'string', enum: [...OUTCOMES] },
    endUserId: { type: 'string', nullable: true },
    licenseId: { type: 'string', nullable: true },
    detail: { type: 'object', additionalProperties: true },
  },
  required: ['id', 'externalId', 'keyPrefix', 'outcome', 'detail'],
} as const;

function runNotFound(runId: string): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'IMPORT_RUN_NOT_FOUND',
    message: `Import run "${runId}" not found for this Application.`,
    fix: 'List recent Lemon Squeezy import runs to find one.',
  });
}

export async function tenantLemonSqueezyImportRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireTenantSession);

  app.post(
    '/:id/lemon-squeezy-imports',
    {
      config: { access: { scope: 'billing:write' } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }],
        summary: 'Preview importing licence keys from Lemon Squeezy',
        description:
          'Requires the **OWNER or ADMIN** workspace role AND **billing-write** access.\n\n' +
          '**Writes nothing but the run.** Reads every licence key and instance the API key can see ' +
          'and records per key what an apply would do: `create` (with `detail.endUser` `match` or ' +
          '`create`), `skip_exists` (already imported here), `skip_conflict` (a licence in another ' +
          'Application uses the key), `skip_invalid` (no customer email, an unusable key, or an ' +
          'erased end-user), `skip_unverified_holder` (an account at that address can sign in but ' +
          'never confirmed the address, so it may not be the buyer\'s; run a new dry run once it is ' +
          'confirmed). Neither the API key nor any raw licence key is stored.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        body: {
          type: 'object',
          required: ['apiKey'],
          properties: {
            apiKey: API_KEY_FIELD,
            storeId: { type: 'integer', minimum: 1, description: 'Only this Lemon Squeezy store.' },
          },
        },
        response: {
          201: ok(
            {
              type: 'object',
              properties: { runId: { type: 'string' }, counts: RUN.properties.counts },
              required: ['runId', 'counts'],
            },
            'The run to read back, and its tallies.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR: the body failed validation; or LEMON_SQUEEZY_API_KEY_REJECTED: Lemon ' +
              'Squeezy refused the API key; or LEMON_SQUEEZY_IMPORT_TOO_LARGE: more rows than one ' +
              'import reads.',
            ...TENANT_ERRORS,
            404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.',
            502: 'LEMON_SQUEEZY_UNAVAILABLE: Lemon Squeezy did not answer usefully.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const body = DryRunBody.parse(req.body ?? {});
      const application = await prisma.application.findUniqueOrThrow({ where: { id } });
      const result = await lemonSqueezyImportService.dryRun({
        application,
        apiKey: body.apiKey,
        storeId: body.storeId,
        startedBy: req.tenantUser!.id,
      });
      return reply.status(201).send({ success: true, data: result });
    },
  );

  app.get(
    '/:id/lemon-squeezy-imports',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }],
        summary: 'List Lemon Squeezy import runs',
        description: 'Requires **read** access to this Application. Newest first.',
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: { type: 'object', properties: { ...paginationJsonSchema } },
        response: {
          200: okPage(RUN, 'A page of import runs.'),
          ...errs({ ...TENANT_ERRORS, 404: 'APPLICATION_NOT_FOUND: no application with that id in this workspace.' }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const where = { applicationId: id };
      const [items, total] = await Promise.all([
        prisma.lemonSqueezyImportRun.findMany({ where, take, skip, orderBy: { createdAt: 'desc' } }),
        prisma.lemonSqueezyImportRun.count({ where }),
      ]);
      return { success: true, data: paged(items, total, take, skip) };
    },
  );

  app.get(
    '/:id/lemon-squeezy-imports/:runId',
    {
      config: { access: { scope: 'billing:read' } },
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }],
        summary: 'Read a Lemon Squeezy import run and a page of its keys',
        description: 'Requires **read** access to this Application. The rows are kept after an apply.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, runId: { type: 'string' } },
          required: ['id', 'runId'],
        },
        querystring: {
          type: 'object',
          properties: { outcome: { type: 'string', enum: [...OUTCOMES] }, ...paginationJsonSchema },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                run: RUN,
                items: { type: 'object', properties: { items: { type: 'array', items: ITEM }, page: ref('PageMeta') }, required: ['items', 'page'] },
              },
              required: ['run', 'items'],
            },
            'The run and a page of its keys.',
          ),
          ...errs({
            ...TENANT_ERRORS,
            404: 'APPLICATION_NOT_FOUND; or IMPORT_RUN_NOT_FOUND: no such run on this Application.',
          }),
        },
      },
    },
    async (req) => {
      const { id, runId } = RunParams.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      const { outcome } = z.object({ outcome: z.enum(OUTCOMES).optional() }).parse(req.query);
      const run = await prisma.lemonSqueezyImportRun.findFirst({ where: { id: runId, applicationId: id } });
      if (!run) throw runNotFound(runId);
      const { take, skip } = parsePagination(PaginationQuery.parse(req.query));
      const where = { runId: run.id, ...(outcome !== undefined && { outcome }) };
      const [items, total] = await Promise.all([
        prisma.lemonSqueezyImportItem.findMany({
          where,
          take,
          skip,
          orderBy: { id: 'asc' },
          omit: { keyHash: true },
        }),
        prisma.lemonSqueezyImportItem.count({ where }),
      ]);
      return { success: true, data: { run, items: paged(items, total, take, skip) } };
    },
  );

  app.post(
    '/:id/lemon-squeezy-imports/:runId/apply',
    {
      config: { access: { scope: 'billing:write' } },
      preHandler: requireTenantRole(['OWNER', 'ADMIN']),
      schema: {
        tags: ['Tenant · Licenses'],
        security: [{ tenantSession: [] }],
        summary: 'Apply a previewed Lemon Squeezy import',
        description:
          'Requires the **OWNER or ADMIN** workspace role AND **billing-write** access.\n\n' +
          'Writes the `create` rows the preview decided. Lemon Squeezy is read again with `apiKey` ' +
          '(the same store as the preview), and a key is written only if it and its customer\'s ' +
          'email are unchanged since the preview, and only to a verified account or one nobody can ' +
          'sign in to without proving the address. Each licence keeps its ' +
          'original key, activation limit (as `seatsAllowed`), expiry and status, and its instances ' +
          'become activations under their original `instance_id`. New customers become end-users ' +
          'with no password, unverified, as every import creates them; no email is sent. A row that ' +
          'fails is marked `error` and the run carries on. A run applies once.',
        params: {
          type: 'object',
          properties: { id: { type: 'string' }, runId: { type: 'string' } },
          required: ['id', 'runId'],
        },
        body: {
          type: 'object',
          required: ['apiKey', 'confirm'],
          properties: {
            apiKey: API_KEY_FIELD,
            confirm: { type: 'string', description: "The Application's slug, typed back." },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: { imported: { type: 'integer' }, failed: { type: 'integer' } },
              required: ['imported', 'failed'],
            },
            'What the apply wrote.',
          ),
          ...errs({
            400:
              'VALIDATION_ERROR; or IMPORT_CONFIRM_MISMATCH: `confirm` is not the Application slug; ' +
              'or LEMON_SQUEEZY_API_KEY_REJECTED: Lemon Squeezy refused the API key; or ' +
              'LEMON_SQUEEZY_IMPORT_TOO_LARGE: more rows than one import reads.',
            ...TENANT_ERRORS,
            404: 'APPLICATION_NOT_FOUND; or IMPORT_RUN_NOT_FOUND: no such run on this Application.',
            409: 'IMPORT_RUN_NOT_READY: the run was already applied, or is being applied.',
            502: 'LEMON_SQUEEZY_UNAVAILABLE: Lemon Squeezy did not answer usefully. The run stays ready.',
          }),
        },
      },
    },
    async (req) => {
      const { id, runId } = RunParams.parse(req.params);
      await ensureAppAccess(req, id, 'billing-write');
      const body = ApplyBody.parse(req.body ?? {});
      const application = await prisma.application.findUniqueOrThrow({ where: { id } });
      if (body.confirm !== application.slug) {
        throw new RekeyError({
          statusCode: 400,
          code: 'IMPORT_CONFIRM_MISMATCH',
          message: "The confirmation did not match this Application's slug.",
          fix: `Type "${application.slug}" to confirm. This writes licences for real customers.`,
        });
      }
      const result = await lemonSqueezyImportService.apply({
        application,
        runId,
        apiKey: body.apiKey,
        actorId: req.tenantUser!.id,
      });
      return { success: true, data: result };
    },
  );
}
