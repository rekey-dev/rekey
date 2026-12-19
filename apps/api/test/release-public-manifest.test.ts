/**
 * The public update manifest and changelog: read with no key, signed so an
 * app can check them offline, and holding nothing that leads to an installer.
 */

import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { buildApp } from '../src/app.js';
import { canonicalJson } from '../src/lib/canonical-json.js';
import { __useRedisForTests } from '../src/lib/dashboard-cache.js';
import { prisma } from '../src/lib/prisma.js';
import { verifyLicenseFile, type LicenseFilePublicKeySet } from '../src/lib/license-file.js';
import { releaseChangelog, releaseManifest, type ManifestRow } from '../src/modules/releases/release-manifest.js';
import { manifestRateLimitKey } from '../src/modules/releases/releases.manifest.routes.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512 } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

type Signed = Record<string, unknown> & { kid: string; sig: { ed25519: string; mlDsa65: string } };

/** What a client does: both signatures over the RFC 8785 bytes of the document without `sig`. */
function signaturesHold(document: Signed, keys: readonly LicenseFilePublicKeySet[]): { ed25519: boolean; mlDsa65: boolean } {
  const keySet = keys.find((k) => k.kid === document.kid)!;
  const { sig, ...unsigned } = document;
  const bytes = Buffer.from(canonicalJson(unsigned as Parameters<typeof canonicalJson>[0]), 'utf8');
  const ed25519 = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keySet.ed25519 }, format: 'jwk' });
  const mlDsa65 = createPublicKey({ key: { kty: 'AKP', alg: 'ML-DSA-65', pub: keySet.mlDsa65 }, format: 'jwk' });
  return {
    ed25519: verify(null, bytes, ed25519, Buffer.from(sig.ed25519, 'base64url')),
    mlDsa65: verify(null, bytes, mlDsa65, Buffer.from(sig.mlDsa65, 'base64url')),
  };
}

const build = (version: string, file: string, over: Record<string, unknown> = {}) => ({
  platform: 'mac',
  arch: 'arm64',
  version,
  artifactUrl: `https://private-bucket.example.com/builds/${file}`,
  sha512: sha512(file),
  size: 11,
  ...over,
});

