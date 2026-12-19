import { Prisma, type AppDataCollection } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { parseTenantLimits } from '../../lib/tenant-limits.js';
import { compileCollectionSchema } from './json-schema.js';
import {
  collectionKeyTaken,
  collectionNotEmpty,
  collectionNotFound,
  collectionQuotaExceeded,
  indexedFieldUnknown,
  presetScopeMismatch,
} from './errors.js';

export const OWNER_SCOPES = ['user', 'organization', 'application'] as const;
export const ACCESS_PRESETS = ['private', 'organization', 'public_read', 'server_only'] as const;
export type OwnerScope = (typeof OWNER_SCOPES)[number];
export type AccessPreset = (typeof ACCESS_PRESETS)[number];

export const COLLECTION_KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;
export const MAX_INDEXED_FIELDS = 8;

const settingsShape = {
  description: z.string().trim().max(500).nullable(),
  jsonSchema: z.record(z.unknown()),
  accessPreset: z.enum(ACCESS_PRESETS),
  indexedFields: z.array(z.string().min(1).max(64)).max(MAX_INDEXED_FIELDS),
};

export const CreateCollectionBody = z
  .object({ key: z.string().regex(COLLECTION_KEY_RE), ownerScope: z.enum(OWNER_SCOPES), ...settingsShape })
  .partial({ description: true, indexedFields: true })
  .strict();

export const UpdateCollectionBody = z.object(settingsShape).partial().strict();

export interface CollectionDto {
  id: string;
  key: string;
  description: string | null;
  jsonSchema: Prisma.JsonValue;
  ownerScope: OwnerScope;
  accessPreset: AccessPreset;
  indexedFields: string[];
  createdAt: string;
  updatedAt: string;
}

export function toCollectionDto(c: AppDataCollection): CollectionDto {
  return {
    id: c.id,
    key: c.key,
    description: c.description,
    jsonSchema: c.jsonSchema,
    ownerScope: c.ownerScope as OwnerScope,
    accessPreset: c.accessPreset as AccessPreset,
    indexedFields: c.indexedFields,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

function assertPresetFitsScope(preset: AccessPreset, scope: OwnerScope): void {
  if (preset === 'private' && scope !== 'user') throw presetScopeMismatch(preset, scope);
  if (preset === 'organization' && scope !== 'organization') throw presetScopeMismatch(preset, scope);
}

function assertSchemaAndIndexes(jsonSchema: Record<string, unknown>, indexedFields: readonly string[]): void {
  compileCollectionSchema(jsonSchema);
  const properties = jsonSchema.properties;
  const names = properties !== null && typeof properties === 'object' ? Object.keys(properties) : [];
  for (const field of indexedFields) if (!names.includes(field)) throw indexedFieldUnknown(field);
}

/** True when a write broke the link from a document to its collection: one side was gone or still referenced. */
export function brokeDocumentCollectionLink(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === 'P2003' &&
    err.meta?.constraint === 'app_data_documents_collection_id_fkey'
  );
}

export async function findCollection(applicationId: string, key: string): Promise<AppDataCollection> {
  const collection = await prisma.appDataCollection.findUnique({ where: { applicationId_key: { applicationId, key } } });
  if (!collection) throw collectionNotFound(key);
  return collection;
}

export const collectionsService = {
  async setEnabled(applicationId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    await prisma.application.update({ where: { id: applicationId }, data: { appDataEnabled: enabled } });
    return { enabled };
  },

  async settings(applicationId: string): Promise<{ enabled: boolean; collections: CollectionDto[] }> {
    const app = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { appDataEnabled: true, appDataCollections: { orderBy: { key: 'asc' } } },
    });
    return { enabled: app.appDataEnabled, collections: app.appDataCollections.map(toCollectionDto) };
  },

  async create(
    tenantId: string,
    applicationId: string,
    body: z.infer<typeof CreateCollectionBody>,
  ): Promise<CollectionDto> {
    assertPresetFitsScope(body.accessPreset, body.ownerScope);
    const indexedFields = [...new Set(body.indexedFields ?? [])];
    assertSchemaAndIndexes(body.jsonSchema, indexedFields);
    try {
      const created = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`app_data_collections:${applicationId}`}))`;
        const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { limits: true } });
        const max = parseTenantLimits(tenant?.limits).maxAppDataCollections;
        if (max !== null && max !== undefined) {
          const current = await tx.appDataCollection.count({ where: { applicationId } });
          if (current >= max) throw collectionQuotaExceeded(max);
        }
        return tx.appDataCollection.create({
          data: {
            applicationId,
            key: body.key,
            description: body.description ?? null,
            jsonSchema: body.jsonSchema as Prisma.InputJsonObject,
            ownerScope: body.ownerScope,
            accessPreset: body.accessPreset,
            indexedFields,
          },
        });
      });
      return toCollectionDto(created);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw collectionKeyTaken(body.key);
      throw err;
    }
  },

  async get(applicationId: string, key: string): Promise<CollectionDto> {
    return toCollectionDto(await findCollection(applicationId, key));
  },

  /** Existing documents are not re-checked against a new schema; each is checked on its next write. */
  async update(applicationId: string, key: string, patch: z.infer<typeof UpdateCollectionBody>): Promise<CollectionDto> {
    const current = await findCollection(applicationId, key);
    const preset = patch.accessPreset ?? (current.accessPreset as AccessPreset);
    assertPresetFitsScope(preset, current.ownerScope as OwnerScope);
    const jsonSchema = patch.jsonSchema ?? (current.jsonSchema as Record<string, unknown>);
    const indexedFields = patch.indexedFields ? [...new Set(patch.indexedFields)] : current.indexedFields;
    assertSchemaAndIndexes(jsonSchema, indexedFields);
    const updated = await prisma.appDataCollection.update({
      where: { id: current.id },
      data: {
        ...(patch.description !== undefined && { description: patch.description }),
        ...(patch.jsonSchema && { jsonSchema: patch.jsonSchema as Prisma.InputJsonObject }),
        accessPreset: preset,
        indexedFields,
      },
    });
    return toCollectionDto(updated);
  },

  async remove(applicationId: string, key: string): Promise<void> {
    const current = await findCollection(applicationId, key);
    try {
      await prisma.appDataCollection.delete({ where: { id: current.id } });
    } catch (err) {
      if (!brokeDocumentCollectionLink(err)) throw err;
      throw collectionNotEmpty(await prisma.appDataDocument.count({ where: { collectionId: current.id } }));
    }
  },
};
