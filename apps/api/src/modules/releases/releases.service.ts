import { Prisma, type Release, type ReleaseDownloadAccess, type ReleaseUpload } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { encryptJson } from '../../lib/secrets.js';
import { managedReleaseStorage, maxReleaseFileBytes } from './managed-release-storage.js';
import { MANIFEST_MIRROR_REFRESH_MINUTES, mirroredAddresses, releasesChanged } from './release-manifest-mirror.js';
import {
  bindUpload,
  checkReleaseUploadSoon,
  discardUploadOfRelease,
  receivedUpload,
  releaseExists,
  serializeUpload,
  uploadNotFound,
  uploadPlaceFor,
} from './release-uploads.js';
import { releaseStorageRoom } from './release-storage-limits.js';
import { refuseUnsignedFiles } from './release-signature-check.js';
import { FULL_ROLLOUT, rolloutTiers } from './release-rollout.js';
import {
  decodedFileName,
  formatOfArtifact,
  minimumVersionIsAbove,
  type CreateReleaseInput,
  type UpdateReleaseInput,
} from './release-schemas.js';
import type { ReleaseStorageInput } from './release-storage-schemas.js';

/** Who may check for and download updates besides licence holders, who always may. */
export interface ReleaseAccessSettings {
  releaseDownloadAccess: ReleaseDownloadAccess;
  releaseAccountAccess: boolean;
}

export interface ReleaseStorageSummary {
  host: string;
  region: string;
  updatedAt: Date;
}

type VersionKey = Pick<Release, 'applicationId' | 'channel' | 'platform' | 'version'>;

/**
 * Every write to a version's rollout takes this first. Without it two writes
 * to sibling files lock their own row and then wait on each other's in the
 * version-wide update (a deadlock), and two creates can each miss the other
 * and leave the files on different percentages.
 */
export async function lockVersion(tx: Prisma.TransactionClient, key: VersionKey): Promise<void> {
  const name = ['rekey:release-version', key.applicationId, key.channel, key.platform, key.version].join('\n');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
}

function releaseNotFound(releaseId: string): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'RELEASE_NOT_FOUND',
    message: `Release "${releaseId}" not found in this application.`,
    fix: 'List releases to see what exists.',
  });
}

export function refuseMinimumAbove(version: string, minimumVersion: string | null | undefined): void {
  if (!minimumVersion || !minimumVersionIsAbove(version, minimumVersion)) return;
  throw new RekeyError({
    statusCode: 400,
    code: 'RELEASE_MINIMUM_VERSION_ABOVE_VERSION',
    message: `The minimum version ${minimumVersion} is above the release's own version ${version}.`,
    fix: `Send a minimumVersion of ${version} or lower, or leave it out.`,
  });
}

/** `1.4.0+a` and `1.4.0+b` order as equal, so which one is newest would be undefined. */
function refuseBuildMetadata(version: string): void {
  if (!version.includes('+')) return;
  throw new RekeyError({
    statusCode: 400,
    code: 'RELEASE_VERSION_BUILD_METADATA',
    message: `Version "${version}" carries build metadata, which does not order versions.`,
    fix: `Send "${version.slice(0, version.indexOf('+'))}" and raise the version number for each new build.`,
  });
}

/** A release's format is part of its identity, so the file behind it cannot become another kind. */
function refuseOtherFormat(current: Release, artifactUrl: string | undefined): void {
  if (artifactUrl === undefined) return;
  const named = formatOfArtifact(artifactUrl);
  if (named === 'other' || named === current.format) return;
  throw new RekeyError({
    statusCode: 409,
    code: 'RELEASE_ARTIFACT_FORMAT_CHANGED',
    message: `This release is registered as ${current.format}, and the new artifactUrl names a ${named} file.`,
    fix:
      `Register the ${named} file as its own release: POST a release with version ${current.version}, the same ` +
      `channel, platform and arch, and the new artifactUrl. Delete this release if the ${current.format} file is gone.`,
  });
}

