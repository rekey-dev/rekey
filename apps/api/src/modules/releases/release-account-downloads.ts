import type { License, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { createAccountDownloadToken, createUserDownloadToken } from './release-download-token.js';
import { entitledKeysFor, releasesAllowedTo } from './release-access.js';
import { inactiveReason } from '../licenses/license-seat-release.js';
import { releasesAllowedFor } from './release-feed.js';
import { offeredVersion } from './release-rollout.js';
import { decodedFileName, RELEASE_PLATFORMS } from './release-schemas.js';
import { compareVersions } from './release-version-order.js';

const STABLE_CHANNEL = 'latest';
const MAX_LICENSES_READ = 100;

/** One installer a signed-in customer may download, with a short-lived link credential. */
export interface AccountDownload {
  platform: (typeof RELEASE_PLATFORMS)[number];
  arch: string;
  format: string;
  version: string;
  fileName: string;
  size: number;
  releaseDate: string;
  downloadToken: string;
}

/**
 * `refuseUnlessLive` for many licences with one holder read: revoked, expired, and a
 * banned holder's personal licence are dropped. An org-pooled licence survives a member's ban.
 */
async function liveLicenses(licenses: License[]): Promise<License[]> {
  const active = licenses.filter((l) => inactiveReason(l) === null);
  const holderIds = [...new Set(active.filter((l) => l.organizationId === null).map((l) => l.endUserId))];
  if (holderIds.length === 0) return active;
  const banned = new Set(
    (
      await prisma.endUser.findMany({ where: { id: { in: holderIds }, bannedAt: { not: null } }, select: { id: true } })
    ).map((u) => u.id),
  );
  return active.filter((l) => l.organizationId !== null || !banned.has(l.endUserId));
}

/** A set of releases the caller may download, and how to mint a link for one of them. */
interface Grant {
  where: Prisma.ReleaseWhereInput;
  token: (releaseId: string) => string;
}

/** One licence per distinct set of releases, so a hundred licences on one plan read the registry once. */
function licenceGrants(licenses: License[]): Grant[] {
  const seen = new Map<string, Grant>();
  for (const license of licenses) {
    const where = releasesAllowedFor(license);
    const key = JSON.stringify(where);
    if (!seen.has(key)) seen.set(key, { where, token: (releaseId) => createAccountDownloadToken({ releaseId, licenseId: license.id }) });
  }
  return [...seen.values()];
}

/**
 * For each operating system, the newest fully rolled out stable release the caller may
 * install, every architecture and format of it: through any of their live licences, and
 * through the account itself when `accountAccess` is on. A licence counts when it was
 * issued to the caller, or pooled to `organizationId`.
 *
 * @example
 * const downloads = await accountDownloads(app.id, endUser.id, undefined);
 */
export async function accountDownloads(
  applicationId: string,
  endUserId: string,
  organizationId: string | undefined,
  accountAccess = false,
): Promise<AccountDownload[]> {
  const licenses = await prisma.license.findMany({
    where: { applicationId, OR: [{ endUserId }, ...(organizationId ? [{ organizationId }] : [])] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_LICENSES_READ,
  });
  const representatives = licenceGrants(await liveLicenses(licenses));
  if (accountAccess) {
    const entitledKeys = await entitledKeysFor(applicationId, endUserId);
    representatives.push({
      where: releasesAllowedTo({ kind: 'account', applicationId, endUserId, entitledKeys, installId: endUserId }),
      token: (releaseId) => createUserDownloadToken({ releaseId, endUserId }),
    });
  }
  const candidates = await Promise.all(
    representatives.map((grant) =>
      prisma.release.findMany({
        where: { ...grant.where, channel: STABLE_CHANNEL },
        select: { version: true, rolloutPercentage: true, platform: true },
      }),
    ),
  );

  const downloads: AccountDownload[] = [];
  for (const platform of RELEASE_PLATFORMS) {
    let newest: { grant: Grant; version: string } | null = null;
    for (const [i, grant] of representatives.entries()) {
      // An account page is not an install, so it lists what everyone is offered, never a staged version.
      const version = offeredVersion(
        candidates[i]!.filter((c) => c.platform === platform),
        { applicationId, channel: STABLE_CHANNEL, platform },
        null,
      );
      if (version !== null && (newest === null || compareVersions(newest.version, version) < 0)) {
        newest = { grant, version };
      }
    }
    if (newest === null) continue;
    const { grant: grantedBy, version } = newest;
    const files = await prisma.release.findMany({
      where: { ...grantedBy.where, channel: STABLE_CHANNEL, platform, version },
      orderBy: [{ arch: 'asc' }, { format: 'asc' }],
    });
    downloads.push(
      ...files.map((release) => ({
        platform,
        arch: release.arch,
        format: release.format,
        version: release.version,
        fileName: decodedFileName(release),
        size: Number(release.size),
        releaseDate: release.releaseDate.toISOString(),
        downloadToken: grantedBy.token(release.id),
      })),
    );
  }
  return downloads;
}
