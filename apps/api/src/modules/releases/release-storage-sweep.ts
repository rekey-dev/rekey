/**
 * The periodic work release storage needs, on one replica at a time: sign the
 * public manifest copies again, check uploads still waiting, and delete
 * abandoned files. The two run side by side under their own leases, so a
 * bucket that is slow for one never holds the other back.
 */

import { withLease, type LeaseOutcome, type LeaseRedis } from '../../lib/sweep-lease.js';
import { refreshReleaseManifestMirrors, releasesChanged } from './release-manifest-mirror.js';
import { sweepReleaseUploads } from './release-uploads.js';

export const RELEASE_STORAGE_SWEEP_INTERVAL_MS = 60_000;

export interface ReleaseStorageSweep {
  mirrors: LeaseOutcome<number>;
  uploads: LeaseOutcome<{ checked: number; discarded: number }>;
}

/**
 * @example
 * await runReleaseStorageSweep(getRedis());
 */
export async function runReleaseStorageSweep(redis: LeaseRedis | null, now = new Date()): Promise<ReleaseStorageSweep> {
  const [mirrors, uploads] = await Promise.all([
    withLease(redis, { key: 'rk:sweep:release-manifest-mirror', ttlMs: 5 * 60_000 }, () => refreshReleaseManifestMirrors(now)),
    withLease(redis, { key: 'rk:sweep:release-uploads', ttlMs: 5 * 60_000 }, () => sweepReleaseUploads(releasesChanged, now)),
  ]);
  return { mirrors, uploads };
}
