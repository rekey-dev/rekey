/** The `RELEASE_STORAGE_*` settings are taken as a set: all of them, or none. */

import { describe, expect, it } from 'vitest';
import { resolveManagedReleaseStorage } from '../src/modules/releases/managed-release-storage.js';

const LIMITS = { RELEASE_STORAGE_MAX_FILE_BYTES: 2000, RELEASE_STORAGE_MAX_APPLICATION_BYTES: 5000 };
const INSTALLERS = {
  ...LIMITS,
  RELEASE_STORAGE_S3_ENDPOINT: 'https://storage.example.com/',
  RELEASE_STORAGE_S3_BUCKET: 'installers',
  RELEASE_STORAGE_S3_ACCESS_KEY_ID: 'key-id',
  RELEASE_STORAGE_S3_SECRET_ACCESS_KEY: 'key-secret',
};
const MANIFESTS = {
  RELEASE_STORAGE_MANIFEST_BUCKET: 'manifests',
  RELEASE_STORAGE_MANIFEST_PUBLIC_URL: 'https://updates.example.com/',
};

describe('managed release storage settings', () => {
  it('is off when nothing is set', () => {
    expect(resolveManagedReleaseStorage(LIMITS)).toBeNull();
  });

  it('reads the installer bucket alone, with the region defaulting to auto and no manifest mirror', () => {
    expect(resolveManagedReleaseStorage(INSTALLERS)).toEqual({
      endpoint: 'https://storage.example.com',
      bucket: 'installers',
      region: 'auto',
      accessKeyId: 'key-id',
      secretAccessKey: 'key-secret',
      manifests: null,
      maxFileBytes: 2000,
      maxApplicationBytes: 5000,
    });
  });

  it('reads the manifest bucket and its public address', () => {
    expect(resolveManagedReleaseStorage({ ...INSTALLERS, ...MANIFESTS, RELEASE_STORAGE_S3_REGION: 'eu-west-1' })).toMatchObject({
      region: 'eu-west-1',
      manifests: { bucket: 'manifests', publicUrl: 'https://updates.example.com' },
    });
  });

  it('refuses a partial set and names what is missing', () => {
    const { RELEASE_STORAGE_S3_SECRET_ACCESS_KEY: _secret, ...withoutSecret } = INSTALLERS;
    expect(() => resolveManagedReleaseStorage(withoutSecret)).toThrow(/RELEASE_STORAGE_S3_SECRET_ACCESS_KEY is not/);
    expect(() => resolveManagedReleaseStorage({ ...LIMITS, ...MANIFESTS })).toThrow(/partly configured/);
    expect(() => resolveManagedReleaseStorage({ ...INSTALLERS, RELEASE_STORAGE_MANIFEST_BUCKET: 'manifests' })).toThrow(
      /RELEASE_STORAGE_MANIFEST_PUBLIC_URL is not/,
    );
  });

  it('refuses one bucket for installers and manifests, which would make the installers public', () => {
    expect(() => resolveManagedReleaseStorage({ ...INSTALLERS, ...MANIFESTS, RELEASE_STORAGE_MANIFEST_BUCKET: 'installers' })).toThrow(
      /same bucket/,
    );
  });

  it('never puts the secret in the refusal', () => {
    const { RELEASE_STORAGE_S3_BUCKET: _bucket, ...withoutBucket } = INSTALLERS;
    try {
      resolveManagedReleaseStorage(withoutBucket);
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('key-secret');
    }
  });
});
