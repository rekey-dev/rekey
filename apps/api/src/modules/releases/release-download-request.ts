import type { Application, Prisma, Release } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { readerForFeed, releasesAllowedFor, type FeedCaller } from './release-feed.js';
import { publicReleases } from './release-documents.js';
import type { DownloadRequestInput } from './release-download-schemas.js';
import { offeredVersion } from './release-rollout.js';

/**
 * The releases a download request may name. With licence headers the licence
 * decides, in either mode, and it is checked as the feed checks it. Without
 * them only a PUBLIC Application answers, and only for ungated releases.
 *
 * @example
 * const where = await downloadableReleases(req.application, null);
 */
export async function downloadableReleases(
  application: Pick<Application, 'id' | 'releaseDownloadAccess'>,
  caller: FeedCaller | null,
): Promise<Prisma.ReleaseWhereInput> {
  if (caller) return releasesAllowedFor((await readerForFeed(caller)).license);
  if (application.releaseDownloadAccess !== 'PUBLIC') {
    throw new RekeyError({
      statusCode: 403,
      code: 'RELEASE_DOWNLOAD_LICENSE_REQUIRED',
      message: 'This Application gives downloads only to a licence activated on the calling machine.',
      fix:
        'Send the X-Rekey-License-Key and X-Rekey-Machine-Fingerprint headers the machine activated with through ' +
        'POST /api/v1/licenses/verify. To let anyone holding the publishable key download, an operator sets ' +
        'releaseDownloadAccess to PUBLIC with PATCH /api/v1/tenant/applications/{id}/release-settings.',
    });
  }
  return publicReleases(application.id);
}

function noSuchRelease(input: DownloadRequestInput): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'RELEASE_NOT_FOUND',
    message: input.version
      ? `No published release ${input.version} on channel "${input.channel}" for ${input.platform} ${input.arch}` +
        `${input.format ? ` as ${input.format}` : ''} that this caller may download.`
      : `No version on channel "${input.channel}" with a ${input.platform} ${input.arch}` +
        `${input.format ? ` ${input.format}` : ''} file is offered to this install.`,
    fix:
      'Read the manifest at /api/v1/releases/manifest/{applicationId}/{channel}/{platform}/latest.yml for the version ' +
      'and files on offer, and request one of those. A release with an entitlement key needs the licence headers. ' +
      'A version on a staged rollout is offered only to an install inside it; outside it the newest version at 100 is ' +
      'offered, and nothing when no version is at 100. "version" names one to download whatever its rollout.',
  });
}

/**
 * The one file a request names among `allowed`. A named version is a manual
 * download and is served whatever its rollout. With none named, it is the
 * version `installId` is offered: the staged one inside its rollout, else the
 * newest fully rolled out, which is also what a null `installId` gets. A
 * version with several files for the architecture needs `format`.
 *
 * @example
 * const release = await requestedRelease(where, { channel: 'latest', platform: 'windows', arch: 'x64' }, applicationId, null);
 */
export async function requestedRelease(
  allowed: Prisma.ReleaseWhereInput,
  input: DownloadRequestInput,
  applicationId: string,
  installId: string | null,
): Promise<Release> {
  const platformWide: Prisma.ReleaseWhereInput = { ...allowed, channel: input.channel, platform: input.platform };
  let version = input.version;
  if (version === undefined) {
    // Decided over every architecture, as the manifest decides it, before the file is picked.
    const candidates = await prisma.release.findMany({ where: platformWide, select: { version: true, rolloutPercentage: true } });
    const target = { applicationId, channel: input.channel, platform: input.platform };
    version = offeredVersion(candidates, target, installId) ?? undefined;
    if (version === undefined) throw noSuchRelease(input);
  }
  const files = await prisma.release.findMany({
    where: { ...platformWide, version, arch: input.arch, ...(input.format !== undefined && { format: input.format }) },
    orderBy: { format: 'asc' },
  });
  const [file, another] = files;
  if (!file) throw noSuchRelease(input);
  if (another) {
    const formats = files.map((f) => f.format);
    throw new RekeyError({
      statusCode: 409,
      code: 'RELEASE_DOWNLOAD_FORMAT_REQUIRED',
      message: `Version ${version} has ${files.length} files for ${input.platform} ${input.arch}.`,
      fix: `Send "format" as one of: ${formats.join(', ')}.`,
      details: { formats },
    });
  }
  return file;
}
