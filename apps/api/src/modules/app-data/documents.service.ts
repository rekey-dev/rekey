import type { AppDataCollection, AppDataDocument, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { parseTenantLimits } from '../../lib/tenant-limits.js';
import { brokeDocumentCollectionLink, type OwnerScope } from './collections.service.js';
import { endUserOwner, readScope, writeScope, type DocumentCaller, type DocumentOwner } from './document-access.js';
import { assertDocumentMatches } from './json-schema.js';
import {
  collectionNotFound,
  cursorInvalid,
  documentNotFound,
  documentQuotaExceeded,
  documentTooLarge,
  filterInvalid,
  ownerNotAllowed,
  ownerNotFound,
  ownerRequired,
  versionConflict,
} from './errors.js';

export const DOCUMENT_MAX_BYTES = 64 * 1024;

export interface DocumentDto {
  id: string;
  collection: string;
  ownerId: string | null;
  data: Prisma.JsonValue;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentPage {
  items: DocumentDto[];
  nextCursor: string | null;
}

export interface ListQuery {
  filter?: string | undefined;
  updatedSince?: Date | undefined;
  cursor?: string | undefined;
  limit: number;
}

function toDto(doc: AppDataDocument, collection: AppDataCollection): DocumentDto {
  return {
    id: doc.id,
    collection: collection.key,
    ownerId: doc.endUserId ?? doc.organizationId ?? null,
    data: doc.data,
    version: doc.version,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function assertStorable(collection: AppDataCollection, data: Record<string, unknown>): void {
  const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
  if (bytes > DOCUMENT_MAX_BYTES) throw documentTooLarge(bytes, DOCUMENT_MAX_BYTES);
  assertDocumentMatches(collection, data);
}

async function serverOwner(collection: AppDataCollection, ownerId: string | undefined): Promise<DocumentOwner> {
  const scope = collection.ownerScope as OwnerScope;
  if (scope === 'application') {
    if (ownerId !== undefined) throw ownerNotAllowed('Documents in this collection belong to the Application and take no ownerId.');
    return { endUserId: null, organizationId: null };
  }
  if (ownerId === undefined) throw ownerRequired(scope);
  const where = { id: ownerId, applicationId: collection.applicationId };
  const found =
    scope === 'user'
      ? await prisma.endUser.findFirst({ where: { ...where, erasedAt: null }, select: { id: true } })
      : await prisma.organization.findFirst({ where, select: { id: true } });
  if (!found) throw ownerNotFound(scope);
  return scope === 'user' ? { endUserId: ownerId, organizationId: null } : { endUserId: null, organizationId: ownerId };
}

/** Why a guarded write touched no row: the document is out of reach, or its version moved on. */
async function explainMissedWrite(where: Prisma.AppDataDocumentWhereInput, sentVersion: number): Promise<never> {
  const current = await prisma.appDataDocument.findFirst({ where, select: { version: true } });
  if (!current) throw documentNotFound();
  throw versionConflict(sentVersion, current.version);
}

function encodeCursor(doc: AppDataDocument): string {
  return Buffer.from(`${doc.updatedAt.toISOString()}|${doc.id}`).toString('base64url');
}

function decodeCursor(cursor: string): { updatedAt: Date; id: string } {
  const [iso = '', id = ''] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const updatedAt = new Date(iso);
  if (!id || Number.isNaN(updatedAt.getTime())) throw cursorInvalid();
  return { updatedAt, id };
}

// shortcut: a filter is a JSONB match on every row in the collection and owner range, with no index on the
// field, so a selective filter on a public_read or server list reads the whole collection; add expression
// indexes per indexed field once one collection holds tens of thousands of documents.
function filterConditions(collection: AppDataCollection, raw: string | undefined): Prisma.AppDataDocumentWhereInput[] {
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw filterInvalid('filter is not valid JSON.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw filterInvalid('filter is not a JSON object.');
  return Object.entries(parsed).map(([field, value]) => {
    if (!collection.indexedFields.includes(field)) {
      throw filterInvalid(`"${field}" is not one of this collection's indexedFields (${collection.indexedFields.join(', ') || 'none'}).`);
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw filterInvalid(`The value for "${field}" must be a string, number or boolean.`);
    }
    return { data: { path: [field], equals: value } };
  });
}

/**
 * The quota count reads every index entry of the Application (13 to 28 ms at
 * one million documents), so an Application far below its ceiling is not
 * recounted on every create. A count is trusted for `COUNT_TRUSTED_MS` only
 * while it leaves `COUNT_SKIP_HEADROOM` documents of room, and every create
 * that skips the recount adds one to it, so one process stops skipping once
 * its own creates have used that room. Near the ceiling, and for any small
 * quota, every create still counts.
 *
 * The bound is approximate. Each process counts only its own creates, so
 * several replicas creating at once can together pass the ceiling by at most
 * one `COUNT_TRUSTED_MS` window of creates per replica before each recounts.
 */
const COUNT_TRUSTED_MS = 10_000;
const COUNT_SKIP_HEADROOM = 10_000;
const COUNTS_REMEMBERED = 10_000;
const recentCounts = new Map<string, { count: number; at: number }>();

/** True, and one more document is assumed, when a recent count leaves enough room to skip recounting. */
function skipRecount(applicationId: string, max: number): boolean {
  const seen = recentCounts.get(applicationId);
  if (seen === undefined || Date.now() - seen.at >= COUNT_TRUSTED_MS || max - seen.count < COUNT_SKIP_HEADROOM) return false;
  seen.count += 1;
  return true;
}

function rememberCount(applicationId: string, count: number): void {
  if (recentCounts.size >= COUNTS_REMEMBERED) recentCounts.clear();
  recentCounts.set(applicationId, { count, at: Date.now() });
}

export const documentsService = {
  async create(
    collection: AppDataCollection,
    tenantId: string,
    caller: DocumentCaller,
    body: { data: Record<string, unknown>; ownerId?: string | undefined },
  ): Promise<DocumentDto> {
    let owner: DocumentOwner;
    if (caller.kind === 'end_user') {
      if (body.ownerId !== undefined) throw ownerNotAllowed('An end-user token owns what it creates and cannot name an ownerId.');
      owner = endUserOwner(collection, caller);
    } else {
      owner = await serverOwner(collection, body.ownerId);
    }
    assertStorable(collection, body.data);
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { limits: true } });
    const max = parseTenantLimits(tenant?.limits).maxAppDataDocuments;
    // shortcut: the ceiling can be passed by the creates in flight, plus at most one 10 s window of creates per replica while a count is trusted (see skipRecount); count in the insert's transaction when a quota must be exact.
    if (max !== null && max !== undefined && !skipRecount(collection.applicationId, max)) {
      const current = await prisma.appDataDocument.count({ where: { applicationId: collection.applicationId } });
      if (current >= max) throw documentQuotaExceeded(max);
      rememberCount(collection.applicationId, current + 1);
    }
    const doc = await prisma.appDataDocument
      .create({
        data: {
          applicationId: collection.applicationId,
          collectionId: collection.id,
          endUserId: owner.endUserId,
          organizationId: owner.organizationId,
          data: body.data as Prisma.InputJsonObject,
        },
      })
      .catch((err: unknown) => {
        if (brokeDocumentCollectionLink(err)) throw collectionNotFound(collection.key);
        throw err;
      });
    return toDto(doc, collection);
  },

  async get(collection: AppDataCollection, caller: DocumentCaller, id: string): Promise<DocumentDto> {
    const doc = await prisma.appDataDocument.findFirst({ where: { ...readScope(collection, caller), id } });
    if (!doc) throw documentNotFound();
    return toDto(doc, collection);
  },

  async list(collection: AppDataCollection, caller: DocumentCaller, query: ListQuery): Promise<DocumentPage> {
    const after = query.cursor ? decodeCursor(query.cursor) : undefined;
    const rows = await prisma.appDataDocument.findMany({
      where: {
        AND: [
          readScope(collection, caller),
          ...filterConditions(collection, query.filter),
          ...(query.updatedSince ? [{ updatedAt: { gt: query.updatedSince } }] : []),
          ...(after
            ? [{ OR: [{ updatedAt: { gt: after.updatedAt } }, { updatedAt: after.updatedAt, id: { gt: after.id } }] }]
            : []),
        ],
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map((d) => toDto(d, collection)),
      nextCursor: rows.length > query.limit && last ? encodeCursor(last) : null,
    };
  },

  /**
   * The version check and the write are one UPDATE, so of any number of
   * writers sending the same version exactly one matches the row.
   */
  async replace(
    collection: AppDataCollection,
    caller: DocumentCaller,
    id: string,
    body: { data: Record<string, unknown>; version: number },
  ): Promise<DocumentDto> {
    const where = { ...writeScope(collection, caller), id };
    assertStorable(collection, body.data);
    const updated = await prisma.$transaction(async (tx) => {
      const { count } = await tx.appDataDocument.updateMany({
        where: { ...where, version: body.version },
        data: { data: body.data as Prisma.InputJsonObject, version: { increment: 1 } },
      });
      return count === 1 ? tx.appDataDocument.findUniqueOrThrow({ where: { id } }) : null;
    });
    if (!updated) return explainMissedWrite(where, body.version);
    return toDto(updated, collection);
  },

  async remove(collection: AppDataCollection, caller: DocumentCaller, id: string, version: number | undefined): Promise<void> {
    const where = { ...writeScope(collection, caller), id };
    const { count } = await prisma.appDataDocument.deleteMany({ where: { ...where, ...(version !== undefined && { version }) } });
    if (count === 0) await explainMissedWrite(where, version ?? 0);
  },
};