describe('public release manifest', () => {
  let app: FastifyInstance;
  const { workspace, register, patchRelease, publicDocument } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function publishedKeys(): Promise<LicenseFilePublicKeySet[]> {
    const res = await app.inject({ method: 'GET', url: '/.well-known/license-file-keys.json' });
    return (res.json() as { keys: LicenseFilePublicKeySet[] }).keys;
  }

  it('names the newest published version and its files, with no key and no download link', async () => {
    const w = await workspace('man-shape');
    await register(w, build('1.3.0', 'App-1.3.0-arm64.zip', { releaseDate: '2026-11-01T08:00:00.000Z' }));
    await register(w, build('1.4.0', 'App 1.4.0-arm64.zip', { releaseDate: '2026-12-02T08:00:00.000Z', minimumVersion: '1.2.0' }));
    await register(w, build('1.4.0', 'App-1.4.0-arm64.dmg', { releaseDate: '2026-12-01T08:00:00.000Z', minimumVersion: '1.3.0', size: 12 }));
    await register(w, build('1.4.0', 'App-1.4.0-x64.zip', { arch: 'x64', releaseDate: '2026-12-01T09:00:00.000Z' }));
    await register(w, build('9.0.0', 'App-Setup-9.0.0.exe', { platform: 'windows', arch: 'x64' }));
    await register(w, build('9.9.0-beta.1', 'App-9.9.0-beta.1.zip', { channel: 'beta' }));

    const res = await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.headers['content-type']).toBe('text/yaml; charset=utf-8');
    expect(res.body).not.toContain('private-bucket.example.com');
    expect(res.body).not.toContain('https://');

    const manifest = load(res.body) as Signed;
    const { kid, sig, issuedAt, ...document } = manifest;
    expect(Math.abs(Date.now() - Date.parse(issuedAt as string))).toBeLessThan(60_000);
    expect(issuedAt).toBe(new Date(issuedAt as string).toISOString());
    expect(document).toEqual({
      type: 'rekey.release-manifest',
      v: 1,
      applicationId: w.applicationId,
      channel: 'latest',
      platform: 'mac',
      version: '1.4.0',
      releaseDate: '2026-12-01T08:00:00.000Z',
      minimumVersion: '1.3.0',
      files: [
        { arch: 'arm64', format: 'dmg', fileName: 'App-1.4.0-arm64.dmg', size: 12, sha512: sha512('App-1.4.0-arm64.dmg') },
        { arch: 'arm64', format: 'zip', fileName: 'App 1.4.0-arm64.zip', size: 11, sha512: sha512('App 1.4.0-arm64.zip') },
        { arch: 'x64', format: 'zip', fileName: 'App-1.4.0-x64.zip', size: 11, sha512: sha512('App-1.4.0-x64.zip') },
      ],
    });
    expect(Object.keys(sig).sort()).toEqual(['ed25519', 'mlDsa65']);
    expect(kid).toBe((await publishedKeys())[0]!.kid);

    const beta = await publicDocument(w.applicationId, 'beta', 'mac', 'latest.yml');
    expect((load(beta.body) as Signed).version).toBe('9.9.0-beta.1');
  });

  it('keeps a minimum version after a newer release ships without one, until its release is withdrawn', async () => {
    const w = await workspace('man-floor');
    const floored = (await register(w, build('1.5.0', 'App-1.5.0.zip', { minimumVersion: '1.2.0' }))).json().data as { id: string };
    await register(w, build('1.5.1', 'App-1.5.1.zip', { minimumVersion: '1.1.0' }));
    await register(w, build('1.6.0', 'App-1.6.0.zip'));
    await register(w, build('1.7.0', 'App-1.7.0.zip', { minimumVersion: '1.7.0', entitlementKey: 'pro' }));
    const read = async () => load((await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml')).body) as Signed;

    expect(await read()).toMatchObject({ version: '1.6.0', minimumVersion: '1.2.0' });
    await patchRelease(w, floored.id, { status: 'WITHDRAWN' });
    expect(await read()).toMatchObject({ version: '1.6.0', minimumVersion: '1.1.0' });
  });

  it('is signed by the deployment key set, and neither document passes for the other or for a licence file', async () => {
    const w = await workspace('man-signed');
    await register(w, build('2.0.0', 'App-2.0.0.zip', { notes: 'Line one.\nLine "two" with a € sign.' }));
    const keys = await publishedKeys();
    const manifest = load((await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml')).body) as Signed;
    const changelog = load((await publicDocument(w.applicationId, 'latest', 'mac', 'changelog.yml')).body) as Signed;

    expect(signaturesHold(manifest, keys)).toEqual({ ed25519: true, mlDsa65: true });
    expect(signaturesHold(changelog, keys)).toEqual({ ed25519: true, mlDsa65: true });
    expect(signaturesHold({ ...manifest, version: '2.0.1' }, keys)).toEqual({ ed25519: false, mlDsa65: false });
    expect(signaturesHold({ ...manifest, applicationId: 'another-application' }, keys)).toEqual({ ed25519: false, mlDsa65: false });
    expect(signaturesHold({ ...changelog, sig: manifest.sig }, keys)).toEqual({ ed25519: false, mlDsa65: false });
    expect(manifest.type).not.toBe(changelog.type);

    // What keeps either from passing as a licence file: the signatures would hold, the licence claims are not there.
    for (const document of [manifest, changelog]) {
      expect(document.type).toMatch(/^rekey\.release-/);
      expect(document).not.toHaveProperty('fingerprint');
      expect(document).not.toHaveProperty('leaseUntil');
      const asLicenceFile = verifyLicenseFile(document, { profile: 'dual', publicKeys: keys, fingerprint: 'sha256:any', now: new Date() });
      expect(asLicenceFile).toEqual({ ok: false, code: 'LICENSE_FILE_WRONG_FINGERPRINT' });
    }
  });

  it('lists every published version in the changelog, newest version first', async () => {
    const w = await workspace('man-changelog');
    await register(w, build('1.0.0', 'App-1.0.0.zip', { releaseDate: '2026-10-01T00:00:00.000Z', notes: 'First.' }));
    await register(w, build('1.10.0', 'App-1.10.0.zip', { releaseDate: '2026-11-01T00:00:00.000Z' }));
    await register(w, build('1.10.0', 'App-1.10.0.dmg', { releaseDate: '2026-11-02T00:00:00.000Z', notes: 'Tenth.' }));
    await register(w, build('1.9.1', 'App-1.9.1.zip', { releaseDate: '2026-12-01T00:00:00.000Z', notes: 'A late patch to the old line.' }));

    const res = await publicDocument(w.applicationId, 'latest', 'mac', 'changelog.yml');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const { kid: _kid, sig: _sig, issuedAt: _issuedAt, ...document } = load(res.body) as Signed;
    expect(document).toEqual({
      type: 'rekey.release-changelog',
      v: 1,
      applicationId: w.applicationId,
      channel: 'latest',
      platform: 'mac',
      versions: [
        { version: '1.10.0', releaseDate: '2026-11-01T00:00:00.000Z', notes: 'Tenth.' },
        { version: '1.9.1', releaseDate: '2026-12-01T00:00:00.000Z', notes: 'A late patch to the old line.' },
        { version: '1.0.0', releaseDate: '2026-10-01T00:00:00.000Z', notes: 'First.' },
      ],
    });
  });

  it('leaves out drafts, withdrawn releases and builds behind an entitlement key', async () => {
    const w = await workspace('man-hidden');
    await register(w, build('1.0.0', 'App-1.0.0.zip', { notes: 'Public.' }));
    // A key no signature can spell by chance: base64 has no dot.
    await register(w, build('2.0.0', 'App-2.0.0.zip', { entitlementKey: 'pro.tier', notes: 'Pro only.' }));
    await register(w, build('3.0.0', 'App-3.0.0.zip', { status: 'DRAFT', notes: 'Not yet.' }));
    const pulled = (await register(w, build('4.0.0', 'App-4.0.0.zip', { notes: 'Pulled.' }))).json().data as { id: string };
    await patchRelease(w, pulled.id, { status: 'WITHDRAWN' });

    const manifest = await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml');
    expect((load(manifest.body) as Signed).version).toBe('1.0.0');
    const changelog = await publicDocument(w.applicationId, 'latest', 'mac', 'changelog.yml');
    expect((load(changelog.body) as { versions: Array<{ version: string }> }).versions.map((v) => v.version)).toEqual(['1.0.0']);
    for (const body of [manifest.body, changelog.body]) {
      for (const hidden of ['2.0.0', '3.0.0', '4.0.0', 'Pro only.', 'Not yet.', 'Pulled.', 'pro.tier']) expect(body).not.toContain(hidden);
    }
  });

  it('gives one answer for every address with nothing to serve', async () => {
    const w = await workspace('man-missing');
    await register(w, build('1.0.0', 'App-1.0.0.zip'));
    const gatedOnly = await workspace('man-missing-gated');
    await register(gatedOnly, build('1.0.0', 'App-1.0.0.zip', { entitlementKey: 'pro' }));
    const billingOff = await workspace('man-missing-billing');
    await register(billingOff, build('1.0.0', 'App-1.0.0.zip'));
    const { billingConfig } = await prisma.application.findUniqueOrThrow({ where: { id: billingOff.applicationId } });
    await prisma.application.update({
      where: { id: billingOff.applicationId },
      data: { billingConfig: { ...(billingConfig as Record<string, unknown>), enabled: false } },
    });
    const disabled = await workspace('man-missing-disabled');
    await register(disabled, build('1.0.0', 'App-1.0.0.zip'));
    await prisma.application.update({ where: { id: disabled.applicationId }, data: { disabledAt: new Date() } });

    const misses = await Promise.all([
      publicDocument('cl0000000000000000000000x', 'latest', 'mac', 'latest.yml'),
      publicDocument(billingOff.applicationId, 'latest', 'mac', 'latest.yml'),
      publicDocument(disabled.applicationId, 'latest', 'mac', 'latest.yml'),
      publicDocument(gatedOnly.applicationId, 'latest', 'mac', 'latest.yml'),
      publicDocument(w.applicationId, 'nightly', 'mac', 'latest.yml'),
      publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml'),
      publicDocument(w.applicationId, 'latest', 'plan9', 'latest.yml'),
      publicDocument(w.applicationId, 'LATEST', 'mac', 'latest.yml'),
      publicDocument(w.applicationId, 'latest', 'mac', 'latest-mac.yml'),
      publicDocument(w.applicationId, 'latest', 'mac', 'changelog.json'),
      publicDocument(billingOff.applicationId, 'latest', 'mac', 'changelog.yml'),
    ]);
    const strip = (body: string) => JSON.stringify({ ...JSON.parse(body), requestId: undefined, error: { ...JSON.parse(body).error, requestId: undefined } });
    for (const miss of misses) {
      expect(miss.statusCode, miss.body).toBe(404);
      expect(miss.json().error.code).toBe('RELEASE_MANIFEST_NOT_FOUND');
      expect(strip(miss.body)).toBe(strip(misses[0]!.body));
    }
    expect((await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml')).statusCode).toBe(200);
  });

  it('counts requests per address, whatever application they name', () => {
    const req = (ip: string, applicationId: string) => ({ ip, params: { applicationId } }) as unknown as FastifyRequest;
    expect(manifestRateLimitKey(req('203.0.113.9', 'app1'))).toBe(manifestRateLimitKey(req('203.0.113.9', 'app2')));
    expect(manifestRateLimitKey(req('203.0.113.9', 'app1'))).not.toBe(manifestRateLimitKey(req('198.51.100.7', 'app1')));
  });

  it('refuses the sixty-first request in a minute from one address', async () => {
    const w = await workspace('man-limit');
    await register(w, build('1.0.0', 'App-1.0.0.zip'));
    process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = '1';
    let enforced: FastifyInstance;
    try {
      enforced = await buildApp({ logger: false });
      await enforced.ready();
    } finally {
      delete process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
    }
    try {
      const url = `/api/v1/releases/manifest/${w.applicationId}/latest/mac/latest.yml`;
      const read = () => enforced.inject({ method: 'GET', url, remoteAddress: '203.0.113.50' });
      const codes: number[] = [];
      for (let i = 0; i < 61; i++) codes.push((await read()).statusCode);
      expect(codes.slice(0, 60).every((code) => code === 200)).toBe(true);
      expect(codes[60]).toBe(429);
      const elsewhere = await enforced.inject({ method: 'GET', url, remoteAddress: '203.0.113.51' });
      expect(elsewhere.statusCode).toBe(200);
    } finally {
      await enforced.close();
    }
  });

  describe('through the cache', () => {
    let redis: Redis;

    beforeAll(async () => {
      redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: 1 });
      __useRedisForTests(redis);
    });

    afterAll(async () => {
      __useRedisForTests(undefined);
      await redis.quit();
    });

    it('shows a withdrawal at once and stores nothing for an address with no release', async () => {
      const w = await workspace('man-cache');
      const first = (await register(w, build('1.0.0', 'App-1.0.0.zip'))).json().data as { id: string };
      const read = () => publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml');

      const cold = await read();
      const warm = await read();
      expect(cold.statusCode).toBe(200);
      // ML-DSA signatures are randomised, so the same bytes twice means the second read was the stored document.
      expect(warm.body).toBe(cold.body);

      await register(w, build('1.1.0', 'App-1.1.0.zip'));
      expect((load((await read()).body) as Signed).version).toBe('1.1.0');
      await patchRelease(w, first.id, { status: 'WITHDRAWN' });
      const changelog = await publicDocument(w.applicationId, 'latest', 'mac', 'changelog.yml');
      expect((load(changelog.body) as { versions: unknown[] }).versions).toHaveLength(1);

      expect((await publicDocument(w.applicationId, 'nosuchchannel', 'mac', 'latest.yml')).statusCode).toBe(404);
      expect((await publicDocument('cl0000000000000000000000y', 'latest', 'mac', 'latest.yml')).statusCode).toBe(404);
      const stored = await redis.keys('rk:rel:manifest:*');
      expect(stored.some((key) => key.includes('nosuchchannel') || key.includes('cl0000000000000000000000y'))).toBe(false);
      expect(stored.some((key) => key.endsWith(`${w.applicationId}:latest:mac`))).toBe(true);
    });

    it('shows a rollout change on the next read of a stored manifest', async () => {
      const w = await workspace('man-cache-rollout');
      await register(w, build('1.0.0', 'App-1.0.0.zip'));
      const newer = (await register(w, build('2.0.0', 'App-2.0.0.zip'))).json().data as { id: string };
      const read = async () => (await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml')).body;
      const cold = await read();
      expect(await read()).toBe(cold);
      expect((load(cold) as Signed).version).toBe('2.0.0');

      expect((await patchRelease(w, newer.id, { rolloutPercentage: 20 })).statusCode).toBe(200);
      const lowered = load(await read()) as Signed;
      expect(lowered.version).toBe('1.0.0');
      expect(lowered.rollout).toMatchObject({ version: '2.0.0', rolloutPercentage: 20 });
    });

    it('stops serving a stored document the moment the application is disabled or its billing is turned off', async () => {
      const w = await workspace('man-cache-off');
      await register(w, build('1.0.0', 'App-1.0.0.zip'));
      const codes = async () =>
        Promise.all(['latest.yml', 'changelog.yml'].map(async (file) => (await publicDocument(w.applicationId, 'latest', 'mac', file)).statusCode));
      expect(await codes()).toEqual([200, 200]);

      await prisma.application.update({ where: { id: w.applicationId }, data: { disabledAt: new Date() } });
      expect(await codes()).toEqual([404, 404]);
      await prisma.application.update({ where: { id: w.applicationId }, data: { disabledAt: null } });
      expect(await codes()).toEqual([200, 200]);

      const { billingConfig } = await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } });
      await prisma.application.update({
        where: { id: w.applicationId },
        data: { billingConfig: { ...(billingConfig as Record<string, unknown>), enabled: false } },
      });
      expect(await codes()).toEqual([404, 404]);
    });

    it('answers many readers of an address with no release without making any of them wait', async () => {
      const w = await workspace('man-cache-misses');
      const started = Date.now();
      const misses = await Promise.all(
        Array.from({ length: 8 }, () => publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml')),
      );
      expect(misses.map((miss) => miss.statusCode)).toEqual(Array.from({ length: 8 }, () => 404));
      // A reader that waited on another's miss took 2.5 seconds.
      expect(Date.now() - started).toBeLessThan(1_500);
    });
  });
});

describe('release manifest documents', () => {
  const target = { applicationId: 'app_1', channel: 'latest', platform: 'linux' };
  const row = (over: Partial<ManifestRow>): ManifestRow => ({
    version: '1.0.0',
    arch: 'x64',
    format: 'appimage',
    artifactUrl: 'https://dl.example.com/App-1.0.0.AppImage',
    size: 5n,
    sha512: sha512('x'),
    releaseDate: new Date('2026-12-01T00:00:00.000Z'),
    notes: null,
    minimumVersion: null,
    rolloutPercentage: 100,
    signature: null,
    ...over,
  });

  it('are the same whatever order the rows arrive in, and absent when there are none', () => {
    const rows = [
      row({}),
      row({ version: '1.10.0', format: 'deb', artifactUrl: 'https://dl.example.com/app_1.10.0.deb', notes: 'Deb.' }),
      row({ version: '1.10.0', arch: 'arm64', artifactUrl: 'https://dl.example.com/App-1.10.0-arm64.AppImage' }),
      row({ version: '1.9.0' }),
    ];
    const reversed = [...rows].reverse();
    const at = new Date('2026-12-13T10:00:00.000Z');
    expect(releaseManifest(reversed, target, at)).toEqual(releaseManifest(rows, target, at));
    expect(releaseChangelog(reversed, target, at)).toEqual(releaseChangelog(rows, target, at));
    expect(releaseManifest(rows, target, at)).toMatchObject({
      version: '1.10.0',
      issuedAt: '2026-12-13T10:00:00.000Z',
      files: [{ arch: 'arm64' }, { arch: 'x64' }],
    });
    expect(releaseChangelog(rows, target, at)).toMatchObject({ issuedAt: '2026-12-13T10:00:00.000Z' });
    expect(releaseManifest([], target, at)).toBeNull();
    expect(releaseChangelog([], target, at)).toBeNull();
  });
});

describe('release manifest test vectors', () => {
  const dir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../packages/shared-types/test-vectors/release-manifest',
  );
  const read = <T>(name: string): T => JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as T;
  const { keys } = read<{ keys: LicenseFilePublicKeySet[] }>('keys.json');

  it.each(['valid', 'changelog', 'tampered', 'bad-ml-dsa-signature', 'rollout', 'staged-only'])('%s', (name) => {
    const vector = read<{ document: Signed; expected: { dual: boolean; ed25519: boolean } }>(`${name}.json`);
    const held = signaturesHold(vector.document, keys);
    expect({ dual: held.ed25519 && held.mlDsa65, ed25519: held.ed25519 }).toEqual(vector.expected);
  });

  it('signs the RFC 8785 bytes recorded in canonical.json', () => {
    const { document, signedBytes } = read<{ document: Signed; signedBytes: string }>('canonical.json');
    const { sig: _sig, ...unsigned } = document;
    expect(canonicalJson(unsigned as Parameters<typeof canonicalJson>[0])).toBe(signedBytes);
  });
});