/**
 * A file in the managed bucket is only ever reached through an upload, which
 * is what checks it. An address typed in by hand would skip the check, and
 * could name another Application's file.
 */
function refuseManagedAddress(artifactUrl: string | undefined): void {
  const managed = managedReleaseStorage();
  if (artifactUrl === undefined || !managed || !artifactUrl.startsWith(`${managed.endpoint}/${managed.bucket}/`)) return;
  throw new RekeyError({
    statusCode: 400,
    code: 'RELEASE_ARTIFACT_URL_MANAGED',
    message: 'This artifactUrl is in the managed release storage, which takes files only through an upload.',
    fix: 'Upload the file with POST /api/v1/tenant/applications/{id}/release-uploads and register the release with its uploadId.',
  });
}

export function refuseUnverified(upload: ReleaseUpload | null): void {
  if (!upload || upload.status === 'VERIFIED') return;
  const failed = upload.status === 'FAILED';
  throw new RekeyError({
    details: { releaseId: upload.releaseId },
    statusCode: 409,
    code: failed ? 'RELEASE_UPLOAD_FAILED_CHECK' : 'RELEASE_UPLOAD_NOT_VERIFIED',
    message: failed
      ? `The uploaded file failed its check, so this release cannot be published. ${upload.failure ?? ''}`.trim()
      : 'The uploaded file is still being checked against its declared size and SHA-512.',
    fix: failed
      ? 'Delete this release, then upload the file again with its real size and SHA-512.'
      : 'Read the release again in a few seconds and publish it once upload.status is VERIFIED.',
  });
}

function refuseChangingUploadedFile(upload: ReleaseUpload | null, input: UpdateReleaseInput): void {
  if (!upload || (input.artifactUrl === undefined && input.sha512 === undefined && input.size === undefined)) return;
  throw new RekeyError({
    statusCode: 409,
    code: 'RELEASE_UPLOAD_FILE_FIXED',
    message: 'This release holds a file uploaded through Rekey, so its artifactUrl, sha512 and size cannot be changed.',
    fix: 'Delete this release and register a new one for the new file.',
  });
}

/**
 * A file customers may already have downloaded is never swapped under them:
 * once a release has been published, its file and signature stay as they were.
 */
function refuseChangingPublishedFile(current: Release, input: UpdateReleaseInput): void {
  if (current.publishedAt === null) return;
  const changing = (['artifactUrl', 'sha512', 'size', 'signature'] as const).filter((field) => input[field] !== undefined);
  if (changing.length === 0) return;
  throw new RekeyError({
    statusCode: 409,
    code: 'RELEASE_FILE_PUBLISHED',
    message: `This release has been published, so its ${changing.join(', ')} cannot change.`,
    fix: 'Register the new file under a new version, publish it, then withdraw this one.',
    details: { fields: changing },
  });
}

/** Wire shape of a release: dates as RFC 3339 strings, size as a JSON number. */
export function serializeRelease(release: Release, upload?: ReleaseUpload | null) {
  return {
    ...release,
    fileName: decodedFileName(release),
    upload: serializeUpload(upload ?? undefined),
    size: Number(release.size),
    releaseDate: release.releaseDate.toISOString(),
    publishedAt: release.publishedAt?.toISOString() ?? null,
    createdAt: release.createdAt.toISOString(),
    updatedAt: release.updatedAt.toISOString(),
  };
}

