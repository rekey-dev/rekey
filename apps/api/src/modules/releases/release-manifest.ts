/**
 * The public update documents for one application, channel and platform: a
 * manifest naming the version on offer and its files (and, during a staged
 * rollout, the newer version some installs are offered), and a changelog of
 * the newest published versions. Neither carries a download link, and builds
 * held behind an entitlement key are in neither.
 *
 * Both are signed like an offline licence file (lib/license-file.ts), with the
 * same key sets, so an app verifies them against the public keys it already
 * embeds. The served body is the signed document as JSON, which is also YAML.
 *
 * Nothing here reads the database or the clock: rows in, document out, so
 * anything that publishes these documents elsewhere writes the same bytes.
 */

import type { Release } from '@prisma/client';
import { signDocument, type LicenseFileSigningKeySet } from '../../lib/license-file.js';
import { decodedFileName } from './release-schemas.js';
import { rolloutTiers } from './release-rollout.js';
import { compareVersions } from './release-version-order.js';

export const RELEASE_DOCUMENT_VERSION = 1;
export const CHANGELOG_MAX_VERSIONS = 100;

export interface ManifestTarget {
  applicationId: string;
  channel: string;
  platform: string;
}

export type ManifestRow = Pick<
  Release,
  'version' | 'arch' | 'format' | 'artifactUrl' | 'size' | 'sha512' | 'signature' | 'releaseDate' | 'notes' | 'minimumVersion' | 'rolloutPercentage'
>;

export interface ReleaseManifestFile {
  arch: string;
  format: string;
  fileName: string;
  size: number;
  sha512: string;
  /** The operator's own signature over the file, as its `.sig` or `.asc` text. Absent when none was given. */
  signature?: string;
}

/** One version on offer: what it is and who must move to it. */
export interface ReleaseManifestVersion {
  version: string;
  releaseDate: string;
  /** The highest floor set by a published release at or below this version. */
  minimumVersion: string | null;
  files: ReleaseManifestFile[];
}

/** A version offered to part of the installs: only those whose bucket is below `rolloutPercentage`. */
export interface ReleaseManifestRollout extends ReleaseManifestVersion {
  rolloutPercentage: number;
}

/** The top level when no version is offered to every install. */
export interface NoFullRollout {
  version: null;
  releaseDate: null;
  minimumVersion: null;
  files: [];
}

/** The manifest before `kid` and `sig` are added. Every member is signed. */
export type ReleaseManifest = (ReleaseManifestVersion | NoFullRollout) & {
  type: 'rekey.release-manifest';
  v: typeof RELEASE_DOCUMENT_VERSION;
  applicationId: string;
  channel: string;
  platform: string;
  /** When the document was signed, so a verifier can refuse an old one replayed at it. */
  issuedAt: string;
  /** Present only during a staged rollout: the newer version offered to part of the installs. */
  rollout?: ReleaseManifestRollout;
};

/** The changelog before `kid` and `sig` are added. Every member is signed. */
export interface ReleaseChangelog {
  type: 'rekey.release-changelog';
  v: typeof RELEASE_DOCUMENT_VERSION;
  applicationId: string;
  channel: string;
  platform: string;
  issuedAt: string;
  versions: Array<{ version: string; releaseDate: string; notes: string | null }>;
}

/** Not `localeCompare`: the order must not depend on the machine's locale. */
function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rows grouped by version, newest version first, each version's files by architecture then format. */
function byVersion(rows: readonly ManifestRow[]): Array<[version: string, files: ManifestRow[]]> {
  const groups = new Map<string, ManifestRow[]>();
  for (const row of rows) groups.set(row.version, [...(groups.get(row.version) ?? []), row]);
  return [...groups.entries()]
    .sort(([a], [b]) => compareVersions(b, a))
    .map(([version, files]) => [
      version,
      files.sort((a, b) => codeUnitOrder(a.arch, b.arch) || codeUnitOrder(a.format, b.format)),
    ]);
}

