/**
 * `rekey.releases` against a fake API, and `verifyReleaseDocument` against the
 * shared release manifest vectors the API signs.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  Rekey,
  RekeyError,
  compareVersions,
  offeredRelease,
  rolloutBucket,
  verifyReleaseDocument,
  type ReleaseChangelog,
  type ReleaseManifest,
  type ReleaseSigningKeySet,
} from '../src/index.js';

const vectors = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared-types/test-vectors/release-manifest');
const read = <T>(name: string): T => JSON.parse(readFileSync(path.join(vectors, name), 'utf8')) as T;
const { keys } = read<{ keys: ReleaseSigningKeySet[] }>('keys.json');
const expected = { type: 'rekey.release-manifest', applicationId: 'app_vector', channel: 'latest', platform: 'windows' } as const;

function client(fetchImpl: typeof fetch): Rekey {
  return new Rekey({ apiUrl: 'https://api.example.com', secretKey: 'rp_live_token', fetch: fetchImpl });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('verifyReleaseDocument', () => {
  it.each(['valid', 'changelog', 'tampered', 'bad-ml-dsa-signature', 'rollout', 'staged-only'])('agrees with the %s vector under both profiles', (name) => {
    const vector = read<{ document: ReleaseManifest; expected: { dual: boolean; ed25519: boolean } }>(`${name}.json`);
    for (const profile of ['dual', 'ed25519'] as const) {
      const check = { publicKeys: keys, profile, expected: { ...expected, type: vector.document.type } };
      expect(verifyReleaseDocument(vector.document, check), profile).toBe(vector.expected[profile]);
    }
  });

  it('refuses a validly signed document for another application, channel or platform', () => {
    const { document } = read<{ document: ReleaseManifest }>('valid.json');
    const verifyFor = (over: Partial<typeof expected>) =>
      verifyReleaseDocument(document, { publicKeys: keys, profile: 'dual', expected: { ...expected, ...over } });
    expect(verifyFor({})).toBe(true);
    expect(verifyFor({ applicationId: 'app_other' })).toBe(false);
    expect(verifyFor({ channel: 'beta' })).toBe(false);
    expect(verifyFor({ platform: 'mac' })).toBe(false);
  });

  it('refuses a validly signed changelog where a manifest is expected, and the reverse', () => {
    const manifest = read<{ document: ReleaseManifest }>('valid.json').document;
    const changelog = read<{ document: ReleaseChangelog }>('changelog.json').document;
    const check = { publicKeys: keys, profile: 'dual' } as const;
    expect(verifyReleaseDocument(changelog, { ...check, expected: { ...expected, type: 'rekey.release-changelog' } })).toBe(true);
    expect(verifyReleaseDocument(changelog, { ...check, expected })).toBe(false);
    expect(verifyReleaseDocument(manifest, { ...check, expected: { ...expected, type: 'rekey.release-changelog' } })).toBe(false);
  });

  it('refuses a document older than the age the caller allows, and checks no age when none is given', () => {
    const { document } = read<{ document: ReleaseManifest }>('valid.json');
    const signed = Date.parse(document.issuedAt);
    const check = { publicKeys: keys, profile: 'dual', expected } as const;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(signed + 3_600_000);
      expect(verifyReleaseDocument(document, { ...check, maxAgeSeconds: 3600 })).toBe(true);
      vi.setSystemTime(signed + 3_601_000);
      expect(verifyReleaseDocument(document, { ...check, maxAgeSeconds: 3600 })).toBe(false);
      expect(verifyReleaseDocument(document, check)).toBe(true);
      // The date is inside the signed bytes, so it cannot be moved forward.
      const redated = { ...document, issuedAt: new Date(signed + 3_601_000).toISOString() };
      expect(verifyReleaseDocument(redated, { ...check, maxAgeSeconds: 3600 })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an unknown key set, type or version', () => {
    const { document } = read<{ document: ReleaseManifest }>('valid.json');
    const check = { publicKeys: keys, profile: 'ed25519', expected } as const;
    expect(verifyReleaseDocument(document, { ...check, publicKeys: [] })).toBe(false);
    expect(verifyReleaseDocument({ ...document, type: 'rekey.licence' } as never, check)).toBe(false);
    expect(verifyReleaseDocument({ ...document, v: 2 } as never, check)).toBe(false);
    expect(verifyReleaseDocument({ ...document, sig: undefined } as never, check)).toBe(false);
  });
});

describe('staged rollout', () => {
  const rollout = path.resolve(vectors, '../release-rollout');
  const readRollout = <T>(name: string): T => JSON.parse(readFileSync(path.join(rollout, name), 'utf8')) as T;

  it('puts every install in the bucket the shared vectors name', () => {
    const { cases } = readRollout<{
      cases: Array<{ applicationId: string; channel: string; platform: 'windows'; version: string; installId: string; bucket: number }>;
    }>('buckets.json');
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const { version, installId, bucket, ...target } of cases) {
      expect(rolloutBucket(target, version, installId), JSON.stringify({ target, version, installId })).toBe(bucket);
    }
  });

  it('offers each install the version the shared vectors name', () => {
    const { cases } = readRollout<{
      cases: Array<{ manifest: string; installId: string; installedVersion: string; offeredVersion: string | null; update: string; why: string }>;
    }>('offers.json');
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const { manifest, installId, installedVersion, offeredVersion, update, why } of cases) {
      const { document } = read<{ document: ReleaseManifest }>(manifest);
      const offer = offeredRelease(document, installId);
      expect(offer?.version ?? null, why).toBe(offeredVersion);
      const newer = offer !== null && compareVersions(offer.version, installedVersion) > 0;
      const floor = offer?.minimumVersion;
      const decided = !newer ? 'none' : floor && compareVersions(installedVersion, floor) < 0 ? 'mandatory' : 'optional';
      expect(decided, why).toBe(update);
    }
  });

  it('orders versions as the shared vectors do', () => {
    const { ascending, equal } = readRollout<{ ascending: string[]; equal: string[][] }>('version-order.json');
    for (let i = 1; i < ascending.length; i++) {
      expect(compareVersions(ascending[i - 1]!, ascending[i]!), `${ascending[i - 1]} < ${ascending[i]}`).toBe(-1);
      expect(compareVersions(ascending[i]!, ascending[i - 1]!)).toBe(1);
    }
    for (const [a, b] of equal) expect(compareVersions(a!, b!)).toBe(0);
    expect(() => compareVersions('1.0', '1.0.0')).toThrow(TypeError);
  });

  it('gives the floor of the version it offers, not the staged one, to an install outside the rollout', () => {
    const { document } = read<{ document: ReleaseManifest }>('rollout.json');
    expect(offeredRelease(document, 'install-0001')).toMatchObject({ version: '1.4.0', minimumVersion: '1.2.0' });
    expect(offeredRelease(document, 'install-0005')).toMatchObject({ version: '1.5.0', minimumVersion: '1.4.0', rolloutPercentage: 25 });
  });
});

describe('rekey.releases', () => {
  it('reads the manifest with no key, and answers null where there is none', async () => {
    const { document } = read<{ document: ReleaseManifest }>('valid.json');
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(document), { status: 200, headers: { 'content-type': 'text/yaml; charset=utf-8' } }))
      .mockResolvedValueOnce(jsonResponse(404, { success: false, error: { code: 'RELEASE_MANIFEST_NOT_FOUND', message: 'm', fix: 'f' } }))
      .mockResolvedValueOnce(jsonResponse(500, { success: false, error: { code: 'INTERNAL_ERROR', message: 'm', fix: 'f' } }));
    const rekey = client(fetchSpy as unknown as typeof fetch);

    expect(await rekey.releases.manifest('app_vector', { platform: 'windows' })).toEqual(document);
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/releases/manifest/app_vector/latest/windows/latest.yml');
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();

    expect(await rekey.releases.changelog('app_vector', { platform: 'mac', channel: 'beta' })).toBeNull();
    expect((fetchSpy.mock.calls[1]! as [string])[0]).toBe('https://api.example.com/api/v1/releases/manifest/app_vector/beta/mac/changelog.yml');
    await expect(rekey.releases.manifest('app_vector', { platform: 'windows' })).rejects.toBeInstanceOf(RekeyError);
  });

  it('requests a download with the licence headers only when a licence is given', async () => {
    const grant = { url: 'https://dl.example.com/App.exe', expiresAt: null, fileName: 'App.exe', size: 9, sha512: 'x', version: '1.4.0' };
    const fetchSpy = vi.fn().mockImplementation(async () => jsonResponse(200, { success: true, data: grant }));
    const rekey = client(fetchSpy as unknown as typeof fetch);

    expect(await rekey.releases.requestDownload({ platform: 'windows', arch: 'x64' })).toEqual(grant);
    await rekey.releases.requestDownload({ platform: 'windows', arch: 'x64', version: '1.4.0' }, { licenseKey: 'key', machineFingerprint: 'fp' });

    const [url, keyOnly] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/v1/releases/downloads');
    expect(keyOnly.method).toBe('POST');
    expect(JSON.parse(keyOnly.body as string)).toEqual({ platform: 'windows', arch: 'x64' });
    expect(Object.keys(keyOnly.headers as object).some((h) => h.toLowerCase().startsWith('x-rekey-license'))).toBe(false);
    const licensed = (fetchSpy.mock.calls[1]! as [string, RequestInit])[1].headers as Record<string, string>;
    expect(licensed).toMatchObject({ 'X-Rekey-License-Key': 'key', 'X-Rekey-Machine-Fingerprint': 'fp' });

    await rekey.releases.requestDownload({ platform: 'windows', arch: 'x64' }, { userToken: 'jwt' });
    const account = (fetchSpy.mock.calls[2]! as [string, RequestInit])[1].headers as Record<string, string>;
    expect(account).toMatchObject({ 'X-Rekey-User-Token': 'jwt' });
    expect(Object.keys(account).some((h) => h.toLowerCase().startsWith('x-rekey-license'))).toBe(false);
  });
});
