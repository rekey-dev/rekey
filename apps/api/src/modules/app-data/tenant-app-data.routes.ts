/**
 * Operator routes for app data, under /api/v1/tenant/applications/:id/app-data.
 * Operator session or personal access token plus `ensureAppAccess`; reads need
 * `developer:read`, changes `developer:write`. Operators define collections
 * here; documents are read and written through /api/v1/data with an
 * Application key.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { SecurityEventType } from '@rekey.dev/shared-types';
import { requireOperatorAuth } from '../../middleware/operator-auth.js';
import { ensureAppAccess } from '../../lib/app-access.js';
import { errs, ok } from '../../lib/openapi.js';
import { recordSecurityEvent, requestContext } from '../../lib/security-events.js';
import {
  ACCESS_PRESETS,
  COLLECTION_KEY_RE,
  CreateCollectionBody,
  MAX_INDEXED_FIELDS,
  OWNER_SCOPES,
  UpdateCollectionBody,
  collectionsService,
} from './collections.service.js';
import { SCHEMA_MAX_BYTES, SCHEMA_MAX_DEPTH } from './json-schema.js';

const AppParam = z.object({ id: z.string().min(1) });
const CollectionParam = z.object({ id: z.string().min(1), key: z.string().regex(COLLECTION_KEY_RE) });
const EnabledBody = z.object({ enabled: z.boolean() }).strict();

const TAGS = ['Tenant · App data'];
const SECURITY = [{ tenantSession: [] }, { operatorPat: [] }];

const SESSION_ERRORS = {
  401: 'TENANT_SESSION_MISSING / TENANT_SESSION_INVALID / OPERATOR_TOKEN_INVALID: no valid operator session or personal access token.',
  429: 'RATE_LIMITED: too many requests. Honour the Retry-After header.',
} as const;
const READ_ERRORS = {
  ...SESSION_ERRORS,
  403: 'TENANT_MEMBERSHIP_REVOKED, or SCOPE_INSUFFICIENT: needs developer:read.',
  404: 'APPLICATION_NOT_FOUND: no Application with that id in this workspace (also for a MEMBER without a grant on it).',
};
const WRITE_ERRORS = {
  ...SESSION_ERRORS,
  403: 'TENANT_MEMBERSHIP_REVOKED, APP_ACCESS_DENIED (requires APP_ADMIN) or SCOPE_INSUFFICIENT (requires developer:write).',
  404: READ_ERRORS[404],
};
const COLLECTION_404 = `${READ_ERRORS[404]}; or APP_DATA_COLLECTION_NOT_FOUND.`;
const SCHEMA_400 =
  'APP_DATA_SCHEMA_INVALID: the JSON Schema does not compile, is too large or deep, points outside itself, or ' +
  'an indexed field is not a root property. APP_DATA_PRESET_SCOPE_MISMATCH. VALIDATION_ERROR: a field does ' +
  'not match its rule.';

const JSON_SCHEMA_FIELD = {
  type: 'object',
  additionalProperties: true,
  description:
    `A draft 2020-12 JSON Schema for each document's \`data\`. The root must be \`{ "type": "object" }\`. At most ` +
    `${SCHEMA_MAX_BYTES} bytes and ${SCHEMA_MAX_DEPTH} levels deep. \`$ref\` may only point inside the schema ` +
    '(`#/$defs/...`). `$id`, `pattern` and `patternProperties` are refused: a regular expression would run on ' +
    'every write. Formats such as `date-time`, `email` and `uuid` are checked. Unknown keywords are refused.',
} as const;

const ACCESS_PRESET_FIELD = {
  type: 'string',
  enum: [...ACCESS_PRESETS],
  description:
    'What an end-user token reaches. `private`: only documents it owns (needs owner scope `user`). ' +
    '`organization`: documents its active organization owns (needs owner scope `organization`). ' +
    '`public_read`: reads every document, writes only its own. `server_only`: nothing; secret key only. ' +
    'A secret key without a user token reaches everything in any preset.',
} as const;

const INDEXED_FIELDS_FIELD = {
  type: 'array',
  maxItems: MAX_INDEXED_FIELDS,
  items: { type: 'string' },
  description: "Root properties of the schema that a list may filter on by equality (the list's `filter`).",
} as const;

const COLLECTION = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    key: { type: 'string', description: 'Permanent. Document routes name the collection by it: /api/v1/data/{key}/documents.' },
    description: { type: 'string', nullable: true },
    jsonSchema: JSON_SCHEMA_FIELD,
    ownerScope: {
      type: 'string',
      enum: [...OWNER_SCOPES],
      description:
        'Permanent. Who owns a document: `user` (an end-user), `organization`, or `application` (no owner).',
    },
    accessPreset: ACCESS_PRESET_FIELD,
    indexedFields: INDEXED_FIELDS_FIELD,
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'key', 'description', 'jsonSchema', 'ownerScope', 'accessPreset', 'indexedFields', 'createdAt', 'updatedAt'],
} as const;

const SETTINGS = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean', description: 'Off until turned on. While off, every /api/v1/data route answers APP_DATA_DISABLED.' },
    collections: { type: 'array', items: COLLECTION, description: 'Every collection, by key.' },
  },
  required: ['enabled', 'collections'],
} as const;

export async function tenantAppDataRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requireOperatorAuth);

  function audit(req: FastifyRequest, type: SecurityEventType, applicationId: string, metadata: Record<string, unknown>) {
    void recordSecurityEvent({
      type,
      actorType: 'operator',
      actorId: req.tenantUser!.id,
      tenantId: req.tenantId!,
      applicationId,
      ...requestContext(req),
      metadata,
    });
  }

  app.get(
    '/:id/app-data',
    {
      config: { access: { scope: 'developer:read' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'App data settings and collections',
        description: 'Whether app data is on for this Application, and every collection it defines.',
        response: { 200: ok(SETTINGS, 'The settings.'), ...errs(READ_ERRORS) },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await collectionsService.settings(id) };
    },
  );

  app.put(
    '/:id/app-data',
    {
      config: { access: { scope: 'developer:write' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Turn app data on or off',
        description:
          'Off by default. Turning it off keeps every collection and document and refuses every document ' +
          'route with APP_DATA_DISABLED until it is turned on again.',
        body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } },
        response: {
          200: ok({ type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'] }, 'The new state.'),
          ...errs({ 400: 'VALIDATION_ERROR: `enabled` is not a boolean.', ...WRITE_ERRORS }),
        },
      },
    },
    async (req) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const { enabled } = EnabledBody.parse(req.body);
      const result = await collectionsService.setEnabled(id, enabled);
      audit(req, 'app.app_data.toggled', id, { enabled });
      return { success: true, data: result };
    },
  );

  app.post(
    '/:id/app-data/collections',
    {
      config: { access: { scope: 'developer:write' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a collection',
        description:
          '`key` and `ownerScope` are permanent. Combinations: `private` needs owner scope `user`, ' +
          '`organization` needs owner scope `organization`; `public_read` and `server_only` take any.',
        body: {
          type: 'object',
          required: ['key', 'jsonSchema', 'ownerScope', 'accessPreset'],
          properties: {
            key: { type: 'string', pattern: COLLECTION_KEY_RE.source },
            description: { type: 'string', nullable: true, maxLength: 500 },
            jsonSchema: JSON_SCHEMA_FIELD,
            ownerScope: COLLECTION.properties.ownerScope,
            accessPreset: ACCESS_PRESET_FIELD,
            indexedFields: INDEXED_FIELDS_FIELD,
          },
        },
        response: {
          201: ok(COLLECTION, 'The new collection.'),
          ...errs({
            400: SCHEMA_400,
            ...WRITE_ERRORS,
            403: `${WRITE_ERRORS[403]}; or APP_DATA_COLLECTION_QUOTA_EXCEEDED: the Application is at maxAppDataCollections.`,
            409: 'APP_DATA_COLLECTION_KEY_TAKEN: the Application already has a collection with this key.',
          }),
        },
      },
    },
    async (req, reply) => {
      const { id } = AppParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const body = CreateCollectionBody.parse(req.body);
      const collection = await collectionsService.create(req.tenantId!, id, body);
      audit(req, 'app.app_data_collection.created', id, { collection: collection.key });
      return reply.status(201).send({ success: true, data: collection });
    },
  );

  app.get(
    '/:id/app-data/collections/:key',
    {
      config: { access: { scope: 'developer:read' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one collection',
        response: { 200: ok(COLLECTION, 'The collection.'), ...errs({ ...READ_ERRORS, 404: COLLECTION_404 }) },
      },
    },
    async (req) => {
      const { id, key } = CollectionParam.parse(req.params);
      await ensureAppAccess(req, id, 'read');
      return { success: true, data: await collectionsService.get(id, key) };
    },
  );

  app.patch(
    '/:id/app-data/collections/:key',
    {
      config: { access: { scope: 'developer:write' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: "Change a collection's schema, preset, indexes or description",
        description:
          'Only the fields sent change. Documents already stored are not re-checked against a new schema; ' +
          'each is checked on its next write. A preset change applies to the next request.',
        body: {
          type: 'object',
          properties: {
            description: { type: 'string', nullable: true, maxLength: 500 },
            jsonSchema: JSON_SCHEMA_FIELD,
            accessPreset: ACCESS_PRESET_FIELD,
            indexedFields: INDEXED_FIELDS_FIELD,
          },
        },
        response: {
          200: ok(COLLECTION, 'The collection after the change.'),
          ...errs({ 400: SCHEMA_400, ...WRITE_ERRORS, 404: COLLECTION_404 }),
        },
      },
    },
    async (req) => {
      const { id, key } = CollectionParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      const patch = UpdateCollectionBody.parse(req.body);
      const collection = await collectionsService.update(id, key, patch);
      audit(req, 'app.app_data_collection.updated', id, { collection: key, changed: Object.keys(patch) });
      return { success: true, data: collection };
    },
  );

  app.delete(
    '/:id/app-data/collections/:key',
    {
      config: { access: { scope: 'developer:write' } },
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete an empty collection',
        description: 'Refused while the collection holds documents, so no data is lost by accident.',
        response: {
          200: ok({ type: 'object', properties: { deleted: { type: 'boolean', enum: [true] } }, required: ['deleted'] }, 'Deleted.'),
          ...errs({
            ...WRITE_ERRORS,
            404: COLLECTION_404,
            409: 'APP_DATA_COLLECTION_NOT_EMPTY: delete its documents first.',
          }),
        },
      },
    },
    async (req) => {
      const { id, key } = CollectionParam.parse(req.params);
      await ensureAppAccess(req, id, 'write');
      await collectionsService.remove(id, key);
      audit(req, 'app.app_data_collection.deleted', id, { collection: key });
      return { success: true, data: { deleted: true } };
    },
  );
}
