/**
 * Staged rollout: a published version offered to a percentage of installs.
 * The public manifest names both the version everyone gets and the staged
 * one; the feed and the download request pick for a machine they know.
 */

import { createPublicKey, verify } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { canonicalJson } from '../src/lib/canonical-json.js';
import { offeredVersion, rolloutBucket, versionRollouts } from '../src/modules/releases/release-rollout.js';
import { compareVersions } from '../src/modules/releases/release-version-order.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser } from './organization-fixtures.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const vectors = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/shared-types/test-vectors');
const readVector = <T>(name: string): T => JSON.parse(readFileSync(path.join(vectors, name), 'utf8')) as T;

const build = (version: string, over: Record<string, unknown> = {}) => ({
  platform: 'windows',
  arch: 'x64',
  version,
  artifactUrl: `https://dl.example.com/App-Setup-${version}.exe`,
  sha512: sha512(`exe-${version}`),
  size: 21,
  ...over,
});
const WINDOWS = { channel: 'latest', platform: 'windows', arch: 'x64' };

interface Offer {
  version: string | null;
  minimumVersion: string | null;
  files: unknown[];
}
type Manifest = Offer & { rollout?: Offer & { rolloutPercentage: number }; kid: string; sig: { ed25519: string } };

describe('rollout bucket', () => {
  it('puts every install in the bucket the shared vectors name', () => {
    const { cases } = readVector<{
      cases: Array<{ applicationId: string; channel: string; platform: string; version: string; installId: string; bucket: number }>;
    }>('release-rollout/buckets.json');
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const { version, installId, bucket, ...target } of cases) {
      expect(rolloutBucket(target, version, installId), JSON.stringify({ target, version, installId })).toBe(bucket);
    }
  });

  it('orders versions as the shared vectors do', () => {
    const { ascending, equal } = readVector<{ ascending: string[]; equal: string[][] }>('release-rollout/version-order.json');
    for (let i = 1; i < ascending.length; i++) {
      expect(compareVersions(ascending[i - 1]!, ascending[i]!), `${ascending[i - 1]} < ${ascending[i]}`).toBe(-1);
      expect(compareVersions(ascending[i]!, ascending[i - 1]!)).toBe(1);
    }
    for (const [a, b] of equal) expect(compareVersions(a!, b!)).toBe(0);
  });

  it.each(['release-manifest', 'release-rollout'])('the Rust client crate carries the same %s vectors', (name) => {
    const [shared, crate] = [path.join(vectors, name), path.resolve(vectors, '../../../crates/rekey-client/test-vectors', name)];
    const names = readdirSync(shared).sort();
    expect(readdirSync(crate).sort()).toEqual(names);
    for (const file of names) expect(readFileSync(path.join(crate, file), 'utf8'), file).toBe(readFileSync(path.join(shared, file), 'utf8'));
  });

  it('reads the narrower percentage when the files of one version disagree', () => {
    const rows = [
      { version: '1.0.0', rolloutPercentage: 100 },
      { version: '2.0.0', rolloutPercentage: 100 },
      { version: '2.0.0', rolloutPercentage: 30 },
    ];
    expect(versionRollouts(rows)).toEqual([
      { version: '2.0.0', rolloutPercentage: 30 },
      { version: '1.0.0', rolloutPercentage: 100 },
    ]);
  });

  it('offers nobody a staged version that sits below a newer staged one', () => {
    const rows = [
      { version: '1.0.0', rolloutPercentage: 100 },
      { version: '1.1.0', rolloutPercentage: 99 },
      { version: '1.2.0', rolloutPercentage: 1 },
    ];
    const target = { applicationId: 'app', channel: 'latest', platform: 'windows' };
    const offered = new Set(Array.from({ length: 300 }, (_, i) => offeredVersion(rows, target, `install-${i}`)));
    expect([...offered].sort()).toEqual(['1.0.0', '1.2.0']);
  });

  it('offers an install nobody identified only what everyone is offered', () => {
    const rows = [
      { version: '1.0.0', rolloutPercentage: 100 },
      { version: '2.0.0', rolloutPercentage: 99 },
    ];
    for (let i = 0; i < 200; i++) {
      const target = { applicationId: `app-${i}`, channel: 'latest', platform: 'windows' };
      expect(offeredVersion(rows, target, null)).toBe('1.0.0');
      expect(offeredVersion(rows.slice(1), target, null)).toBeNull();
    }
  });
});

