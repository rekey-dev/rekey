/**
 * How much of the managed bucket an Application and its workspace may hold.
 * An upload has to fit three limits: the largest file, the Application's
 * limit and what the workspace has left. The workspace limit is
 * `Tenant.limits.maxReleaseStorageBytes` (lib/tenant-limits.ts); the
 * deployment's `RELEASE_STORAGE_MAX_*` values stay above everything as
 * ceilings, and are the only limits when a workspace has none of its own.
 */

import type { Prisma } from '@prisma/client';
import { RekeyError } from '../../lib/error.js';
import { prisma } from '../../lib/prisma.js';
import { parseTenantLimits } from '../../lib/tenant-limits.js';
import { managedReleaseStorage } from './managed-release-storage.js';

type Db = Pick<Prisma.TransactionClient, 'application' | 'releaseStorageLimit' | '$queryRaw'>;

export interface ReleaseStorageRoom {
  application: {
    usedBytes: number;
    /** The limit in force: the lower of the deployment's ceiling and the Application's own limit. */
    limitBytes: number;
    /** What a workspace owner set for this Application, or null. */
    ownLimitBytes: number | null;
    limitSource: 'DEPLOYMENT' | 'APPLICATION';
  };
  /** `limitBytes` null: the workspace has no limit of its own. */
  workspace: { tenantId: string; usedBytes: number; limitBytes: number | null };
  /** Bytes one more upload may add. Never below zero. */
  remainingBytes: number;
  /** The limit that runs out first. */
  binding: 'APPLICATION' | 'WORKSPACE';
}

/**
 * Bytes each Application of a workspace holds in the managed bucket, in one
 * grouped query. Every upload counts until its row is gone, which is when its
 * objects are: a file being checked, an upload nobody sent, one past its day
 * and one whose delete keeps failing all still hold their bytes.
 *
 * @example
 * const used = await managedBytesByApplication(tenantId);
 * used.get(applicationId); // 81234567, or undefined when it holds nothing
 */
export async function managedBytesByApplication(tenantId: string, db: Db = prisma): Promise<Map<string, number>> {
  const sums = await db.$queryRaw<Array<{ applicationId: string; bytes: bigint }>>`
    SELECT u.application_id AS "applicationId", SUM(u.size)::bigint AS bytes
    FROM release_uploads u JOIN applications a ON a.id = u.application_id
    WHERE a.tenant_id = ${tenantId} AND u.storage = 'MANAGED'
    GROUP BY u.application_id`;
  return new Map(sums.map((row) => [row.applicationId, Number(row.bytes)]));
}

/** Bytes a workspace holds in the managed bucket, across every Application. */
export async function workspaceManagedBytes(tenantId: string, db: Db = prisma): Promise<number> {
  return sumOf(await managedBytesByApplication(tenantId, db));
}

function sumOf(used: Map<string, number>): number {
  let total = 0;
  for (const bytes of used.values()) total += bytes;
  return total;
}

/**
 * The limits and usage that decide whether an Application may upload more.
 * Null when the deployment has no managed storage: an own bucket has no limit
 * here.
 *
 * @example
 * const room = await releaseStorageRoom(applicationId);
 * if (room && room.remainingBytes < file.size) console.log(`${room.binding} limit is in the way`);
 */
export async function releaseStorageRoom(
  applicationId: string,
  db: Db = prisma,
  /** The workspace's `managedBytesByApplication`, when the caller already has it. */
  workspaceUsage?: Map<string, number>,
): Promise<ReleaseStorageRoom | null> {
  const managed = managedReleaseStorage();
  if (!managed) return null;
  const application = await db.application.findUnique({
    where: { id: applicationId },
    select: { tenantId: true, tenant: { select: { limits: true } }, releaseStorageLimit: { select: { maxBytes: true } } },
  });
  if (!application) return null;
  const used = workspaceUsage ?? (await managedBytesByApplication(application.tenantId, db));
  const workspaceUsed = sumOf(used);

  const ownLimitBytes = application.releaseStorageLimit ? Number(application.releaseStorageLimit.maxBytes) : null;
  const ownIsLower = ownLimitBytes !== null && ownLimitBytes < managed.maxApplicationBytes;
  const limitBytes = ownIsLower ? ownLimitBytes : managed.maxApplicationBytes;
  const usedBytes = used.get(applicationId) ?? 0;
  const workspaceLimit = parseTenantLimits(application.tenant.limits).maxReleaseStorageBytes ?? null;

  const applicationRoom = limitBytes - usedBytes;
  const workspaceRoom = workspaceLimit === null ? Infinity : workspaceLimit - workspaceUsed;
  return {
    application: { usedBytes, limitBytes, ownLimitBytes, limitSource: ownIsLower ? 'APPLICATION' : 'DEPLOYMENT' },
    workspace: { tenantId: application.tenantId, usedBytes: workspaceUsed, limitBytes: workspaceLimit },
    remainingBytes: Math.max(0, Math.min(applicationRoom, workspaceRoom)),
    binding: workspaceRoom < applicationRoom ? 'WORKSPACE' : 'APPLICATION',
  };
}

/**
 * The delete-to-make-room remedy, or an empty string when deleting cannot
 * help: nothing is held, or the limit is zero.
 */
