import type { License, Prisma, Release } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { decryptJson } from '../../lib/secrets.js';
import { hashLicenseKey } from '../../lib/license-keys.js';
import { inactiveReason } from '../licenses/license-seat-release.js';
import { isDeviceBlocked } from '../licenses/license-file.service.js';
import { createDownloadToken, type AccountDownloadGrant, type DownloadGrant } from './release-download-token.js';
import { managedReleaseStorage } from './managed-release-storage.js';
import { artifactFileName, type RELEASE_PLATFORMS } from './release-schemas.js';
import { floorAt } from './release-manifest.js';
import { offeredVersion } from './release-rollout.js';
import { presignS3Get } from './s3-presign.js';

const DOWNLOAD_URL_TTL_SECONDS = 300;
const FEED_FILE = /^([a-z0-9]+)(?:-(mac|linux)(?:-(arm64|armv7l|ia32))?)?\.yml$/;

export interface FeedTarget {
  channel: string;
  platform: 'windows' | 'mac' | 'linux';
  /** Only Linux has one feed file per architecture; Windows and macOS list every architecture in one. */
  arch?: string;
}

export interface FeedCaller {
  applicationId: string;
  licenseKey: string;
  machineFingerprint: string;
}

/** A licence that may read the feed, and the live activation of the machine reading it. */
export interface FeedReader {
  license: License;
  activationId: string;
}

const REFUSAL_FIX = {
  unknown: 'Check the licence key the app sends in X-Rekey-License-Key, and that it belongs to this Application.',
  not_activated: 'Activate this machine with POST /api/v1/licenses/verify, then check for updates again.',
  device_blocked: 'The operator blocked this device. The customer needs to contact the operator.',
  revoked: 'The licence was revoked. The customer needs a new licence.',
  expired: 'The licence has expired. The customer needs to renew it.',
  suspended: "The licence holder's account is suspended.",
} as const;

type RefusalReason = keyof typeof REFUSAL_FIX;

function licenceRefused(reason: RefusalReason): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'RELEASE_LICENSE_REFUSED',
    message: `This licence cannot receive releases (${reason}).`,
    fix: REFUSAL_FIX[reason],
    details: { reason },
  });
}

/** `latest.yml`, `beta-mac.yml`, `latest-linux-arm64.yml`: the names electron-updater's generic provider asks for. */
export function parseFeedFile(file: string): FeedTarget | null {
  const match = FEED_FILE.exec(file);
  if (!match) return null;
  const [, channel, os, linuxArch] = match;
  if (os === 'mac') return { channel: channel!, platform: 'mac' };
  if (os === 'linux') return { channel: channel!, platform: 'linux', arch: linuxArch ?? 'x64' };
  return { channel: channel!, platform: 'windows' };
}

/** Revoked, expired, and a banned holder's personal licence: the refusals every release read shares. */
export async function refuseUnlessLive(license: License): Promise<void> {
  const inactive = inactiveReason(license);
  if (inactive) throw licenceRefused(inactive);
  // An org-pooled licence belongs to the organization, so one member's ban does not suspend it, as in verify.
  if (license.organizationId === null) {
    const holder = await prisma.endUser.findUnique({ where: { id: license.endUserId }, select: { bannedAt: true } });
    if (holder?.bannedAt) throw licenceRefused('suspended');
  }
}

/**
 * Every feed and download request passes here. Read-only on purpose: it
 * never activates, reactivates or touches a seat, so reading the feed cannot
 * take one or bring a released one back.
 */
async function refuseUnlessReader(license: License, machineFingerprint: string): Promise<FeedReader> {
  await refuseUnlessLive(license);
  const activation = await prisma.licenseActivation.findUnique({
    where: { licenseId_machineFingerprint: { licenseId: license.id, machineFingerprint } },
    select: { id: true, releasedAt: true },
  });
  if (!activation || activation.releasedAt !== null) throw licenceRefused('not_activated');
  if (await isDeviceBlocked(license.applicationId, machineFingerprint)) throw licenceRefused('device_blocked');
  return { license, activationId: activation.id };
}

/** The reader behind a feed request. An unknown key and another Application's key get the same refusal. */
export async function readerForFeed(caller: FeedCaller): Promise<FeedReader> {
  const license = await prisma.license.findUnique({ where: { keyHash: hashLicenseKey(caller.licenseKey) } });
  if (!license || license.applicationId !== caller.applicationId) throw licenceRefused('unknown');
  return refuseUnlessReader(license, caller.machineFingerprint);
}

/** The reader behind a download link the feed issued, checked again as of now. */
export async function readerForDownload(applicationId: string, grant: DownloadGrant): Promise<FeedReader> {
  const activation = await prisma.licenseActivation.findUnique({
    where: { id: grant.activationId },
    select: { machineFingerprint: true, license: true },
  });
  if (!activation || activation.license.applicationId !== applicationId) throw licenceRefused('unknown');
  return refuseUnlessReader(activation.license, activation.machineFingerprint);
}

/** The licence behind an account download link, checked again as of now. Another Application's licence is unknown. */
export async function licenseForAccountDownload(applicationId: string, grant: AccountDownloadGrant): Promise<License> {
  const license = await prisma.license.findUnique({ where: { id: grant.licenseId } });
  if (!license || license.applicationId !== applicationId) throw licenceRefused('unknown');
  await refuseUnlessLive(license);
  return license;
}

