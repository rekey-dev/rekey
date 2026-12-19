/**
 * Loads and caches the public update documents (release-manifest.ts) for the
 * manifest route.
 */

import type { Prisma } from '@prisma/client';
import { BillingConfigSchema } from '@rekey.dev/shared-types';
import { getActiveLicenseFileKeySet } from '../../lib/license-file-keys.js';
import { prisma } from '../../lib/prisma.js';
import { bumpCacheVersion, cachedSwr } from '../../lib/swr-cache.js';
import {
  CHANGELOG_MAX_VERSIONS,
  releaseChangelog,
  releaseManifest,
  signedDocumentBody,
  type ManifestRow,
  type ManifestTarget,
} from './release-manifest.js';
import { compareVersions } from './release-version-order.js';

/**
 * What anyone may see or download without a licence. The manifest and a
 * download in PUBLIC mode both read through this, so a draft, a withdrawn
 * release and an entitlement-gated build stay out of both.
 */
export function publicReleases(applicationId: string): Prisma.ReleaseWhereInput & { applicationId: string } {
  return { applicationId, status: 'PUBLISHED', entitlementKey: null };
}

/**
 * The published, ungated rows of the newest `CHANGELOG_MAX_VERSIONS` versions,
 * and of any older version that sets a minimum version, in two queries.
 * shortcut: a fully rolled out version older than the newest 100 is not read, so 100 staged versions in a row would hide it; read it separately if that ever happens.
 */
async function publicRows(target: ManifestTarget): Promise<ManifestRow[]> {
  const where = { ...publicReleases(target.applicationId), channel: target.channel, platform: target.platform };
  const versions = await prisma.release.findMany({ where, distinct: ['version'], select: { version: true } });
  const newest = versions
    .map((v) => v.version)
    .sort(compareVersions)
    .slice(-CHANGELOG_MAX_VERSIONS);
  if (newest.length === 0) return [];
  return prisma.release.findMany({
    where: { ...where, OR: [{ version: { in: newest } }, { minimumVersion: { not: null } }] },
    select: {
      version: true,
      arch: true,
      format: true,
      artifactUrl: true,
      size: true,
      sha512: true,
      signature: true,
      releaseDate: true,
      notes: true,
      minimumVersion: true,
      rolloutPercentage: true,
    },
  });
}

export interface ReleaseDocuments {
  manifest: string;
  changelog: string;
}

/** Read on every request, outside the cache: disabling an Application or its billing stops its documents at once. */
export async function servesReleases(applicationId: string): Promise<boolean> {
  const application = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { billingConfig: true, disabledAt: true },
  });
  if (!application || application.disabledAt !== null) return false;
  const billing = BillingConfigSchema.safeParse(application.billingConfig);
  return billing.success && billing.data.enabled;
}

async function generate(target: ManifestTarget): Promise<ReleaseDocuments | null> {
  const rows = await publicRows(target);
  const issuedAt = new Date();
  const manifest = releaseManifest(rows, target, issuedAt);
  const changelog = releaseChangelog(rows, target, issuedAt);
  if (!manifest || !changelog) return null;
  const keys = await getActiveLicenseFileKeySet();
  return { manifest: signedDocumentBody(manifest, keys), changelog: signedDocumentBody(changelog, keys) };
}

/**
 * The documents as they stand now, signed now, read past the cache: what a
 * copy published elsewhere holds. Null when there is nothing to serve.
 */
export async function signedReleaseDocuments(target: ManifestTarget): Promise<ReleaseDocuments | null> {
  return (await servesReleases(target.applicationId)) ? generate(target) : null;
}

// Shorter than the `max-age` the route sends, so a cached answer adds little to how long a change takes to show.
// No wait: a miss is never stored, so a reader waiting on another's miss would wait the whole time for nothing.
const CACHE = { freshSeconds: 60, staleSeconds: 240, waitMs: 0 } as const;

function versionKey(applicationId: string): string {
  return `rk:rel:manifest:v1:${applicationId}:v`;
}

/** Drop every cached document of an application, after any write to its releases. */
export function forgetReleaseDocuments(applicationId: string): void {
  bumpCacheVersion(versionKey(applicationId));
}

class NothingToServe extends Error {}

/**
 * The signed manifest and changelog for a target, or null when there is
 * nothing to serve: no such application, one that is disabled or has billing
 * off, or no published ungated release on that channel and platform.
 *
 * @example
 * const documents = await releaseDocuments({ applicationId, channel: 'latest', platform: 'mac' });
 */
export async function releaseDocuments(target: ManifestTarget): Promise<ReleaseDocuments | null> {
  if (!(await servesReleases(target.applicationId))) return null;
  const key = `rk:rel:manifest:v1:${target.applicationId}:${target.channel}:${target.platform}`;
  try {
    const cached = await cachedSwr(key, { ...CACHE, versionKey: versionKey(target.applicationId) }, async () => {
      const documents = await generate(target);
      // Thrown, not returned, so a miss is never stored: the key holds caller-chosen names.
      if (!documents) throw new NothingToServe();
      return documents;
    });
    return cached.status === 'ok' ? cached.value : await generate(target);
  } catch (err) {
    if (err instanceof NothingToServe) return null;
    throw err;
  }
}
