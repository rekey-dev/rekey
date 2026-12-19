/**
 * A version as customers meet it: every file of one version on one channel,
 * read and moved together. A row of `releases` stays one file; this is the
 * view and the write that keep a version's files in step, so Windows never
 * goes live before macOS.
 */

import type { Release, ReleaseSigningKey, ReleaseStatus, ReleaseUpload } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { releasesChanged } from './release-manifest-mirror.js';
import { FULL_ROLLOUT } from './release-rollout.js';
import { compareVersions } from './release-version-order.js';
import { RELEASE_PLATFORMS, type UpdateReleaseVersionInput } from './release-schemas.js';
import { uploadsOfReleases } from './release-uploads.js';
import { checkFileSignature, refuseUnsignedFiles } from './release-signature-check.js';
import { lockVersion, refuseMinimumAbove, refuseUnverified, releasesService, serializeRelease } from './releases.service.js';

export type ReleaseVersionStatus = ReleaseStatus | 'MIXED';

export interface VersionKey {
  version: string;
  channel: string;
}

function versionNotFound({ version, channel }: VersionKey): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'RELEASE_VERSION_NOT_FOUND',
    message: `No file of version "${version}" on the "${channel}" channel in this application.`,
    fix: 'List versions with GET /api/v1/tenant/applications/{id}/release-versions. A version exists once one file is registered for it.',
  });
}

const platformRank = (platform: string): number => (RELEASE_PLATFORMS as readonly string[]).indexOf(platform);

function byFileOrder(a: Release, b: Release): number {
  return platformRank(a.platform) - platformRank(b.platform) || a.arch.localeCompare(b.arch) || a.format.localeCompare(b.format);
}

function latest(dates: Array<Date | null>): Date | null {
  return dates.reduce<Date | null>((max, d) => (d !== null && (max === null || d > max) ? d : max), null);
}

/** Wire shape of a version. `files` must be non-empty and share one version and channel. */
export function serializeReleaseVersion(
  files: Release[],
  uploads: Map<string, ReleaseUpload>,
  signingKey: Pick<ReleaseSigningKey, 'publicKey'> | null,
) {
  const ordered = [...files].sort(byFileOrder);
  const newest = [...files].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
  const statuses = new Set(files.map((f) => f.status));
  const earliest = files.reduce((min, f) => (f.releaseDate < min ? f.releaseDate : min), files[0]!.releaseDate);
  return {
    version: newest.version,
    channel: newest.channel,
    status: (statuses.size === 1 ? newest.status : 'MIXED') as ReleaseVersionStatus,
    notes: newest.notes,
    releaseDate: earliest.toISOString(),
    publishedAt: latest(files.map((f) => f.publishedAt))?.toISOString() ?? null,
    rolloutPercentage: Math.min(FULL_ROLLOUT, ...files.map((f) => f.rolloutPercentage)),
    minimumVersion: newest.minimumVersion,
    entitlementKey: newest.entitlementKey,
    platforms: [...new Set(ordered.map((f) => f.platform))],
    totalSize: files.reduce((sum, f) => sum + Number(f.size), 0),
    files: ordered.map((f) => ({
      ...serializeRelease(f, uploads.get(f.id)),
      signatureCheck: signingKey ? checkFileSignature(signingKey, f, uploads.get(f.id)) : null,
    })),
    createdAt: files.reduce((min, f) => (f.createdAt < min ? f.createdAt : min), files[0]!.createdAt).toISOString(),
    updatedAt: latest(files.map((f) => f.updatedAt))!.toISOString(),
  };
}
export type ReleaseVersionWire = ReturnType<typeof serializeReleaseVersion>;

async function signingKeyOf(applicationId: string): Promise<ReleaseSigningKey | null> {
  return prisma.releaseSigningKey.findUnique({ where: { applicationId } });
}

async function filesOf(applicationId: string, key: VersionKey): Promise<Release[]> {
  return prisma.release.findMany({ where: { applicationId, version: key.version, channel: key.channel } });
}

/**
 * Which files a version-wide status move touches. A withdrawn file is left
 * alone unless `includeWithdrawn`, whether the version is published or moved
 * back to draft, so it never rejoins the next publish by accident.
 */
function filesToMove(files: Release[], input: UpdateReleaseVersionInput): string[] {
  if (input.status === undefined) return [];
  const target = input.status;
  return files
    .filter((f) => f.status !== target && (f.status !== 'WITHDRAWN' || input.includeWithdrawn === true))
    .map((f) => f.id);
}

