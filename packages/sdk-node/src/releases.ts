import { createHash, createPublicKey, verify } from 'node:crypto';
import { RekeyError } from '@rekey.dev/shared-types/error';
import type { Rekey, RekeyCallOptions } from './index.js';

export type ReleasePlatform = 'windows' | 'mac' | 'linux' | 'android';
export type ReleaseArch = 'x64' | 'arm64' | 'ia32' | 'armv7l' | 'universal';
export type ReleaseFormat = 'exe' | 'msi' | 'dmg' | 'zip' | 'pkg' | 'appimage' | 'deb' | 'rpm' | 'apk' | 'aab' | 'tar.gz' | 'other';

/** Which public document to read. */
export interface ReleaseManifestTarget {
  /** Default `latest`. */
  channel?: string;
  platform: ReleasePlatform;
}

interface SignedDocument {
  v: 1;
  /** The key set that signed it, from `GET /.well-known/license-file-keys.json`. */
  kid: string;
  applicationId: string;
  channel: string;
  platform: ReleasePlatform;
  /** When it was signed, RFC 3339. A served document can be up to five minutes old. */
  issuedAt: string;
  /** Both over the RFC 8785 encoding of the document without `sig`, base64url. */
  sig: { ed25519: string; mlDsa65: string };
}

/** One version a manifest offers. */
export interface ReleaseManifestVersion {
  version: string;
  releaseDate: string;
  /** An install offered this version and below this floor must update: the highest floor a published release at or below this version sets. Null: optional. */
  minimumVersion: string | null;
  /** `signature`: the operator's own `.sig` or `.asc` text for the file, when they registered one. Check it with the key your app embeds. */
  files: Array<{ arch: ReleaseArch; format: ReleaseFormat; fileName: string; size: number; sha512: string; signature?: string }>;
}

/** A version offered to part of the installs: those whose {@link rolloutBucket} is below `rolloutPercentage`. */
export interface ReleaseManifestRollout extends ReleaseManifestVersion {
  rolloutPercentage: number;
}

/** The top level of a manifest when no version is offered to every install. */
export interface ReleaseManifestNoFullRollout {
  version: null;
  releaseDate: null;
  minimumVersion: null;
  files: [];
}

/**
 * `latest.yml`: what a channel and platform offer. It holds no download link.
 * The top level is the newest version every install is offered, or
 * `version: null` with no files when no version is at 100. `rollout`, present
 * only during a staged rollout, is a newer version offered to part of the
 * installs; it is never at the top level. Pick between them with
 * {@link offeredRelease}.
 */
export type ReleaseManifest = SignedDocument &
  (ReleaseManifestVersion | ReleaseManifestNoFullRollout) & {
    type: 'rekey.release-manifest';
    rollout?: ReleaseManifestRollout;
  };

/** `changelog.yml`: the newest 100 published versions, newest first. */
export interface ReleaseChangelog extends SignedDocument {
  type: 'rekey.release-changelog';
  versions: Array<{ version: string; releaseDate: string; notes: string | null }>;
}

/** One key set from `GET /.well-known/license-file-keys.json`: raw public keys, base64url. */
export interface ReleaseSigningKeySet {
  kid: string;
  ed25519: string;
  mlDsa65: string;
}

/** The file a download request names. */
export interface ReleaseDownloadRequest {
  /** Default `latest`. */
  channel?: string;
  platform: ReleasePlatform;
  arch: ReleaseArch;
  /** Needed only when the version has several files for the architecture. */
  format?: ReleaseFormat;
  /** Default: the version this install is offered. A named version is served whatever its rollout. */
  version?: string;
  /** A stable id for this install, to place it in a staged rollout when no licence is sent. Without one the newest fully rolled out version is returned. */
  installId?: string;
}

/** The licence a download is requested for: the key and the fingerprint the machine activated with. */
export interface ReleaseDownloadLicense {
  licenseKey: string;
  machineFingerprint: string;
}

/** A signed-in end-user's access token, for an Application with account access on. */
export interface ReleaseDownloadAccount {
  userToken: string;
}

