/**
 * Document routes, under /api/v1/data/:collection/documents.
 *
 * A request carrying X-Rekey-User-Token acts as that end-user, whichever key
 * sent it, and the collection's access preset decides what it reaches. Only a
 * secret key without a user token acts as the Application's own server.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { errs, ok } from '../../lib/openapi.js';
import { requirePublishableOrSecretKey, requireScopeByMethod } from '../../middleware/api-key-auth.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { COLLECTION_KEY_RE, findCollection } from './collections.service.js';
import type { DocumentCaller } from './document-access.js';
import { DOCUMENT_MAX_BYTES, documentsService } from './documents.service.js';
import { appDataDisabled } from './errors.js';

const CollectionParam = z.object({ collection: z.string().regex(COLLECTION_KEY_RE) });
const DocumentParam = CollectionParam.extend({ documentId: z.string().min(1).max(64) });
const CreateBody = z.object({ data: z.record(z.unknown()), ownerId: z.string().min(1).max(64).optional() }).strict();
const ReplaceBody = z.object({ data: z.record(z.unknown()), version: z.number().int().min(1) }).strict();
const DeleteQuery = z.object({ version: z.coerce.number().int().min(1).optional() });
const ListQuery = z.object({
  filter: z.string().max(2000).optional(),
  updatedSince: z
    .string()
    .datetime({ offset: true })
    .transform((v) => new Date(v))
    .optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const TAGS = ['Public · App data'];
const SECURITY = [{ apiKey: [] }, { apiKey: [], userToken: [] }, { publishableKey: [], userToken: [] }];

const AUTH_ERRORS = {
  401:
    'API_KEY_MISSING / API_KEY_INVALID / PUBLISHABLE_KEY_INVALID: no usable key. USER_TOKEN_MISSING: a ' +
    'publishable key was sent without X-Rekey-User-Token. USER_TOKEN_INVALID / USER_TOKEN_WRONG_APPLICATION: ' +
    'the user token is expired, revoked or from another Application.',
  403:
    'APP_DATA_DISABLED: app data is off for this Application. API_KEY_SCOPE_INSUFFICIENT: the secret key lacks ' +
    '`data:read` (reads) or `data:write` (writes); `*` includes neither. APP_DATA_ACCESS_DENIED: the collection is `server_only`, or an ' +
    'end-user tried to write an application-owned document. APP_DATA_ORGANIZATION_REQUIRED: an organization-owned ' +
    'collection and a session with no active organization. ORIGIN_NOT_ALLOWED / IP_NOT_ALLOWED / APPLICATION_DISABLED.',
} as const;
const COLLECTION_404 = 'APP_DATA_COLLECTION_NOT_FOUND: no collection with that key.';
const DOCUMENT_404 =
  `${COLLECTION_404} APP_DATA_DOCUMENT_NOT_FOUND: no document with that id that this caller may see. ` +
  'An end-user gets this for a document another owner holds, so ids reveal nothing.';
const BODY_400 =
  'APP_DATA_DOCUMENT_INVALID: `data` does not match the collection\'s JSON Schema; `details.issues` lists each ' +
  'problem as `{ path, message }`. VALIDATION_ERROR: the body is not the documented shape.';

const VALIDATION_TIMEOUT_422 =
  "APP_DATA_VALIDATION_TIMEOUT: checking `data` against the collection's JSON Schema took too long and was " +
  'stopped. Nothing was written.';

const PRESETS_TEXT =
  "**What a caller reaches** depends on the collection's `accessPreset`:\n\n" +
  '| Preset | End-user token | Secret key, no user token |\n' +
  '|---|---|---|\n' +
  '| `private` | Reads and writes only documents it owns | Everything |\n' +
  '| `organization` | Reads and writes documents owned by its active organization | Everything |\n' +
  '| `public_read` | Reads every document; writes only its own | Everything |\n' +
  '| `server_only` | Nothing | Everything |\n\n' +
  'An end-user token is sent in `X-Rekey-User-Token` beside a publishable or secret key. With it, the ' +
  'request acts as that end-user even when the key is a secret key.';

const DOCUMENT = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    collection: { type: 'string', description: 'The collection key.' },
    ownerId: {
      type: 'string',
      nullable: true,
      description:
        "The end-user id (owner scope `user`) or organization id (owner scope `organization`). Null in an " +
        'application-owned collection. In a `public_read` collection every end-user that reads a document sees it.',
    },
    data: {
      type: 'object',
      additionalProperties: true,
      description: "The document, as stored. It matches the collection's JSON Schema as of its last write.",
    },
    version: {
      type: 'integer',
      description: '1 on create, plus one on every replace. Send it back with a replace so a stale write is refused.',
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'collection', 'ownerId', 'data', 'version', 'createdAt', 'updatedAt'],
} as const;

const DATA_FIELD = {
  type: 'object',
  additionalProperties: true,
  description: `The document. It must match the collection's JSON Schema and be at most ${DOCUMENT_MAX_BYTES} bytes as JSON.`,
} as const;

const COLLECTION_PARAMS = {
  type: 'object',
  properties: { collection: { type: 'string', pattern: COLLECTION_KEY_RE.source, description: 'The collection key.' } },
  required: ['collection'],
} as const;
const DOCUMENT_PARAMS = {
  type: 'object',
  properties: { ...COLLECTION_PARAMS.properties, documentId: { type: 'string' } },
  required: ['collection', 'documentId'],
} as const;

declare module 'fastify' {
  interface FastifyRequest {
    appDataCaller?: DocumentCaller;
  }
}

async function resolveCaller(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.application!.appDataEnabled) throw appDataDisabled();
  // A publishable key never acts as the server: without a user token it is refused here.
  if (req.authKind === 'publishable' || req.headers['x-rekey-user-token'] !== undefined) {
    await requireUserSession(req, reply);
    req.appDataCaller = {
      kind: 'end_user',
      endUserId: req.endUser!.id,
      activeOrganizationId: req.activeOrganizationId ?? null,
    };
    return;
  }
  req.appDataCaller = { kind: 'server' };
}

export async function appDataDocumentRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', requirePublishableOrSecretKey);
  const requireDataScope = requireScopeByMethod({ read: 'data:read', write: 'data:write' });
  // The data scopes are elevated, which a publishable key never holds. A
  // publishable request is still allowed: resolveCaller makes it act as an
  // end-user, held to the collection's access preset, never as the server.
  app.addHook('onRequest', async (req, reply) => {
    if (req.authKind !== 'publishable') await requireDataScope(req, reply);
  });
  app.addHook('onRequest', resolveCaller);

  app.get(
    '/:collection/documents',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'List documents in a collection',
        description:
          `${PRESETS_TEXT}\n\nOldest change first, keyset-paginated: pass \`nextCursor\` back as \`cursor\`. ` +
          'To sync, store the last `updatedAt` you saw and send it as `updatedSince` next time. Deleted ' +
          'documents are not reported; keep your own tombstones if a client must learn of deletes.',
        params: COLLECTION_PARAMS,
        querystring: {
          type: 'object',
          properties: {
            filter: {
              type: 'string',
              description:
                "A JSON object of equality conditions on the collection's `indexedFields`, for example " +
                '`{"status":"open","priority":2}`. Values are strings, numbers or booleans. All must match.',
            },
            updatedSince: { type: 'string', format: 'date-time', description: 'Only documents changed after this.' },
            cursor: { type: 'string', description: '`nextCursor` from the previous page.' },
            limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          },
        },
        response: {
          200: ok(
            {
              type: 'object',
              properties: {
                items: { type: 'array', items: DOCUMENT },
                nextCursor: { type: 'string', nullable: true, description: 'Null on the last page.' },
              },
              required: ['items', 'nextCursor'],
            },
            'A page of documents this caller may read.',
          ),
          ...errs({
            400:
              'APP_DATA_FILTER_INVALID: `filter` is not a JSON object of scalar values on indexed fields. ' +
              'APP_DATA_CURSOR_INVALID. VALIDATION_ERROR: a query parameter does not match.',
            ...AUTH_ERRORS,
            404: COLLECTION_404,
          }),
        },
      },
    },
    async (req) => {
      const { collection } = CollectionParam.parse(req.params);
      const query = ListQuery.parse(req.query);
      const found = await findCollection(req.application!.id, collection);
      return { success: true, data: await documentsService.list(found, req.appDataCaller!, query) };
    },
  );

  app.post(
    '/:collection/documents',
    {
      bodyLimit: 2 * DOCUMENT_MAX_BYTES,
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Create a document',
        description:
          `${PRESETS_TEXT}\n\nAn end-user owns what it creates: the owner comes from its token (its own id, or ` +
          'its active organization), never from the body. A secret key without a user token names the owner in ' +
          '`ownerId` when the collection is owned by users or organizations, and sends no `ownerId` when it is ' +
          'owned by the Application.',
        params: COLLECTION_PARAMS,
        body: {
          type: 'object',
          required: ['data'],
          properties: {
            data: DATA_FIELD,
            ownerId: {
              type: 'string',
              description:
                'Secret key without a user token only: the end-user or organization that owns the document. ' +
                'Refused from an end-user.',
            },
          },
        },
        response: {
          201: ok(DOCUMENT, 'The new document, at version 1.'),
          ...errs({
            400:
              `${BODY_400} APP_DATA_OWNER_REQUIRED / APP_DATA_OWNER_NOT_ALLOWED: \`ownerId\` missing where the ` +
              'server must name one, or sent where it may not be.',
            ...AUTH_ERRORS,
            403: `${AUTH_ERRORS[403]} APP_DATA_DOCUMENT_QUOTA_EXCEEDED: the Application is at maxAppDataDocuments.`,
            404: `${COLLECTION_404} APP_DATA_OWNER_NOT_FOUND: \`ownerId\` is not an end-user or organization of this Application.`,
            413: `APP_DATA_DOCUMENT_TOO_LARGE: \`data\` is over ${DOCUMENT_MAX_BYTES} bytes as JSON. PAYLOAD_TOO_LARGE: the body is far over it.`,

            422: VALIDATION_TIMEOUT_422,
          }),
        },
      },
    },
    async (req, reply) => {
      const { collection } = CollectionParam.parse(req.params);
      const body = CreateBody.parse(req.body);
      const found = await findCollection(req.application!.id, collection);
      const doc = await documentsService.create(found, req.application!.tenantId, req.appDataCaller!, body);
      return reply.status(201).send({ success: true, data: doc });
    },
  );

  app.get(
    '/:collection/documents/:documentId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Get one document',
        description: PRESETS_TEXT,
        params: DOCUMENT_PARAMS,
        response: { 200: ok(DOCUMENT, 'The document.'), ...errs({ ...AUTH_ERRORS, 404: DOCUMENT_404 }) },
      },
    },
    async (req) => {
      const { collection, documentId } = DocumentParam.parse(req.params);
      const found = await findCollection(req.application!.id, collection);
      return { success: true, data: await documentsService.get(found, req.appDataCaller!, documentId) };
    },
  );

  app.put(
    '/:collection/documents/:documentId',
    {
      bodyLimit: 2 * DOCUMENT_MAX_BYTES,
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: "Replace a document's data",
        description:
          `${PRESETS_TEXT}\n\nReplaces \`data\` whole. Send the \`version\` you read: if the document has ` +
          'changed since, the write is refused with `APP_DATA_VERSION_CONFLICT` and nothing changes, so two ' +
          'devices cannot silently overwrite each other. The owner never changes.',
        params: DOCUMENT_PARAMS,
        body: {
          type: 'object',
          required: ['data', 'version'],
          properties: {
            data: DATA_FIELD,
            version: { type: 'integer', minimum: 1, description: 'The version this change was made against.' },
          },
        },
        response: {
          200: ok(DOCUMENT, 'The document after the change, at the next version.'),
          ...errs({
            400: BODY_400,
            ...AUTH_ERRORS,
            404: DOCUMENT_404,
            409:
              'APP_DATA_VERSION_CONFLICT: the document is no longer at `version`. `details.currentVersion` is ' +
              'where it is now. Read it again and reapply the change.',
            413: `APP_DATA_DOCUMENT_TOO_LARGE: \`data\` is over ${DOCUMENT_MAX_BYTES} bytes as JSON.`,

            422: VALIDATION_TIMEOUT_422,
          }),
        },
      },
    },
    async (req) => {
      const { collection, documentId } = DocumentParam.parse(req.params);
      const body = ReplaceBody.parse(req.body);
      const found = await findCollection(req.application!.id, collection);
      return { success: true, data: await documentsService.replace(found, req.appDataCaller!, documentId, body) };
    },
  );

  app.delete(
    '/:collection/documents/:documentId',
    {
      schema: {
        tags: TAGS,
        security: SECURITY,
        summary: 'Delete a document',
        description:
          `${PRESETS_TEXT}\n\nWith \`version\`, the delete is refused with \`APP_DATA_VERSION_CONFLICT\` if the ` +
          'document changed since that version.',
        params: DOCUMENT_PARAMS,
        querystring: {
          type: 'object',
          properties: { version: { type: 'integer', minimum: 1, description: 'Delete only if still at this version.' } },
        },
        response: {
          200: ok(
            { type: 'object', properties: { deleted: { type: 'boolean', enum: [true] } }, required: ['deleted'] },
            'Deleted.',
          ),
          ...errs({
            ...AUTH_ERRORS,
            404: DOCUMENT_404,
            409: 'APP_DATA_VERSION_CONFLICT: the document is no longer at `version`; `details.currentVersion`.',
          }),
        },
      },
    },
    async (req) => {
      const { collection, documentId } = DocumentParam.parse(req.params);
      const { version } = DeleteQuery.parse(req.query);
      const found = await findCollection(req.application!.id, collection);
      await documentsService.remove(found, req.appDataCaller!, documentId, version);
      return { success: true, data: { deleted: true } };
    },
  );
}
