/**
 * The copy of each signed manifest and changelog in the public manifest
 * bucket, when the deployment has one. The bytes are the ones the manifest
 * route would serve at that moment. A document carries its signing time, so
 * the copies are signed again on a schedule as well as on every change.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { managedReleaseStorage, type ManagedReleaseStorage } from './managed-release-storage.js';
import { forgetReleaseDocuments, publicReleases, servesReleases, signedReleaseDocuments } from './release-documents.js';
import type { ManifestTarget } from './release-manifest.js';
import { deleteObject, ObjectStoreRefusal, ObjectStoreUnreachable, putObject } from './release-object-store.js';

/**
 * A mirrored document older than this is signed again by the next sweep pass.
 * Passes are a minute apart and bounded, so a healthy copy can be a few
 * minutes older than this; a verifier's `maxAgeSeconds` should be at least
 * twice it.
 */
export const MANIFEST_MIRROR_REFRESH_MINUTES = 15;

const HEADERS = { 'content-type': 'text/yaml; charset=utf-8', 'cache-control': 'public, max-age=300' };

type Mirror = ManagedReleaseStorage & { manifests: NonNullable<ManagedReleaseStorage['manifests']> };

function mirror(): Mirror | null {
  const managed = managedReleaseStorage();
  return managed?.manifests ? (managed as Mirror) : null;
}

function path(target: ManifestTarget, file: string): string {
  return `${target.applicationId}/${target.channel}/${target.platform}/${file}`;
}

/** The public addresses of a target's mirrored documents, or null when nothing is mirrored. */
export function mirroredAddresses(target: ManifestTarget): { manifestUrl: string; changelogUrl: string } | null {
  const to = mirror();
  if (!to) return null;
  return {
    manifestUrl: `${to.manifests.publicUrl}/${path(target, 'latest.yml')}`,
    changelogUrl: `${to.manifests.publicUrl}/${path(target, 'changelog.yml')}`,
  };
}

async function writeTarget(to: Mirror, target: ManifestTarget): Promise<void> {
  const object = (file: string) => `${to.endpoint}/${to.manifests.bucket}/${path(target, file)}`;
  const where = { applicationId_channel_platform: target };
  const remove = async () => {
    await deleteObject(object('latest.yml'), to);
    await deleteObject(object('changelog.yml'), to);
    await prisma.releaseManifestMirror.deleteMany({ where: target });
  };
  try {
    // Null for a disabled Application, one with billing off, and a target with nothing public left.
    const documents = await signedReleaseDocuments(target);
    if (!documents) {
      // With no row there is no copy to remove, so an Application that serves nothing costs no bucket call.
      if (await prisma.releaseManifestMirror.findUnique({ where, select: { channel: true } })) await remove();
      return;
    }
    // The row comes first: a copy in the bucket always has a row, which is what gets it removed later.
    await prisma.releaseManifestMirror.upsert({ where, create: { ...target, outOfDate: true }, update: {} });
    await putObject(object('latest.yml'), documents.manifest, HEADERS, to);
    // Asked again around each write: another replica may have disabled the Application and removed the copy meanwhile.
    if (await servesReleases(target.applicationId)) await putObject(object('changelog.yml'), documents.changelog, HEADERS, to);
    if (!(await servesReleases(target.applicationId))) return await remove();
    await prisma.releaseManifestMirror.update({ where, data: { writtenAt: new Date(), outOfDate: false, error: null } });
  } catch (err) {
    const known = err instanceof ObjectStoreRefusal || err instanceof ObjectStoreUnreachable;
    const failed = { outOfDate: true, error: known ? err.message : 'Rekey could not write the copy.' };
    await prisma.releaseManifestMirror.upsert({ where, create: { ...target, ...failed }, update: failed }).catch(() => undefined);
  }
}

// shortcut: ordered within one process only. A replica that stalls between its last look at the Application and its
// write can leave a copy the Application no longer serves, or an older document, until the next sweep pass removes
// or rewrites it (a minute or two). Serialise on a per-Application lease if that window ever matters.
const running = new Map<string, Promise<void>>();