/**
 * Releases a licence may install by its update window. Every release is
 * allowed until licences carry `updatesUntil`; then this becomes
 * `{ releaseDate: { lte: license.updatesUntil } }` for a licence that has one.
 */
export function releasesWithinUpdateWindow(_license: License): Prisma.ReleaseWhereInput {
  return {};
}

/** What a licence may be offered or download. Only published releases, so a draft or a withdrawn one is offered to nobody. */
export function releasesAllowedFor(license: License): Prisma.ReleaseWhereInput {
  return {
    applicationId: license.applicationId,
    status: 'PUBLISHED',
    OR: [{ entitlementKey: null }, { entitlementKey: license.entitlementKey }],
    AND: [releasesWithinUpdateWindow(license)],
  };
}

/**
 * The files of the version the licence is offered on this target, every
 * architecture and installer kind of it unless `arch` narrows them;
 * electron-updater picks its file by extension. The version is decided over
 * every architecture first, as the manifest decides it, so an architecture
 * with no file in the offered version gets nothing rather than an older or a
 * staged build. It is the highest semantic version the licence may install,
 * or during a staged rollout the newest fully rolled out one when `installId`
 * falls outside the rollout (a null `installId` always does). Version order,
 * not release date, because electron-updater installs only a version above
 * the running one: a hotfix to an older line registered last must not
 * displace the newest line.
 */
export async function latestReleaseFiles(
  license: License,
  target: Omit<FeedTarget, 'platform'> & { platform: (typeof RELEASE_PLATFORMS)[number] },
  installId: string | null,
): Promise<Release[]> {
  const where: Prisma.ReleaseWhereInput = { ...releasesAllowedFor(license), channel: target.channel, platform: target.platform };
  const candidates = await prisma.release.findMany({ where, select: { version: true, rolloutPercentage: true } });
  const version = offeredVersion(candidates, { applicationId: license.applicationId, ...target }, installId);
  if (version === null) return [];
  return prisma.release.findMany({
    where: { ...where, version, ...(target.arch !== undefined && { arch: target.arch }) },
    orderBy: [{ arch: 'asc' }, { format: 'asc' }],
  });
}

/** The floor an install offered `version` must meet, from the releases this licence may install, as the manifest decides it. */
export async function minimumVersionFor(
  license: License,
  target: { channel: string; platform: string },
  version: string,
): Promise<string | null> {
  const rows = await prisma.release.findMany({
    where: { ...releasesAllowedFor(license), ...target, minimumVersion: { not: null } },
    select: { version: true, minimumVersion: true },
  });
  return floorAt(rows, version);
}

export async function allowedRelease(license: License, releaseId: string): Promise<Release | null> {
  return prisma.release.findFirst({ where: { ...releasesAllowedFor(license), id: releaseId } });
}

/**
 * The update-info document electron-updater's generic provider reads. JSON is
 * a subset of YAML, and electron-updater parses it with js-yaml. Each file URL
 * is relative to the feed, carries its own download token, and ends in the
 * artefact's file name, because electron-updater picks the file by extension.
 */
export function updateInfo(reader: FeedReader, files: Release[]): string {
  const [first] = files;
  if (!first) throw new Error('updateInfo needs at least one release');
  const entries = files.map((release) => {
    const token = createDownloadToken({ releaseId: release.id, activationId: reader.activationId });
    return { url: `download/${token}/${artifactFileName(release)}`, sha512: release.sha512, size: Number(release.size) };
  });
  return JSON.stringify({
    version: first.version,
    files: entries,
    path: entries[0]!.url,
    sha512: first.sha512,
    releaseDate: first.releaseDate.toISOString(),
    ...(first.notes !== null && { releaseNotes: first.notes }),
  });
}

/**
 * Where a download is sent, and until when: a short-lived presigned URL when
 * the artefact is on the configured bucket host, else the stored URL, which
 * Rekey cannot expire.
 */
export async function downloadGrant(release: Release, now = Date.now()): Promise<{ url: string; expiresAt: Date | null }> {
  const expiresAt = new Date(now + DOWNLOAD_URL_TTL_SECONDS * 1000);
  const managed = managedReleaseStorage();
  // The Application's own prefix, so a release can never be served another Application's file from the shared bucket.
  if (managed && release.artifactUrl.startsWith(`${managed.endpoint}/${managed.bucket}/${release.applicationId}/`)) {
    return { url: await presignS3Get(release.artifactUrl, managed, DOWNLOAD_URL_TTL_SECONDS), expiresAt };
  }
  const storage = await prisma.releaseStorage.findUnique({ where: { applicationId: release.applicationId } });
  if (!storage || new URL(release.artifactUrl).host !== storage.host) return { url: release.artifactUrl, expiresAt: null };
  const credentials = decryptJson<{ accessKeyId: string; secretAccessKey: string }>(storage.credentialsCiphertext);
  const url = await presignS3Get(release.artifactUrl, { region: storage.region, ...credentials }, DOWNLOAD_URL_TTL_SECONDS);
  return { url, expiresAt };
}

export async function downloadLocation(release: Release): Promise<string> {
  return (await downloadGrant(release)).url;
}