function deleteRemedy(scope: string, usedBytes: number, limitBytes: number, adding: number): string {
  if (usedBytes === 0 || limitBytes === 0) return '';
  return (
    `Delete releases ${scope}, which deletes their uploaded files, then ` +
    `${adding > 0 ? 'upload again' : 'register this release again'}. An upload that no release names counts too, ` +
    'and frees itself a day after it was issued. So does a file waiting to be deleted: if usage stays up after its ' +
    'release is gone, the deployment owner checks the bucket. '
  );
}

function overApplicationLimit(room: ReleaseStorageRoom, adding: number): RekeyError | null {
  const { application } = room;
  const total = application.usedBytes + adding;
  if (total <= application.limitBytes) return null;
  const maxApplicationBytes = managedReleaseStorage()?.maxApplicationBytes ?? application.limitBytes;
  const remedy = deleteRemedy('of this Application you no longer offer', application.usedBytes, application.limitBytes, adding);
  return new RekeyError({
    statusCode: 409,
    code: 'RELEASE_STORAGE_QUOTA_EXCEEDED',
    message: `This Application ${adding > 0 ? 'would hold' : 'holds'} ${total} bytes of installers, above its limit of ${application.limitBytes}.`,
    fix: (
      remedy +
      (application.limitSource === 'APPLICATION'
        ? `${remedy ? 'Or raise' : 'Raise'} this Application's limit: a workspace owner or admin sets it with ` +
          'PUT /api/v1/tenant/applications/{id}/release-storage-limit, up to the ' +
          `deployment's RELEASE_STORAGE_MAX_APPLICATION_BYTES of ${maxApplicationBytes} bytes.`
        : "The limit is the deployment's RELEASE_STORAGE_MAX_APPLICATION_BYTES, which only the deployment owner can raise.")
    ).trim(),
    details: { binding: 'APPLICATION', limitSource: application.limitSource, usedBytes: total, limitBytes: application.limitBytes },
  });
}

function overWorkspaceLimit(room: ReleaseStorageRoom, adding: number): RekeyError | null {
  const { workspace } = room;
  const total = workspace.usedBytes + adding;
  if (workspace.limitBytes === null || total <= workspace.limitBytes) return null;
  const remedy = deleteRemedy('you no longer offer, in any Application of this workspace', workspace.usedBytes, workspace.limitBytes, adding);
  return new RekeyError({
    statusCode: 409,
    code: 'RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED',
    message:
      `This workspace ${adding > 0 ? 'would hold' : 'holds'} ${total} bytes of installers across its Applications, above its ` +
      `limit of ${workspace.limitBytes}.`,
    fix:
      `${remedy}${remedy ? 'To hold more, raise' : 'Raise'} the workspace limit: on a self-hosted deployment a super-admin ` +
      'sets maxReleaseStorageBytes with PUT /api/v1/admin/tenants/:id/limits, which replaces all of the ' +
      "workspace's limits, so send its other limits with it. On Rekey Cloud it comes from the workspace's plan, and " +
      'https://rekey.dev/contact is where to buy more storage.',
    details: { binding: 'WORKSPACE', usedBytes: total, limitBytes: workspace.limitBytes },
  });
}

/**
 * Throw when the Application or its workspace would hold more than its limit
 * with `adding` more bytes. Zero asks about what is already held, which is
 * the question when a release is registered: its upload already counts. The
 * limit with less room is checked first, so the refusal names the same limit
 * the overview's `binding` does.
 *
 * @example
 * refuseOverStorageLimits(room, file.size);
 */
export function refuseOverStorageLimits(room: ReleaseStorageRoom, adding: number): void {
  const checks = room.binding === 'WORKSPACE' ? [overWorkspaceLimit, overApplicationLimit] : [overApplicationLimit, overWorkspaceLimit];
  for (const check of checks) {
    const refusal = check(room, adding);
    if (refusal) throw refusal;
  }
}

/**
 * Inside the transaction that records a new managed upload: wait for every
 * other issue in the workspace, then refuse if `size` more bytes do not fit.
 * Parallel requests, in one Application or several, cannot each see room for
 * themselves.
 */
export async function reserveManagedBytes(
  tx: Db & Pick<Prisma.TransactionClient, '$executeRaw'>,
  applicationId: string,
  size: number,
): Promise<void> {
  const application = await tx.application.findUnique({ where: { id: applicationId }, select: { tenantId: true } });
  if (!application) return;
  // One lock per workspace serialises every issue in it; an Application never moves workspace.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`release_storage:${application.tenantId}`}))`;
  const room = await releaseStorageRoom(applicationId, tx);
  if (room) refuseOverStorageLimits(room, size);
}

/**
 * Set or clear the most one Application may hold. Nothing is deleted when
 * the new limit is below what it holds: uploads are refused until it is not.
 *
 * @example
 * await setApplicationStorageLimit(applicationId, 5 * 1024 ** 3);
 * await setApplicationStorageLimit(applicationId, null); // back to the deployment's ceiling
 */
export async function setApplicationStorageLimit(applicationId: string, maxBytes: number | null): Promise<number | null> {
  const before = await prisma.releaseStorageLimit.findUnique({ where: { applicationId }, select: { maxBytes: true } });
  if (maxBytes === null) await prisma.releaseStorageLimit.deleteMany({ where: { applicationId } });
  else await prisma.releaseStorageLimit.upsert({ where: { applicationId }, create: { applicationId, maxBytes }, update: { maxBytes } });
  return before ? Number(before.maxBytes) : null;
}