/**
 * Bring every mirrored document of an Application in line with its releases:
 * written where there is something public, removed where there is not. Never
 * throws for a bucket failure: the target is marked out of date and the sweep
 * tries again. Runs for one Application are queued, so a later change is
 * never overwritten by an earlier one in this process.
 *
 * @example
 * await mirrorReleaseManifests(app.id);
 */
export function mirrorReleaseManifests(applicationId: string): Promise<void> {
  const to = mirror();
  if (!to) return Promise.resolve();
  const next = (running.get(applicationId) ?? Promise.resolve()).then(async () => {
    const [live, mirrored] = await Promise.all([
      prisma.release.findMany({
        where: publicReleases(applicationId),
        distinct: ['channel', 'platform'],
        select: { channel: true, platform: true },
      }),
      prisma.releaseManifestMirror.findMany({ where: { applicationId }, select: { channel: true, platform: true } }),
    ]);
    const targets = new Map([...live, ...mirrored].map((t) => [`${t.channel}/${t.platform}`, t]));
    for (const { channel, platform } of targets.values()) await writeTarget(to, { applicationId, channel, platform });
  });
  const settled = next.catch(() => undefined).finally(() => {
    if (running.get(applicationId) === settled) running.delete(applicationId);
  });
  running.set(applicationId, settled);
  return next;
}

/** Resolves when no write is queued for the Application in this process. Tests wait on it. */
export function manifestMirrorIdle(applicationId: string): Promise<void> {
  return running.get(applicationId) ?? Promise.resolve();
}

/**
 * Call after anything that changes what an Application's public documents
 * say, or whether it serves them. The mirror is brought up to date in the
 * background, so its failure never fails the caller.
 */
export function releasesChanged(applicationId: string): void {
  forgetReleaseDocuments(applicationId);
  void mirrorReleaseManifests(applicationId).catch(() => undefined);
}

export const MIRROR_SWEEP_BUDGET_MS = 4 * 60_000;
const APPLICATIONS_PER_PASS = 50;

/**
 * One bounded pass over the mirror: remove the copies of Applications that no
 * longer serve releases, sign again copies that are out of date or older than
 * the refresh interval (longest untouched first), and write copies that are
 * missing. An Application that serves nothing and has no copy is never
 * loaded. Stops starting work at `deadline`.
 */
export async function refreshReleaseManifestMirrors(now = new Date(), deadline = Date.now() + MIRROR_SWEEP_BUDGET_MS): Promise<number> {
  if (!mirror()) return 0;
  const staleBefore = new Date(now.getTime() - MANIFEST_MIRROR_REFRESH_MINUTES * 60_000);
  const serving = Prisma.sql`a.disabled_at IS NULL AND a.billing_config->>'enabled' = 'true'`;
  const [unserved, due, missing] = await Promise.all([
    prisma.$queryRaw<{ application_id: string }[]>(Prisma.sql`
      SELECT DISTINCT m.application_id FROM release_manifest_mirrors m
      LEFT JOIN applications a ON a.id = m.application_id AND ${serving}
      WHERE a.id IS NULL LIMIT ${APPLICATIONS_PER_PASS}`),
    prisma.releaseManifestMirror.findMany({
      where: { OR: [{ outOfDate: true }, { writtenAt: null }, { writtenAt: { lt: staleBefore } }] },
      orderBy: { updatedAt: 'asc' },
      take: APPLICATIONS_PER_PASS,
      select: { applicationId: true },
    }),
    prisma.$queryRaw<{ application_id: string }[]>(Prisma.sql`
      SELECT DISTINCT r.application_id FROM releases r
      JOIN applications a ON a.id = r.application_id AND ${serving}
      LEFT JOIN release_manifest_mirrors m
        ON m.application_id = r.application_id AND m.channel = r.channel AND m.platform = r.platform
      WHERE r.status = 'PUBLISHED' AND r.entitlement_key IS NULL AND m.application_id IS NULL
      LIMIT ${APPLICATIONS_PER_PASS}`),
  ]);
  const applications = new Set([
    ...unserved.map((row) => row.application_id),
    ...due.map((row) => row.applicationId),
    ...missing.map((row) => row.application_id),
  ]);
  let refreshed = 0;
  for (const applicationId of applications) {
    if (Date.now() >= deadline) break;
    await mirrorReleaseManifests(applicationId);
    refreshed += 1;
  }
  return refreshed;
}