export interface ReleaseDownload {
  /** Where to GET the file. Send no Rekey header to it. */
  url: string;
  /** When `url` stops working. Null when it is the stored artefact URL, which Rekey does not presign. */
  expiresAt: string | null;
  fileName: string;
  /** As the API reports it. Check the file against the size in a verified manifest, which a compromised API host cannot change. */
  size: number;
  /** Base64 SHA-512 as the API reports it. Check the file against the `sha512` in a verified manifest instead. */
  sha512: string;
  /** The operator's own `.sig` or `.asc` text for the file, or null. Prefer the one in a verified manifest. */
  signature: string | null;
  version: string;
}

/**
 * Where an install falls in a staged rollout of one version, 0 to 99. The
 * install is offered the version when the bucket is below the version's
 * `rolloutPercentage`. It is the first four bytes, as a big-endian unsigned
 * integer, of SHA-256 over the application id, channel, platform, version and
 * install id joined by a line feed, modulo 100. `installId` is the machine
 * fingerprint when the app has one, else any random id it stores and keeps.
 *
 * @example
 * ```ts
 * const bucket = rolloutBucket({ applicationId, channel: 'latest', platform: 'windows' }, '1.5.0', installId);
 * const offered = bucket < 25;
 * ```
 */
export function rolloutBucket(
  target: { applicationId: string; channel: string; platform: ReleasePlatform },
  version: string,
  installId: string,
): number {
  const input = [target.applicationId, target.channel, target.platform, version, installId].join('\n');
  return createHash('sha256').update(input, 'utf8').digest().readUInt32BE(0) % 100;
}

/**
 * The version a verified manifest offers this install, or null when it
 * offers none: the staged version when the install is inside its rollout,
 * else the version every install is offered. Update only when its `version`
 * is above the installed one ({@link compareVersions}): after a rollout is
 * lowered, an install that already took the staged build is offered an older
 * version, which is not an update. Installed below its `minimumVersion`, the
 * update is mandatory.
 *
 * @example
 * ```ts
 * const offer = offeredRelease(manifest, installId);
 * if (offer && compareVersions(offer.version, installedVersion) > 0) show(`Version ${offer.version} is available.`);
 * ```
 */
