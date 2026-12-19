/**
 * Staged rollout: a published version is offered to a percentage of installs.
 * The public manifest is one document for everyone, so an app decides for
 * itself with `rolloutBucket`; the feed and download request decide here, with
 * the same function, when they know the machine. docs/releases.md has the
 * rule; `packages/shared-types/test-vectors/release-rollout/` pins it.
 */

import { createHash } from 'node:crypto';
import { compareVersions } from './release-version-order.js';

export const FULL_ROLLOUT = 100;

export interface RolloutTarget {
  applicationId: string;
  channel: string;
  platform: string;
}

/**
 * Where an install falls for one version, 0 to 99: the first four bytes, as a
 * big-endian unsigned integer, of SHA-256 over the application id, channel,
 * platform, version and install id joined by a line feed, modulo 100. The
 * version is hashed too, so each release starts with a different slice of
 * installs.
 *
 * @example
 * rolloutBucket({ applicationId, channel: 'latest', platform: 'windows' }, '1.5.0', fingerprint) < 25;
 */
export function rolloutBucket(target: RolloutTarget, version: string, installId: string): number {
  const input = [target.applicationId, target.channel, target.platform, version, installId].join('\n');
  return createHash('sha256').update(input, 'utf8').digest().readUInt32BE(0) % 100;
}

/**
 * Each version's percentage, newest version first. Every file of a version is
 * written with the same percentage; the lowest is read, so two writes that
 * raced leave the narrower rollout.
 */
export function versionRollouts(
  rows: ReadonlyArray<{ version: string; rolloutPercentage: number }>,
): Array<{ version: string; rolloutPercentage: number }> {
  const lowest = new Map<string, number>();
  for (const row of rows) lowest.set(row.version, Math.min(lowest.get(row.version) ?? FULL_ROLLOUT, row.rolloutPercentage));
  return [...lowest.entries()]
    .map(([version, rolloutPercentage]) => ({ version, rolloutPercentage }))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The two versions a channel and platform offer: `everyone` is the newest
 * version fully rolled out, and `staged` the newest version when it is on a
 * partial rollout. A partial version between the two is offered to nobody.
 */
export function rolloutTiers(rows: ReadonlyArray<{ version: string; rolloutPercentage: number }>): {
  everyone: string | null;
  staged: { version: string; rolloutPercentage: number } | null;
} {
  const versions = versionRollouts(rows);
  const newest = versions[0];
  return {
    everyone: versions.find((v) => v.rolloutPercentage >= FULL_ROLLOUT)?.version ?? null,
    staged: newest && newest.rolloutPercentage < FULL_ROLLOUT ? newest : null,
  };
}

/**
 * The version one install is offered: the staged version when the install's
 * bucket is inside its percentage, else the newest fully rolled out one.
 * `installId` null is an install nobody identified, which is in no partial
 * rollout.
 *
 * @example
 * const version = offeredVersion(rows, { applicationId, channel: 'latest', platform: 'mac' }, fingerprint);
 */
export function offeredVersion(
  rows: ReadonlyArray<{ version: string; rolloutPercentage: number }>,
  target: RolloutTarget,
  installId: string | null,
): string | null {
  const { everyone, staged } = rolloutTiers(rows);
  if (staged && installId !== null && rolloutBucket(target, staged.version, installId) < staged.rolloutPercentage) {
    return staged.version;
  }
  return everyone;
}

export const ROLLOUT_PERCENTAGE_PROPERTY = {
  type: 'integer',
  minimum: 1,
  maximum: FULL_ROLLOUT,
  description:
    'The percentage of installs offered this version, 1 to 100; 100 is everyone. It belongs to the version: ' +
    'setting it on one file sets it on every file of that version on the same channel and platform. Left out ' +
    'when a file is registered, the file takes the percentage its version already has there, or 100 for the ' +
    "version's first file. Installs outside it are offered the newest version at 100, or nothing when none is.",
} as const;

export const INSTALL_ID_PROPERTY = {
  type: 'string',
  minLength: 1,
  maxLength: 256,
  description:
    'A stable id for this install, used only to place it in a staged rollout when no `version` is named and ' +
    'no licence headers are sent. Without it the newest fully rolled out version is returned. With licence ' +
    'headers the machine fingerprint is used and this is ignored.',
} as const;