/** Every query names `applicationId`, so a release id from another Application is a 404. */
export const releasesService = {
  async list(applicationId: string, page: { take: number; skip: number }): Promise<{ items: Release[]; total: number }> {
    const where = { applicationId };
    const [items, total] = await Promise.all([
      prisma.release.findMany({
        where,
        orderBy: [{ releaseDate: 'desc' }, { createdAt: 'desc' }],
        take: page.take,
        skip: page.skip,
      }),
      prisma.release.count({ where }),
    ]);
    return { items, total };
  },

  async get(applicationId: string, releaseId: string): Promise<Release> {
    const release = await prisma.release.findFirst({ where: { id: releaseId, applicationId } });
    if (!release) throw releaseNotFound(releaseId);
    return release;
  },

  /**
   * @example
   * await releasesService.create(appId, { version: '1.4.0', channel: 'latest', platform: 'mac', arch: 'arm64', artifactUrl, sha512, size });
   */
  async create(applicationId: string, input: CreateReleaseInput): Promise<Release> {
    refuseBuildMetadata(input.version);
    refuseMinimumAbove(input.version, input.minimumVersion);
    refuseManagedAddress(input.artifactUrl);
    const upload = input.uploadId !== undefined ? await receivedUpload(applicationId, input.uploadId) : null;
    const file = upload
      ? { artifactUrl: upload.objectUrl, sha512: upload.sha512, size: upload.size }
      : { artifactUrl: input.artifactUrl!, sha512: input.sha512!, size: input.size! };
    const format = input.format ?? formatOfArtifact(file.artifactUrl);
    // An uploaded file is not offered until its bytes have been checked.
    const status = upload ? 'DRAFT' : input.status;
    try {
      const release = await prisma.$transaction(async (tx) => {
        // A rollout belongs to the version, so a new file joins the one its version is on, or moves every file to the one it names.
        const sameVersion = { applicationId, channel: input.channel, platform: input.platform, version: input.version };
        await lockVersion(tx, sameVersion);
        if (status === 'PUBLISHED') {
          const signingKey = await tx.releaseSigningKey.findUnique({ where: { applicationId } });
          refuseUnsignedFiles(signingKey, [{ release: { id: 'new', signature: input.signature ?? null, platform: input.platform, arch: input.arch, format }, upload: null }]);
        }
        const sibling = await tx.release.findFirst({ where: sameVersion, select: { rolloutPercentage: true } });
        const rolloutPercentage = input.rolloutPercentage ?? sibling?.rolloutPercentage ?? FULL_ROLLOUT;
        if (sibling && sibling.rolloutPercentage !== rolloutPercentage) {
          await tx.release.updateMany({ where: sameVersion, data: { rolloutPercentage } });
        }
        const created = await tx.release.create({
          data: {
            applicationId,
            version: input.version,
            channel: input.channel,
            platform: input.platform,
            arch: input.arch,
            format,
            status,
            publishedAt: status === 'PUBLISHED' ? new Date() : null,
            minimumVersion: input.minimumVersion ?? null,
            rolloutPercentage,
            ...file,
            releaseDate: input.releaseDate !== undefined ? new Date(input.releaseDate) : new Date(),
            notes: input.notes ?? null,
            entitlementKey: input.entitlementKey ?? null,
            signature: input.signature ?? null,
          },
        });
        if (upload && !(await bindUpload(tx, upload, created.id, input.status === 'PUBLISHED'))) throw uploadNotFound(upload.id);
        return created;
      });
      releasesChanged(applicationId);
      if (upload) checkReleaseUploadSoon(upload.id, releasesChanged);
      return release;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw releaseExists(input, format);
      }
      throw err;
    }
  },

  /**
   * `refuse` sees the release as it is under the version lock, so a decision
   * about whether it is live cannot be overtaken by a publish in between.
   */
  async update(
    applicationId: string,
    releaseId: string,
    input: UpdateReleaseInput,
    refuse: (locked: Release) => void = () => undefined,
  ): Promise<Release> {
    const seen = await this.get(applicationId, releaseId);
    refuseMinimumAbove(seen.version, input.minimumVersion);
    refuseOtherFormat(seen, input.artifactUrl);
    refuseManagedAddress(input.artifactUrl);
    const upload = await prisma.releaseUpload.findUnique({ where: { releaseId } });
    refuseChangingUploadedFile(upload, input);
    if (input.status === 'PUBLISHED') refuseUnverified(upload);
    const count = await prisma.$transaction(async (tx) => {
      await lockVersion(tx, seen);
      const current = await tx.release.findFirst({ where: { id: releaseId, applicationId } });
      if (!current) return 0;
      refuseChangingPublishedFile(current, input);
      refuse(current);
      const publishing = input.status === 'PUBLISHED' && current.status !== 'PUBLISHED';
      if (publishing) {
        const signingKey = await tx.releaseSigningKey.findUnique({ where: { applicationId } });
        const signature = input.signature !== undefined ? input.signature : current.signature;
        const checked = signingKey && (await tx.releaseUpload.findUnique({ where: { releaseId } }));
        refuseUnsignedFiles(signingKey, [{ release: { ...current, signature }, upload: checked }]);
      }
      // First, and in the same transaction as the status: the file check publishes under a lock on this row,
      // so it either sees publishing turned off or has finished before the status below is written.
      if (upload && input.status !== undefined) {
        await tx.releaseUpload.updateMany({ where: { id: upload.id }, data: { publishWhenVerified: false } });
      }
      const changed = await tx.release.updateMany({
        where: { id: releaseId, applicationId },
        // Never empty, so a request that changes only the rollout still finds the row; the rollout is written below.
        data: {
          updatedAt: new Date(),
          ...(input.artifactUrl !== undefined && { artifactUrl: input.artifactUrl }),
          ...(input.sha512 !== undefined && { sha512: input.sha512 }),
          ...(input.size !== undefined && { size: input.size }),
          ...(input.releaseDate !== undefined && { releaseDate: new Date(input.releaseDate) }),
          ...(input.notes !== undefined && { notes: input.notes }),
          ...(input.entitlementKey !== undefined && { entitlementKey: input.entitlementKey }),
          ...(input.minimumVersion !== undefined && { minimumVersion: input.minimumVersion }),
          ...(input.signature !== undefined && { signature: input.signature }),
          ...(input.status !== undefined && { status: input.status }),
          ...(publishing && { publishedAt: new Date() }),
        },
      });
      if (changed.count > 0 && input.rolloutPercentage !== undefined) {
        const { channel, platform, version } = current;
        await tx.release.updateMany({
          where: { applicationId, channel, platform, version },
          data: { rolloutPercentage: input.rolloutPercentage },
        });
      }
      return changed.count;
    });
    if (count === 0) throw releaseNotFound(releaseId);
    releasesChanged(applicationId);
    return this.get(applicationId, releaseId);
  },

  async remove(applicationId: string, releaseId: string): Promise<void> {
    const { count } = await prisma.release.deleteMany({ where: { id: releaseId, applicationId } });
    if (count === 0) throw releaseNotFound(releaseId);
    releasesChanged(applicationId);
    // The file Rekey uploaded goes with the release. A file registered by address is never touched.
    await discardUploadOfRelease(releaseId);
  },

  /**
   * What an operator needs at a glance: the newest published version per
   * channel and platform, drafts waiting, where uploads go and how full the
   * managed bucket is, and the state of the public manifest copies. The
   * workspace's own limit and what it has left are workspace-wide figures, so
   * only a viewer who may see them (an owner or admin) gets them.
   */
  async overview(applicationId: string, viewer: { seesWorkspace: boolean; workspaceUsage?: Map<string, number> }) {
    const managed = managedReleaseStorage();
    const [published, drafts, place, room, mirrors, own] = await Promise.all([
      prisma.release.findMany({
        where: { applicationId, status: 'PUBLISHED' },
        select: { channel: true, platform: true, version: true, rolloutPercentage: true },
      }),
      prisma.release.count({ where: { applicationId, status: 'DRAFT' } }),
      uploadPlaceFor(applicationId),
      releaseStorageRoom(applicationId, undefined, viewer.workspaceUsage),
      prisma.releaseManifestMirror.findMany({ where: { applicationId }, orderBy: [{ channel: 'asc' }, { platform: 'asc' }] }),
      prisma.releaseStorage.findUnique({ where: { applicationId }, select: { uploadedAt: true } }),
    ]);
    const ownUploadedAt = own?.uploadedAt ?? null;
    const targets = new Map<string, typeof published>();
    for (const release of published) {
      const key = `${release.channel}/${release.platform}`;
      targets.set(key, [...(targets.get(key) ?? []), release]);
    }
    const newest = [...targets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, rows]) => {
        const { everyone, staged } = rolloutTiers(rows);
        return {
          channel: rows[0]!.channel,
          platform: rows[0]!.platform,
          version: staged?.version ?? everyone!,
          rolloutPercentage: staged?.rolloutPercentage ?? FULL_ROLLOUT,
          fullRolloutVersion: everyone,
          publishedVersions: new Set(rows.map((row) => row.version)).size,
        };
      });
    return {
      newest,
      drafts,
      storage: {
        uploads: place?.storage ?? null,
        uploadProven: place?.storage === 'MANAGED' || (place?.storage === 'OWN' && ownUploadedAt !== null),
        usedBytes: room?.application.usedBytes ?? 0,
        maxApplicationBytes: managed?.maxApplicationBytes ?? null,
        maxFileBytes: maxReleaseFileBytes(),
        applicationLimitBytes: room?.application.limitBytes ?? null,
        applicationLimitSource: room?.application.limitSource ?? null,
        ownLimitBytes: room?.application.ownLimitBytes ?? null,
        ...(viewer.seesWorkspace && {
          workspaceLimitBytes: room?.workspace.limitBytes ?? null,
          workspaceRemainingBytes: room && room.workspace.limitBytes !== null ? Math.max(0, room.workspace.limitBytes - room.workspace.usedBytes) : null,
        }),
        remainingBytes: room?.remainingBytes ?? null,
        binding: room?.binding ?? null,
      },
      manifestMirror: managed?.manifests
        ? {
            refreshMinutes: MANIFEST_MIRROR_REFRESH_MINUTES,
            targets: mirrors.map((row) => ({
              channel: row.channel,
              platform: row.platform,
              ...mirroredAddresses(row)!,
              writtenAt: row.writtenAt?.toISOString() ?? null,
              outOfDate: row.outOfDate,
              error: row.error,
            })),
          }
        : null,
    };
  },

  async getAccessSettings(applicationId: string): Promise<ReleaseAccessSettings> {
    return prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      select: { releaseDownloadAccess: true, releaseAccountAccess: true },
    });
  },

  /** Returns the settings before and after, so the caller can tell a change from a repeat. */
  async setAccessSettings(
    applicationId: string,
    change: Partial<ReleaseAccessSettings>,
  ): Promise<{ before: ReleaseAccessSettings; after: ReleaseAccessSettings }> {
    const before = await this.getAccessSettings(applicationId);
    const after = { ...before, ...change };
    if (after.releaseDownloadAccess !== before.releaseDownloadAccess || after.releaseAccountAccess !== before.releaseAccountAccess) {
      await prisma.application.update({ where: { id: applicationId }, data: after });
    }
    return { before, after };
  },

  async getStorage(applicationId: string): Promise<ReleaseStorageSummary | null> {
    return prisma.releaseStorage.findUnique({
      where: { applicationId },
      select: { host: true, region: true, updatedAt: true },
    });
  },

  async putStorage(applicationId: string, input: ReleaseStorageInput): Promise<ReleaseStorageSummary> {
    const credentialsCiphertext = encryptJson({
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
    });
    // A new key has not been seen to write yet.
    const fields = { host: input.host, region: input.region, credentialsCiphertext, uploadedAt: null };
    return prisma.releaseStorage.upsert({
      where: { applicationId },
      create: { applicationId, ...fields },
      update: fields,
      select: { host: true, region: true, updatedAt: true },
    });
  },

  async deleteStorage(applicationId: string): Promise<void> {
    await prisma.releaseStorage.deleteMany({ where: { applicationId } });
  },
};