export function offeredRelease(manifest: ReleaseManifest, installId: string): ReleaseManifestVersion | null {
  const staged = manifest.rollout;
  if (staged && rolloutBucket(manifest, staged.version, installId) < staged.rolloutPercentage) return staged;
  return manifest.version === null ? null : manifest;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC = /^\d+$/;

function compareNumeric(a: string, b: string): number {
  const [left, right] = [a.replace(/^0+/, ''), b.replace(/^0+/, '')];
  return Math.sign(left.length - right.length) || (left < right ? -1 : left > right ? 1 : 0);
}

function compareIdentifiers(a: string, b: string): number {
  const [aNumeric, bNumeric] = [NUMERIC.test(a), NUMERIC.test(b)];
  if (aNumeric && bNumeric) return compareNumeric(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Semantic version precedence, the order the server uses to pick the newest
 * release: negative when `a` is below `b`, 0 when they are equal, positive
 * when above. Build metadata is ignored, and numeric parts of any length
 * compare exactly. Throws on a string that is not a semantic version.
 *
 * @example
 * ```ts
 * compareVersions('1.10.0', '1.9.0'); // 1
 * compareVersions('1.10.0-beta.2', '1.10.0'); // -1
 * ```
 */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [SEMVER.exec(a), SEMVER.exec(b)];
  if (!left || !right) throw new TypeError(`Not a semantic version: ${left ? b : a}`);
  for (let part = 1; part <= 3; part++) {
    const order = compareNumeric(left[part]!, right[part]!);
    if (order !== 0) return order;
  }
  const [leftPre, rightPre] = [left[4], right[4]];
  if (leftPre === undefined || rightPre === undefined) return leftPre === rightPre ? 0 : leftPre === undefined ? 1 : -1;
  const [leftIds, rightIds] = [leftPre.split('.'), rightPre.split('.')];
  for (let i = 0; i < Math.min(leftIds.length, rightIds.length); i++) {
    const order = compareIdentifiers(leftIds[i]!, rightIds[i]!);
    if (order !== 0) return order;
  }
  return Math.sign(leftIds.length - rightIds.length);
}

/** RFC 8785 for the values a release document holds: strings, integers, null, arrays and objects. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  const members = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${members.join(',')}}`;
}

export function signatureHolds(bytes: Buffer, jwk: Record<string, string>, signature: unknown): boolean {
  if (typeof signature !== 'string') return false;
  try {
    // ML-DSA keys are a Node 24 format that the installed type definitions do not list yet.
    const key = createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0]);
    return verify(null, bytes, key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/**
 * Check a release manifest or changelog offline, against the public keys your
 * app embeds. True only when the document is version 1, its `kid` is one of
 * `publicKeys`, the signatures hold, and it is the `type` of document, for the
 * application, channel and platform, that `expected` names.
 *
 * `expected` is required because the keys are deployment-wide: a changelog,
 * or a manifest signed for another application or channel, carries a valid
 * signature too.
 *
 * `maxAgeSeconds` refuses a document signed longer ago than that, which
 * bounds how long a copy captured earlier (one still offering a build since
 * withdrawn) can be replayed. Allow for the five minutes a document may be
 * cached and for the device's clock: 3600 is a reasonable floor. Without it
 * the document's age is not checked.
 *
 * `profile: 'dual'` checks Ed25519 and ML-DSA-65 and needs Node 24 or newer;
 * on an older runtime it returns false. `'ed25519'` checks that one alone.
 *
 * @example
 * ```ts
 * const manifest = await rekey.releases.manifest(applicationId, { platform: 'windows' });
 * const trusted =
 *   manifest !== null &&
 *   verifyReleaseDocument(manifest, {
 *     publicKeys,
 *     profile: 'dual',
 *     expected: { type: 'rekey.release-manifest', applicationId, channel: 'latest', platform: 'windows' },
 *     maxAgeSeconds: 3600,
 *   });
 * ```
 */
export function verifyReleaseDocument(
  document: ReleaseManifest | ReleaseChangelog,
  check: {
    publicKeys: readonly ReleaseSigningKeySet[];
    profile: 'dual' | 'ed25519';
    expected: {
      type: (ReleaseManifest | ReleaseChangelog)['type'];
      applicationId: string;
      channel: string;
      platform: ReleasePlatform;
    };
    maxAgeSeconds?: number;
  },
): boolean {
  if (document.v !== 1) return false;
  const keySet = check.publicKeys.find((k) => k.kid === document.kid);
  if (!keySet) return false;

  const { sig, ...unsigned } = document;
  const bytes = Buffer.from(canonicalJson(unsigned), 'utf8');
  if (!signatureHolds(bytes, { kty: 'OKP', crv: 'Ed25519', x: keySet.ed25519 }, sig?.ed25519)) return false;
  if (
    check.profile === 'dual' &&
    !signatureHolds(bytes, { kty: 'AKP', alg: 'ML-DSA-65', pub: keySet.mlDsa65 }, sig?.mlDsa65)
  ) {
    return false;
  }
  // NaN for a missing or malformed `issuedAt`, which then fails the comparison.
  if (check.maxAgeSeconds !== undefined && !(Date.now() - Date.parse(document.issuedAt) <= check.maxAgeSeconds * 1000)) {
    return false;
  }
  return (
    document.type === check.expected.type &&
    document.applicationId === check.expected.applicationId &&
    document.channel === check.expected.channel &&
    document.platform === check.expected.platform
  );
}

/**
 * Releases as an app reads them: the public manifest and changelog, and a
 * download link for one file. Registering releases is an operator task, done
 * in the panel or through the tenant API.
 */
export class ReleasesClient {
  constructor(private readonly client: Rekey) {}

  private async document<T>(applicationId: string, target: ReleaseManifestTarget, file: string, options?: RekeyCallOptions): Promise<T | null> {
    const path =
      `/api/v1/releases/manifest/${encodeURIComponent(applicationId)}/` +
      `${encodeURIComponent(target.channel ?? 'latest')}/${target.platform}/${file}`;
    try {
      return await this.client.requestRaw<T>('GET', path, undefined, false, options);
    } catch (err) {
      if (err instanceof RekeyError && err.statusCode === 404) return null;
      throw err;
    }
  }

  /**
   * The manifest for a channel and platform, or null when there is none:
   * the newest version every install is offered (`version` null when none
   * is at 100) and, during a staged rollout, the newer version under
   * `rollout`. Sent with no key: the document is public. Verify it with
   * {@link verifyReleaseDocument} before trusting it, then read the version
   * this install is offered with {@link offeredRelease}.
   *
   * @example
   * ```ts
   * const manifest = await rekey.releases.manifest(applicationId, { platform: 'mac' });
   * const offer = manifest && offeredRelease(manifest, installId);
   * if (offer && compareVersions(offer.version, installedVersion) > 0) show(`Version ${offer.version} is out.`);
   * ```
   */
  manifest(applicationId: string, target: ReleaseManifestTarget, options?: RekeyCallOptions): Promise<ReleaseManifest | null> {
    return this.document<ReleaseManifest>(applicationId, target, 'latest.yml', options);
  }

  /**
   * The newest 100 published versions with their dates and notes, newest
   * first, or null when there is none. Public, like {@link manifest}.
   *
   * @example
   * ```ts
   * const changelog = await rekey.releases.changelog(applicationId, { platform: 'mac', channel: 'beta' });
   * for (const entry of changelog?.versions ?? []) show(`${entry.version}: ${entry.notes ?? ''}`);
   * ```
   */
  changelog(applicationId: string, target: ReleaseManifestTarget, options?: RekeyCallOptions): Promise<ReleaseChangelog | null> {
    return this.document<ReleaseChangelog>(applicationId, target, 'changelog.yml', options);
  }

  /**
   * Ask for a download link for one file. Pass `license` unless the
   * Application's download access is `PUBLIC`; a release with an entitlement
   * key always needs it. Name the version a verified manifest offered, and
   * check the bytes against that manifest's `size` and `sha512`: the ones in
   * this answer come from the same host as the link.
   *
   * @example
   * ```ts
   * const file = offer.files.find((f) => f.arch === 'x64' && f.format === 'exe')!;
   * const download = await rekey.releases.requestDownload(
   *   { platform: 'windows', arch: 'x64', format: 'exe', version: offer.version },
   *   { licenseKey, machineFingerprint },
   * );
   * const bytes = Buffer.from(await (await fetch(download.url)).arrayBuffer());
   * const intact = bytes.length === file.size && createHash('sha512').update(bytes).digest('base64') === file.sha512;
   * ```
   *
   * Pass `{ userToken }` instead of a licence to download as a signed-in
   * end-user, when the Application has account access on.
   *
   * @throws {RekeyError} `RELEASE_DOWNLOAD_LICENSE_REQUIRED` (no licence or
   * user token, and downloads are not public), `RELEASE_ACCOUNT_ACCESS_OFF`,
   * `RELEASE_LICENSE_REFUSED`, `RELEASE_NOT_FOUND`, or
   * `RELEASE_DOWNLOAD_FORMAT_REQUIRED` with `details.formats`.
   */
  requestDownload(
    request: ReleaseDownloadRequest,
    access?: ReleaseDownloadLicense | ReleaseDownloadAccount,
    options?: RekeyCallOptions,
  ): Promise<ReleaseDownload> {
    const headers =
      access &&
      ('userToken' in access
        ? { 'X-Rekey-User-Token': access.userToken }
        : { 'X-Rekey-License-Key': access.licenseKey, 'X-Rekey-Machine-Fingerprint': access.machineFingerprint });
    return this.client.send<ReleaseDownload>('POST', '/api/v1/releases/downloads', request, headers, options);
  }
}