describe('staged rollout', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, patchRelease, setDownloadAccess, publicDocument, requestDownload, readFeed, feed } =
    releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const idOf = (res: LightMyRequestResponse) => (res.json().data as { id: string }).id;

  async function manifestOf(w: Workspace, platform = 'windows'): Promise<Manifest> {
    const res = await publicDocument(w.applicationId, 'latest', platform, 'latest.yml');
    expect(res.statusCode, res.body).toBe(200);
    return load(res.body) as Manifest;
  }

  /** Two install ids for one version at `percentage`: the first inside the rollout, the second outside. */
  function installs(w: Workspace, version: string, percentage: number): { inside: string; outside: string } {
    const target = { applicationId: w.applicationId, channel: 'latest', platform: 'windows' };
    const ids = Array.from({ length: 500 }, (_, i) => `machine-${i}`);
    return {
      inside: ids.find((id) => rolloutBucket(target, version, id) < percentage)!,
      outside: ids.find((id) => rolloutBucket(target, version, id) >= percentage)!,
    };
  }

  /** 1.0.0 for everyone and 2.0.0 at 20 percent, on Windows. */
  async function stagedWorkspace(slug: string) {
    const w = await workspace(slug);
    await register(w, build('1.0.0'));
    const staged = idOf(await register(w, build('2.0.0', { rolloutPercentage: 20 })));
    return { w, staged, ...installs(w, '2.0.0', 20) };
  }

  it('is 100 unless set, takes 1 to 100, and is written to every file of the version on that channel and platform', async () => {
    const w = await workspace('roll-field');
    const exe = await register(w, build('2.0.0'));
    expect(exe.statusCode, exe.body).toBe(201);
    expect(exe.json().data.rolloutPercentage).toBe(100);
    const msi = idOf(await register(w, build('2.0.0', { artifactUrl: 'https://dl.example.com/App-2.0.0.msi' })));
    const mac = idOf(await register(w, build('2.0.0', { platform: 'mac', artifactUrl: 'https://dl.example.com/App-2.0.0.dmg' })));
    const older = idOf(await register(w, build('1.0.0')));
    const publishedAt = exe.json().data.publishedAt as string;

    const patched = await patchRelease(w, idOf(exe), { rolloutPercentage: 25 });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().data).toMatchObject({ rolloutPercentage: 25, publishedAt, status: 'PUBLISHED' });
    const percentageOf = async (id: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/tenant/applications/${w.applicationId}/releases/${id}`,
          headers: { authorization: `Bearer ${w.operator}` },
        })
      ).json().data.rolloutPercentage as number;
    expect(await percentageOf(msi)).toBe(25);
    expect(await percentageOf(mac)).toBe(100);
    expect(await percentageOf(older)).toBe(100);

    // A file added to a staged version joins the rollout; one that names a percentage moves the whole version.
    const zip = await register(w, build('2.0.0', { artifactUrl: 'https://dl.example.com/App-2.0.0.zip' }));
    expect(zip.json().data.rolloutPercentage).toBe(25);
    const arm = await register(w, build('2.0.0', { arch: 'arm64', artifactUrl: 'https://dl.example.com/App-2.0.0-arm64.exe', rolloutPercentage: 60 }));
    expect(arm.json().data.rolloutPercentage).toBe(60);
    expect(await percentageOf(msi)).toBe(60);

    for (const rolloutPercentage of [0, 101, 12.5, null]) {
      const refused = await patchRelease(w, msi, { rolloutPercentage });
      expect(refused.statusCode, JSON.stringify(rolloutPercentage)).toBe(400);
      // The route schema answers BAD_REQUEST for what it catches first; the rest reach the Zod schema.
      expect(['BAD_REQUEST', 'VALIDATION_ERROR'], refused.body).toContain(refused.json().error.code);
    }
    expect((await register(w, build('3.0.0', { rolloutPercentage: 0 }))).statusCode).toBe(400);
    expect(await percentageOf(msi)).toBe(60);
  });

  it('keeps the version everyone is offered at the top of the manifest and names the staged one beside it', async () => {
    const w = await workspace('roll-manifest');
    await register(w, build('1.0.0', { minimumVersion: '0.5.0' }));
    const staged = idOf(await register(w, build('2.0.0', { rolloutPercentage: 20, minimumVersion: '1.0.0', notes: 'Staged.' })));

    const manifest = await manifestOf(w);
    expect(manifest).toMatchObject({ version: '1.0.0', minimumVersion: '0.5.0' });
    expect(manifest).not.toHaveProperty('rolloutPercentage');
    expect(manifest.files).toHaveLength(1);
    expect(manifest.rollout).toEqual({
      version: '2.0.0',
      releaseDate: expect.any(String),
      minimumVersion: '1.0.0',
      rolloutPercentage: 20,
      files: [{ arch: 'x64', format: 'exe', fileName: 'App-Setup-2.0.0.exe', size: 21, sha512: sha512('exe-2.0.0') }],
    });

    // `rollout` is inside the signed bytes.
    const keys = ((await app.inject({ method: 'GET', url: '/.well-known/license-file-keys.json' })).json() as { keys: Array<{ kid: string; ed25519: string }> }).keys;
    const { sig, ...unsigned } = manifest;
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keys.find((k) => k.kid === manifest.kid)!.ed25519 }, format: 'jwk' });
    const signed = (document: object) =>
      verify(null, Buffer.from(canonicalJson(document as Parameters<typeof canonicalJson>[0]), 'utf8'), key, Buffer.from(sig.ed25519, 'base64url'));
    expect(signed(unsigned)).toBe(true);
    expect(signed({ ...unsigned, rollout: { ...unsigned.rollout, rolloutPercentage: 100 } })).toBe(false);

    const changelog = load((await publicDocument(w.applicationId, 'latest', 'windows', 'changelog.yml')).body) as { versions: Array<{ version: string }> };
    expect(changelog.versions.map((v) => v.version)).toEqual(['2.0.0', '1.0.0']);

    // Lowering and raising both show on the next read; at 100 the version is everyone's and its floor with it.
    await patchRelease(w, staged, { rolloutPercentage: 5 });
    expect((await manifestOf(w)).rollout).toMatchObject({ version: '2.0.0', rolloutPercentage: 5 });
    await patchRelease(w, staged, { rolloutPercentage: 100 });
    const everyone = await manifestOf(w);
    expect(everyone).toMatchObject({ version: '2.0.0', minimumVersion: '1.0.0' });
    expect(everyone).not.toHaveProperty('rollout');
  });

  it('never puts a partly rolled out version at the top level: with none at 100 the top offers nothing', async () => {
    const w = await workspace('roll-only');
    const staged = idOf(await register(w, build('2.0.0', { rolloutPercentage: 20, minimumVersion: '1.5.0' })));
    const manifest = await manifestOf(w);
    expect(manifest).toMatchObject({ version: null, releaseDate: null, minimumVersion: null, files: [] });
    expect(manifest.rollout).toMatchObject({ version: '2.0.0', rolloutPercentage: 20, minimumVersion: '1.5.0' });

    await setDownloadAccess(w, 'PUBLIC');
    const { inside, outside } = installs(w, '2.0.0', 20);
    expect((await requestDownload(w, { ...WINDOWS, installId: inside })).json().data.version).toBe('2.0.0');
    for (const payload of [WINDOWS, { ...WINDOWS, installId: outside }]) {
      const res = await requestDownload(w, payload);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error.code).toBe('RELEASE_NOT_FOUND');
    }

    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 2 });
    expect((await activate(w, rawKey, inside)).ok).toBe(true);
    expect((await activate(w, rawKey, outside)).ok).toBe(true);
    expect((await readFeed(w, 'latest.yml', rawKey, inside)).version).toBe('2.0.0');
    const refused = await feed(w, 'latest.yml', rawKey, outside);
    expect(refused.statusCode, refused.body).toBe(404);
    expect(refused.json().error.code).toBe('RELEASE_NOT_FOUND');

    // Lowering the only version at 100 below 100 takes it off the top level too.
    await patchRelease(w, staged, { rolloutPercentage: 100 });
    const full = idOf(await register(w, build('3.0.0', { rolloutPercentage: 10 })));
    expect((await manifestOf(w)).version).toBe('2.0.0');
    await patchRelease(w, staged, { rolloutPercentage: 50 });
    expect(await manifestOf(w)).toMatchObject({ version: null, files: [], rollout: { version: '3.0.0' } });

    // Withdrawing every staged file takes the manifest away altogether.
    await patchRelease(w, staged, { status: 'WITHDRAWN' });
    await patchRelease(w, full, { status: 'WITHDRAWN' });
    expect((await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml')).statusCode).toBe(404);
  });

  it('gives the update feed the staged version only on a machine inside the rollout', async () => {
    const { w, staged, inside, outside } = await stagedWorkspace('roll-feed');
    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 2 });
    expect((await activate(w, rawKey, inside)).ok).toBe(true);
    expect((await activate(w, rawKey, outside)).ok).toBe(true);

    expect((await readFeed(w, 'latest.yml', rawKey, inside)).version).toBe('2.0.0');
    expect((await readFeed(w, 'latest.yml', rawKey, outside)).version).toBe('1.0.0');

    await patchRelease(w, staged, { rolloutPercentage: 100 });
    expect((await readFeed(w, 'latest.yml', rawKey, outside)).version).toBe('2.0.0');
  });

  it('picks a download by the machine fingerprint, then the install id, and serves a named version whatever its rollout', async () => {
    const { w, inside, outside } = await stagedWorkspace('roll-download');
    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 2 });
    expect((await activate(w, rawKey, inside)).ok).toBe(true);
    expect((await activate(w, rawKey, outside)).ok).toBe(true);
    const versionFor = async (payload: Record<string, unknown>, machineFingerprint?: string) => {
      const res = await requestDownload(w, payload, machineFingerprint === undefined ? undefined : { rawKey, machineFingerprint });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data.version as string;
    };

    expect(await versionFor(WINDOWS, inside)).toBe('2.0.0');
    expect(await versionFor(WINDOWS, outside)).toBe('1.0.0');
    // The fingerprint decides for a licensed machine; an install id in the body does not move it.
    expect(await versionFor({ ...WINDOWS, installId: inside }, outside)).toBe('1.0.0');
    expect(await versionFor({ ...WINDOWS, version: '2.0.0' }, outside)).toBe('2.0.0');

    await setDownloadAccess(w, 'PUBLIC');
    expect(await versionFor(WINDOWS)).toBe('1.0.0');
    expect(await versionFor({ ...WINDOWS, installId: outside })).toBe('1.0.0');
    expect(await versionFor({ ...WINDOWS, installId: inside })).toBe('2.0.0');
    expect(await versionFor({ ...WINDOWS, version: '2.0.0' })).toBe('2.0.0');
    expect((await requestDownload(w, { ...WINDOWS, installId: '' })).statusCode).toBe(400);
  });

  it('keeps every file of a version on one percentage when writes race, and never fails one of them', async () => {
    const w = await workspace('roll-race');
    const formats = ['exe', 'msi', 'zip'];
    const files = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        register(w, build('2.0.0', { arch: ['x64', 'arm64', 'ia32'][Math.floor(i / 3)], artifactUrl: `https://dl.example.com/App-2.0.0-${i}.${formats[i % 3]}`, rolloutPercentage: 10 + i })),
      ),
    );
    expect(files.map((res) => res.statusCode)).toEqual(Array(8).fill(201));
    const percentages = async () =>
      new Set((await prisma.release.findMany({ where: { applicationId: w.applicationId }, select: { rolloutPercentage: true } })).map((r) => r.rolloutPercentage));
    expect((await percentages()).size).toBe(1);

    const patched = await Promise.all(files.map((res, i) => patchRelease(w, idOf(res), { rolloutPercentage: 50 + i })));
    expect(patched.map((res) => res.statusCode)).toEqual(Array(8).fill(200));
    expect((await percentages()).size).toBe(1);
  });

  it('decides the offered version over every architecture before it picks the file', async () => {
    const w = await workspace('roll-arch');
    await setDownloadAccess(w, 'PUBLIC');
    const linux = (version: string, arch: string, over: Record<string, unknown> = {}) =>
      build(version, { platform: 'linux', arch, artifactUrl: `https://dl.example.com/App-${version}-${arch}.AppImage`, ...over });
    await register(w, linux('1.0.0', 'x64'));
    await register(w, linux('1.0.0', 'arm64'));
    const x64 = idOf(await register(w, linux('2.0.0', 'x64')));
    await register(w, linux('2.0.0', 'arm64'));
    // Siblings left on different percentages, as two writes that raced before the version lock could leave them.
    await prisma.release.update({ where: { id: x64 }, data: { rolloutPercentage: 5 } });
    const target = { applicationId: w.applicationId, channel: 'latest', platform: 'linux' };
    const outside = Array.from({ length: 500 }, (_, i) => `machine-${i}`).find((id) => rolloutBucket(target, '2.0.0', id) >= 5)!;
    const ARM = { channel: 'latest', platform: 'linux', arch: 'arm64' };
    expect((await manifestOf(w, 'linux')).version).toBe('1.0.0');
    expect((await requestDownload(w, { ...ARM, installId: outside })).json().data.version).toBe('1.0.0');

    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 1 });
    expect((await activate(w, rawKey, outside)).ok).toBe(true);
    expect((await readFeed(w, 'latest-linux-arm64.yml', rawKey, outside)).version).toBe('1.0.0');
  });

  it('offers an architecture nothing when the version everyone is offered has no file for it', async () => {
    const w = await workspace('roll-arch-gap');
    await setDownloadAccess(w, 'PUBLIC');
    const linux = (version: string, arch: string, over: Record<string, unknown> = {}) =>
      build(version, { platform: 'linux', arch, artifactUrl: `https://dl.example.com/App-${version}-${arch}.AppImage`, ...over });
    await register(w, linux('1.5.0', 'x64', { rolloutPercentage: 50 }));
    await register(w, linux('1.5.0', 'arm64'));
    await register(w, linux('1.6.0', 'x64'));
    const target = { applicationId: w.applicationId, channel: 'latest', platform: 'linux' };
    const inside = Array.from({ length: 500 }, (_, i) => `machine-${i}`).find((id) => rolloutBucket(target, '1.5.0', id) < 50)!;
    const manifest = await manifestOf(w, 'linux');
    expect(manifest.version).toBe('1.6.0');
    expect(manifest).not.toHaveProperty('rollout');

    const ARM = { channel: 'latest', platform: 'linux', arch: 'arm64' };
    const res = await requestDownload(w, { ...ARM, installId: inside });
    expect(res.statusCode, res.body).toBe(404);
    expect((await requestDownload(w, { ...ARM, version: '1.5.0' })).json().data.version).toBe('1.5.0');

    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 1 });
    expect((await activate(w, rawKey, inside)).ok).toBe(true);
    expect((await feed(w, 'latest-linux-arm64.yml', rawKey, inside)).statusCode).toBe(404);
    expect((await readFeed(w, 'latest-linux.yml', rawKey, inside)).version).toBe('1.6.0');
  });

  it("lists the version everyone is offered in a customer's account downloads", async () => {
    const { w, staged } = await stagedWorkspace('roll-account');
    await patchRelease(w, staged, { rolloutPercentage: 99 });
    const buyer = await endUser(app, { key: w.secretKey }, 'buyer-roll-account@example.com');
    await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/users/me/releases', headers: as({ key: w.secretKey }, buyer) });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json().data.items as Array<{ version: string }>).map((i) => i.version)).toEqual(['1.0.0']);
  });

  it('shows a staged rollout, and the version behind it, on the overview', async () => {
    const { w } = await stagedWorkspace('roll-overview');
    await register(w, build('3.0.0', { platform: 'mac', artifactUrl: 'https://dl.example.com/App-3.0.0.dmg' }));
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-overview`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.newest).toEqual([
      { channel: 'latest', platform: 'mac', version: '3.0.0', rolloutPercentage: 100, fullRolloutVersion: '3.0.0', publishedVersions: 1 },
      { channel: 'latest', platform: 'windows', version: '2.0.0', rolloutPercentage: 20, fullRolloutVersion: '1.0.0', publishedVersions: 2 },
    ]);
  });
});
