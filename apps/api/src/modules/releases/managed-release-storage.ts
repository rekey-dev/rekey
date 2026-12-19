/**
 * The deployment's managed release storage, read from `RELEASE_STORAGE_*`.
 * Off unless configured. Installers go to a private bucket; the signed
 * manifests, when a second bucket is set, to a public one.
 */

import { env } from '../../config/env.js';

export interface ManagedReleaseStorage {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Null: manifests are not mirrored. */
  manifests: { bucket: string; publicUrl: string } | null;
  maxFileBytes: number;
  maxApplicationBytes: number;
}

export interface ManagedReleaseStorageEnv {
  RELEASE_STORAGE_S3_ENDPOINT?: string | undefined;
  RELEASE_STORAGE_S3_BUCKET?: string | undefined;
  RELEASE_STORAGE_S3_REGION?: string | undefined;
  RELEASE_STORAGE_S3_ACCESS_KEY_ID?: string | undefined;
  RELEASE_STORAGE_S3_SECRET_ACCESS_KEY?: string | undefined;
  RELEASE_STORAGE_MANIFEST_BUCKET?: string | undefined;
  RELEASE_STORAGE_MANIFEST_PUBLIC_URL?: string | undefined;
  RELEASE_STORAGE_MAX_FILE_BYTES: number;
  RELEASE_STORAGE_MAX_APPLICATION_BYTES: number;
}

const REQUIRED = [
  'RELEASE_STORAGE_S3_ENDPOINT',
  'RELEASE_STORAGE_S3_BUCKET',
  'RELEASE_STORAGE_S3_ACCESS_KEY_ID',
  'RELEASE_STORAGE_S3_SECRET_ACCESS_KEY',
] as const;
const MANIFEST = ['RELEASE_STORAGE_MANIFEST_BUCKET', 'RELEASE_STORAGE_MANIFEST_PUBLIC_URL'] as const;

const list = (names: readonly string[]) => `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'}`;

/**
 * Null when managed storage is off; throws when it is half on, so a missing
 * key stops the boot instead of failing the first upload.
 *
 * @example
 * const storage = resolveManagedReleaseStorage(env);
 */
export function resolveManagedReleaseStorage(source: ManagedReleaseStorageEnv): ManagedReleaseStorage | null {
  const present = REQUIRED.filter((key) => Boolean(source[key]));
  const manifestPresent = MANIFEST.filter((key) => Boolean(source[key]));
  if (present.length === 0 && manifestPresent.length === 0) return null;

  const missing = REQUIRED.filter((key) => !source[key]);
  if (missing.length > 0) {
    throw new Error(
      `Managed release storage is partly configured: ${list([...present, ...manifestPresent])} set but ` +
        `${list(missing)} not. Set RELEASE_STORAGE_S3_ENDPOINT, RELEASE_STORAGE_S3_BUCKET, ` +
        'RELEASE_STORAGE_S3_ACCESS_KEY_ID and RELEASE_STORAGE_S3_SECRET_ACCESS_KEY together, or none of the ' +
        'RELEASE_STORAGE_* settings to leave managed storage off.',
    );
  }
  if (manifestPresent.length === 1) {
    throw new Error(
      `The release manifest mirror is partly configured: ${manifestPresent[0]} is set but ` +
        `${MANIFEST.find((key) => key !== manifestPresent[0])} is not. Set both, or neither.`,
    );
  }
  if (source.RELEASE_STORAGE_MANIFEST_BUCKET === source.RELEASE_STORAGE_S3_BUCKET) {
    throw new Error(
      'RELEASE_STORAGE_MANIFEST_BUCKET is the same bucket as RELEASE_STORAGE_S3_BUCKET. The manifest bucket is ' +
        'public, so installers in it would be public too. Use a second bucket for manifests.',
    );
  }

  return {
    endpoint: source.RELEASE_STORAGE_S3_ENDPOINT!.replace(/\/+$/, ''),
    bucket: source.RELEASE_STORAGE_S3_BUCKET!,
    region: source.RELEASE_STORAGE_S3_REGION || 'auto',
    accessKeyId: source.RELEASE_STORAGE_S3_ACCESS_KEY_ID!,
    secretAccessKey: source.RELEASE_STORAGE_S3_SECRET_ACCESS_KEY!,
    manifests:
      manifestPresent.length === 2
        ? {
            bucket: source.RELEASE_STORAGE_MANIFEST_BUCKET!,
            publicUrl: source.RELEASE_STORAGE_MANIFEST_PUBLIC_URL!.replace(/\/+$/, ''),
          }
        : null,
    maxFileBytes: source.RELEASE_STORAGE_MAX_FILE_BYTES,
    maxApplicationBytes: source.RELEASE_STORAGE_MAX_APPLICATION_BYTES,
  };
}

let resolved: ManagedReleaseStorage | null | undefined;

/** The deployment's managed storage, or null when it is off. Throws on a partial configuration. */
export function managedReleaseStorage(): ManagedReleaseStorage | null {
  if (resolved === undefined) resolved = resolveManagedReleaseStorage(env);
  return resolved;
}

/** Test seam: point managed storage at a test bucket, or `undefined` to read the environment again. */
export function __useManagedReleaseStorageForTests(storage: ManagedReleaseStorage | null | undefined): void {
  resolved = storage;
}

/** The largest upload accepted, whichever bucket it goes to: it also bounds the read that checks the hash. */
export function maxReleaseFileBytes(): number {
  return managedReleaseStorage()?.maxFileBytes ?? env.RELEASE_STORAGE_MAX_FILE_BYTES;
}