function firstReleased(files: readonly ManifestRow[]): string {
  return new Date(Math.min(...files.map((f) => f.releaseDate.getTime()))).toISOString();
}

/**
 * A floor counts only for installs offered a version at or above the release
 * that sets it. One set on a staged version would otherwise order installs
 * outside the rollout onto a version they are not offered.
 */
export function floorAt(rows: ReadonlyArray<Pick<ManifestRow, 'version' | 'minimumVersion'>>, version: string): string | null {
  const floors = rows
    .filter((row) => compareVersions(row.version, version) <= 0)
    .flatMap((row) => (row.minimumVersion === null ? [] : [row.minimumVersion]))
    .sort(compareVersions);
  return floors.pop() ?? null;
}

const NO_FULL_ROLLOUT: NoFullRollout = { version: null, releaseDate: null, minimumVersion: null, files: [] };

/**
 * The manifest for `rows`, or null when there are none. Pure: the same rows
 * and time always give the same document. The top level is the newest version
 * every install is offered, and `rollout` the newer, staged version. A partly
 * rolled out version is never at the top level, so a reader that knows nothing
 * of rollouts never installs one: when no version is at 100 the top level is
 * `version: null` with no files and no floor.
 *
 * @example
 * const manifest = releaseManifest(rows, { applicationId, channel: 'latest', platform: 'windows' }, new Date());
 */
export function releaseManifest(rows: readonly ManifestRow[], target: ManifestTarget, issuedAt: Date): ReleaseManifest | null {
  const { everyone, staged } = rolloutTiers(rows);
  if (everyone === null && staged === null) return null;
  const groups = new Map(byVersion(rows));
  const offer = (version: string): ReleaseManifestVersion => {
    const files = groups.get(version)!;
    return {
      version,
      releaseDate: firstReleased(files),
      minimumVersion: floorAt(rows, version),
      files: files.map((f) => ({
        arch: f.arch,
        format: f.format,
        fileName: decodedFileName(f),
        size: Number(f.size),
        sha512: f.sha512,
        ...(f.signature !== null && { signature: f.signature }),
      })),
    };
  };
  return {
    type: 'rekey.release-manifest',
    v: RELEASE_DOCUMENT_VERSION,
    applicationId: target.applicationId,
    channel: target.channel,
    platform: target.platform,
    issuedAt: issuedAt.toISOString(),
    ...(everyone !== null ? offer(everyone) : NO_FULL_ROLLOUT),
    ...(staged && { rollout: { ...offer(staged.version), rolloutPercentage: staged.rolloutPercentage } }),
  };
}

/**
 * Every version among `rows` with its date and notes, newest first, or null
 * when there are none. Pure. A version's notes are the first its files carry.
 *
 * @example
 * const changelog = releaseChangelog(rows, { applicationId, channel: 'latest', platform: 'windows' }, new Date());
 */
export function releaseChangelog(rows: readonly ManifestRow[], target: ManifestTarget, issuedAt: Date): ReleaseChangelog | null {
  const versions = byVersion(rows);
  if (versions.length === 0) return null;
  return {
    type: 'rekey.release-changelog',
    v: RELEASE_DOCUMENT_VERSION,
    applicationId: target.applicationId,
    channel: target.channel,
    platform: target.platform,
    issuedAt: issuedAt.toISOString(),
    versions: versions.slice(0, CHANGELOG_MAX_VERSIONS).map(([version, files]) => ({
      version,
      releaseDate: firstReleased(files),
      notes: files.find((f) => f.notes !== null)?.notes ?? null,
    })),
  };
}

/** The bytes served for a document: it, `kid` and `sig`, as JSON. */
export function signedDocumentBody(document: ReleaseManifest | ReleaseChangelog, keys: LicenseFileSigningKeySet): string {
  return JSON.stringify(signDocument(document, keys));
}