export const releaseVersionsService = {
  /**
   * Versions highest first by version number, then by channel.
   *
   * @example
   * const { items, total } = await releaseVersionsService.list(appId, { take: 20, skip: 0 });
   */
  async list(
    applicationId: string,
    page: { take: number; skip: number },
    channel?: string,
  ): Promise<{ items: ReleaseVersionWire[]; total: number }> {
    const where = { applicationId, ...(channel !== undefined && { channel }) };
    // shortcut: sorts every (version, channel) pair in memory because SQL cannot order by semver; fine to a few thousand versions per app.
    const all = await prisma.release.groupBy({ by: ['version', 'channel'], where });
    all.sort((a, b) => compareVersions(b.version, a.version) || b.version.localeCompare(a.version) || a.channel.localeCompare(b.channel));
    const groups = all.slice(page.skip, page.skip + page.take);
    if (groups.length === 0) return { items: [], total: all.length };
    const files = await prisma.release.findMany({
      where: { applicationId, OR: groups.map((g) => ({ version: g.version, channel: g.channel })) },
    });
    const [uploads, signingKey] = await Promise.all([uploadsOfReleases(files.map((f) => f.id)), signingKeyOf(applicationId)]);
    const items = groups.map((g) =>
      serializeReleaseVersion(files.filter((f) => f.version === g.version && f.channel === g.channel), uploads, signingKey),
    );
    return { items, total: all.length };
  },

  async get(applicationId: string, key: VersionKey): Promise<ReleaseVersionWire> {
    const files = await filesOf(applicationId, key);
    if (files.length === 0) throw versionNotFound(key);
    return serializeReleaseVersion(files, await uploadsOfReleases(files.map((f) => f.id)), await signingKeyOf(applicationId));
  },

  /**
   * Change every file of a version in one transaction. Publishing is refused
   * while any uploaded file is unchecked, so a version never goes live with a
   * platform missing.
   *
   * @example
   * await releaseVersionsService.update(appId, { version: '1.4.0', channel: 'latest' }, { status: 'PUBLISHED', rolloutPercentage: 10 });
   */
  async update(
    applicationId: string,
    key: VersionKey,
    input: UpdateReleaseVersionInput,
    refuse: (locked: Release[]) => void = () => undefined,
  ): Promise<{ before: ReleaseVersionWire; after: ReleaseVersionWire }> {
    const seen = await filesOf(applicationId, key);
    if (seen.length === 0) throw versionNotFound(key);
    refuseMinimumAbove(key.version, input.minimumVersion);
    const where = { applicationId, version: key.version, channel: key.channel };
    const locked = await prisma.$transaction(async (tx) => {
      // Sorted, so two version-wide writes take the per-platform locks in one order and never deadlock.
      for (const platform of [...new Set(seen.map((f) => f.platform))].sort()) {
        await lockVersion(tx, { applicationId, channel: key.channel, platform, version: key.version });
      }
      // Every decision below is made on what is read under the locks, and only those files are written:
      // a file added on another platform since is neither checked nor moved.
      const files = await tx.release.findMany({ where: { ...where, platform: { in: seen.map((f) => f.platform) } } });
      refuse(files);
      const ids = files.map((f) => f.id);
      const moving = filesToMove(files, input);
      if (input.status === 'PUBLISHED') {
        const uploads = await tx.releaseUpload.findMany({ where: { releaseId: { in: moving } } });
        for (const upload of uploads) refuseUnverified(upload);
        const signingKey = await tx.releaseSigningKey.findUnique({ where: { applicationId } });
        const byRelease = new Map(uploads.map((upload) => [upload.releaseId, upload]));
        refuseUnsignedFiles(
          signingKey,
          files.filter((f) => moving.includes(f.id)).map((release) => ({ release, upload: byRelease.get(release.id) })),
        );
      }
      if (input.status !== undefined) {
        // A move made by hand overrides "publish when the check passes", as it does for one file.
        await tx.releaseUpload.updateMany({ where: { releaseId: { in: ids } }, data: { publishWhenVerified: false } });
        await tx.release.updateMany({
          where: { id: { in: moving } },
          data: { status: input.status, ...(input.status === 'PUBLISHED' && { publishedAt: new Date() }) },
        });
      }
      await tx.release.updateMany({
        where: { id: { in: ids } },
        data: {
          updatedAt: new Date(),
          ...(input.notes !== undefined && { notes: input.notes }),
          ...(input.releaseDate !== undefined && { releaseDate: new Date(input.releaseDate) }),
          ...(input.rolloutPercentage !== undefined && { rolloutPercentage: input.rolloutPercentage }),
          ...(input.minimumVersion !== undefined && { minimumVersion: input.minimumVersion }),
          ...(input.entitlementKey !== undefined && { entitlementKey: input.entitlementKey }),
        },
      });
      return files;
    });
    releasesChanged(applicationId);
    const before = serializeReleaseVersion(locked, await uploadsOfReleases(locked.map((f) => f.id)), await signingKeyOf(applicationId));
    return { before, after: await this.get(applicationId, key) };
  },

  /**
   * Delete every file of a version. Each goes the way one file does, its
   * uploaded object with it, so a refusal halfway leaves only whole files.
   *
   * @example
   * const removed = await releaseVersionsService.remove(appId, { version: '1.4.0', channel: 'latest' });
   */
  async remove(applicationId: string, key: VersionKey): Promise<ReleaseVersionWire> {
    const files = await filesOf(applicationId, key);
    if (files.length === 0) throw versionNotFound(key);
    const removed = serializeReleaseVersion(files, await uploadsOfReleases(files.map((f) => f.id)), await signingKeyOf(applicationId));
    for (const file of files) await releasesService.remove(applicationId, file.id);
    return removed;
  },
};
