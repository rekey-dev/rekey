/**
 * Who may touch which documents. Every read, write, list and delete builds its
 * Prisma `where` from `readScope` or `writeScope`, so an end-user's owner
 * condition is part of the query itself and never a filter applied after it.
 */

import type { AppDataCollection, Prisma } from '@prisma/client';
import type { AccessPreset, OwnerScope } from './collections.service.js';
import { accessDenied, organizationRequired } from './errors.js';

export type DocumentCaller =
  | { kind: 'server' }
  /**
   * `activeOrganizationId` is the session's organization only after
   * `requireUserSession` confirmed the membership is current, so a removed
   * member reaches nothing of the organization's.
   */
  | { kind: 'end_user'; endUserId: string; activeOrganizationId: string | null };

export interface DocumentOwner {
  endUserId: string | null;
  organizationId: string | null;
}

function preset(collection: AppDataCollection): AccessPreset {
  return collection.accessPreset as AccessPreset;
}

function scope(collection: AppDataCollection): OwnerScope {
  return collection.ownerScope as OwnerScope;
}

function refuseServerOnly(collection: AppDataCollection): void {
  if (preset(collection) === 'server_only') {
    throw accessDenied(
      `The collection "${collection.key}" is server_only: an end-user token reaches none of its documents.`,
      'Read and write it from your server with a secret key and no X-Rekey-User-Token header.',
    );
  }
}

/** The owner an end-user writes as. Throws when the collection gives end-users nothing to own. */
export function endUserOwner(
  collection: AppDataCollection,
  caller: Extract<DocumentCaller, { kind: 'end_user' }>,
): DocumentOwner {
  refuseServerOnly(collection);
  switch (scope(collection)) {
    case 'user':
      return { endUserId: caller.endUserId, organizationId: null };
    case 'organization':
      if (!caller.activeOrganizationId) throw organizationRequired();
      return { endUserId: null, organizationId: caller.activeOrganizationId };
    case 'application':
      throw accessDenied(
        `Documents in "${collection.key}" belong to the Application, so an end-user token cannot write them.`,
        'Write them from your server with a secret key and no X-Rekey-User-Token header.',
      );
  }
}

function ownerCondition(owner: DocumentOwner): Prisma.AppDataDocumentWhereInput {
  return owner.organizationId !== null ? { organizationId: owner.organizationId } : { endUserId: owner.endUserId };
}

/** The `where` that bounds what this caller may read in the collection. */
export function readScope(collection: AppDataCollection, caller: DocumentCaller): Prisma.AppDataDocumentWhereInput {
  const base = { applicationId: collection.applicationId, collectionId: collection.id };
  if (caller.kind === 'server') return base;
  refuseServerOnly(collection);
  if (preset(collection) === 'public_read') return base;
  return { ...base, ...ownerCondition(endUserOwner(collection, caller)) };
}

/** The `where` that bounds what this caller may change or delete in the collection. */
export function writeScope(collection: AppDataCollection, caller: DocumentCaller): Prisma.AppDataDocumentWhereInput {
  const base = { applicationId: collection.applicationId, collectionId: collection.id };
  if (caller.kind === 'server') return base;
  return { ...base, ...ownerCondition(endUserOwner(collection, caller)) };
}
