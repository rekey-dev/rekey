/**
 * Operators register releases; an installed app reads the newest one its
 * licence allows from an electron-updater feed.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512 } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const FOUR_GIB = 4 * 1024 ** 3;

describe('releases and the update feed', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, feed, readFeed, download } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('registers a release and returns every field on the wire', async () => {
    const w = await workspace('rel-crud');
    const created = await register(w, {
      version: '1.2.0',
      channel: 'beta',
      platform: 'mac',
      arch: 'arm64',
      artifactUrl: 'https://downloads.example.com/App-1.2.0-arm64-mac.zip',
      sha512: sha512('a'),
      size: FOUR_GIB,
      releaseDate: '2026-12-01T10:00:00.000Z',
      notes: 'Faster start.',
      entitlementKey: 'pro',
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).toContain(`"size":${FOUR_GIB}`);
    const { id } = created.json().data as { id: string };

    const read = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases/${id}`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    expect(read.json().data).toMatchObject({
      id,
      applicationId: w.applicationId,
      version: '1.2.0',
      channel: 'beta',
      platform: 'mac',
      arch: 'arm64',
      artifactUrl: 'https://downloads.example.com/App-1.2.0-arm64-mac.zip',
      sha512: sha512('a'),
      size: FOUR_GIB,
      releaseDate: '2026-12-01T10:00:00.000Z',
      notes: 'Faster start.',
      entitlementKey: 'pro',
    });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases/${id}`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { notes: null, entitlementKey: null },
    });
    expect(patched.json().data).toMatchObject({ notes: null, entitlementKey: null });

    const again = await register(w, {
      version: '1.2.0',
      channel: 'beta',
      platform: 'mac',
      arch: 'arm64',
      artifactUrl: 'https://downloads.example.com/other.zip',
      sha512: sha512('a'),
      size: 1,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('RELEASE_EXISTS');

    const releaseUrl = `/api/v1/tenant/applications/${w.applicationId}/releases/${id}`;
    const headers = { authorization: `Bearer ${w.operator}` };
    expect((await app.inject({ method: 'DELETE', url: releaseUrl, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: releaseUrl, headers })).statusCode).toBe(404);
  });

  it.each([
    ['a URL that is not https', { artifactUrl: 'http://downloads.example.com/App-Setup-1.0.0.exe' }],
    ['a literal plus in the path', { artifactUrl: 'https://downloads.example.com/App+Setup-1.0.0.exe' }],
    ['a pre-release on the latest channel', { version: '1.1.0-beta.1' }],
    ['an empty entitlement key', { entitlementKey: '' }],
  ])('refuses %s', async (_case, override) => {
    const w = await workspace(`rel-refuse-${Object.keys(override)[0]!.toLowerCase()}`);
    const res = await register(w, {
      version: '1.0.0',
      platform: 'windows',
      arch: 'x64',
      artifactUrl: 'https://downloads.example.com/App-Setup-1.0.0.exe',
      sha512: sha512('w'),
      size: 10,
      ...override,
    });
    expect(res.statusCode, res.body).toBe(400);
  });

  it("does not reach another workspace's release by id", async () => {
    const owner = await workspace('rel-owner');
    const other = await workspace('rel-other');
    const created = await register(owner, {
      version: '1.0.0',
      platform: 'linux',
      arch: 'x64',
      artifactUrl: 'https://downloads.example.com/App-1.0.0.AppImage',
      sha512: sha512('l'),
      size: 10,
    });
    const { id } = created.json().data as { id: string };
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const res = await app.inject({
        method,
        url: `/api/v1/tenant/applications/${other.applicationId}/releases/${id}`,
        headers: { authorization: `Bearer ${other.operator}` },
        ...(method === 'PATCH' && { payload: { notes: 'mine now' } }),
      });
      expect(res.statusCode, method).toBe(404);
      expect(res.json().error.code, method).toBe('RELEASE_NOT_FOUND');
    }
    const untouched = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${owner.applicationId}/releases/${id}`,
      headers: { authorization: `Bearer ${owner.operator}` },
    });
    expect(untouched.statusCode).toBe(200);
    expect(untouched.json().data.notes).toBeNull();

    const { rawKey } = await issueLicense(other);
    await activate(other, rawKey, 'linux-1');
    const feedRes = await feed(other, 'latest-linux.yml', rawKey, 'linux-1');
    expect(feedRes.json().error.code).toBe('RELEASE_NOT_FOUND');
  });

  it('serves the newest allowed version in the shape electron-updater reads', async () => {
    const w = await workspace('rel-feed');
    const { rawKey } = await issueLicense(w);
    expect((await activate(w, rawKey, 'mac-1')).ok).toBe(true);

    const base = { platform: 'mac', size: FOUR_GIB };
    await register(w, { ...base, version: '1.0.0', arch: 'x64', artifactUrl: 'https://dl.example.com/App-1.0.0-mac.zip', sha512: sha512('old'), releaseDate: '2026-11-01T00:00:00.000Z' });
    await register(w, { ...base, version: '1.1.0', arch: 'x64', artifactUrl: 'https://dl.example.com/App-1.1.0-mac.zip', sha512: sha512('x64'), releaseDate: '2026-12-01T00:00:00.000Z', notes: 'Fixes.' });
    await register(w, { ...base, version: '1.1.0', arch: 'arm64', artifactUrl: 'https://dl.example.com/App-1.1.0-arm64-mac.zip', sha512: sha512('arm64'), releaseDate: '2026-12-01T00:00:00.000Z', notes: 'Fixes.' });
    await register(w, { ...base, version: '1.2.0', arch: 'arm64', artifactUrl: 'https://dl.example.com/App-1.2.0-arm64-mac.zip', sha512: sha512('pro'), releaseDate: '2026-12-05T00:00:00.000Z', entitlementKey: 'pro' });
    await register(w, { ...base, version: '1.3.0-beta.1', arch: 'arm64', channel: 'beta', artifactUrl: 'https://dl.example.com/App-1.3.0-beta.1-arm64-mac.zip', sha512: sha512('beta'), releaseDate: '2026-12-06T00:00:00.000Z' });

    const res = await feed(w, 'latest-mac.yml', rawKey, 'mac-1');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/yaml/);
    expect(res.headers['cache-control']).toBe('no-store');

    const info = await readFeed(w, 'latest-mac.yml', rawKey, 'mac-1');
    expect(Object.keys(info).sort()).toEqual(['files', 'path', 'releaseDate', 'releaseNotes', 'sha512', 'version']);
    expect(info.version).toBe('1.1.0');
    expect(info.releaseDate).toBe('2026-12-01T00:00:00.000Z');
    expect(info.releaseNotes).toBe('Fixes.');
    expect(info.files).toHaveLength(2);
    expect(info.files.map((f) => f.sha512).sort()).toEqual([sha512('arm64'), sha512('x64')].sort());
    for (const file of info.files) {
      expect(file.size).toBe(FOUR_GIB);
      // Relative, so electron-updater downloads from the https address the app is configured with, whatever the proxy forwards.
      expect(file.url).toMatch(/^download\/[A-Za-z0-9_.-]+\/App-1\.1\.0(-arm64)?-mac\.zip$/);
    }
    expect(info.path).toBe(info.files[0]!.url);
    expect(info.sha512).toBe(info.files[0]!.sha512);

    expect((await readFeed(w, 'beta-mac.yml', rawKey, 'mac-1')).version).toBe('1.3.0-beta.1');

    const windows = await feed(w, 'latest.yml', rawKey, 'mac-1');
    expect(windows.statusCode).toBe(404);
    expect(windows.json().error.code).toBe('RELEASE_NOT_FOUND');

    const notAFeed = await feed(w, 'latest.json', rawKey, 'mac-1');
    expect(notAFeed.json().error.code).toBe('RELEASE_FEED_NOT_FOUND');
  });

  it('picks the highest version, whatever the release dates say', async () => {
    const w = await workspace('rel-order');
    const { rawKey } = await issueLicense(w);
    await activate(w, rawKey, 'win-1');
    const release = (version: string, releaseDate: string, channel = 'latest') =>
      register(w, { platform: 'windows', arch: 'x64', channel, version, releaseDate, artifactUrl: `https://dl.example.com/App-Setup-${version}.exe`, sha512: sha512(version), size: 5 });

    await release('1.10.0', '2026-12-01T00:00:00.000Z');
    await release('1.9.3', '2026-12-08T00:00:00.000Z');
    await release('1.9.4', '2026-12-08T00:00:00.000Z');
    expect((await readFeed(w, 'latest.yml', rawKey, 'win-1')).version).toBe('1.10.0');

    await release('1.11.0', '2026-12-08T00:00:00.000Z');
    expect((await readFeed(w, 'latest.yml', rawKey, 'win-1')).version).toBe('1.11.0');

    await release('2.0.0-beta.2', '2026-12-01T00:00:00.000Z', 'beta');
    await release('2.0.0-beta.10', '2026-11-01T00:00:00.000Z', 'beta');
    await release('2.0.0', '2026-10-01T00:00:00.000Z', 'beta');
    expect((await readFeed(w, 'beta.yml', rawKey, 'win-1')).version).toBe('2.0.0');
  });

  it('offers a release with no entitlement key to every licence and a keyed one only to licences for that key', async () => {
    const w = await workspace('rel-entitle');
    const plain = await issueLicense(w);
    const pro = await issueLicense(w);
    await prisma.license.update({ where: { id: pro.license.id }, data: { entitlementKey: 'pro' } });
    for (const { rawKey } of [plain, pro]) await activate(w, rawKey, 'win-1');
    await register(w, { platform: 'windows', arch: 'x64', version: '1.0.0', artifactUrl: 'https://dl.example.com/App-Setup-1.0.0.exe', sha512: sha512('w1'), size: 5 });
    await register(w, { platform: 'windows', arch: 'x64', version: '2.0.0', artifactUrl: 'https://dl.example.com/App-Setup-2.0.0.exe', sha512: sha512('w2'), size: 5, entitlementKey: 'pro' });

    expect((await readFeed(w, 'latest.yml', plain.rawKey, 'win-1')).version).toBe('1.0.0');
    const proInfo = await readFeed(w, 'latest.yml', pro.rawKey, 'win-1');
    expect(proInfo.version).toBe('2.0.0');

    expect((await download(w, proInfo.path)).statusCode).toBe(302);
    await prisma.license.update({ where: { id: pro.license.id }, data: { entitlementKey: '' } });
    const afterDowngrade = await download(w, proInfo.path);
    expect(afterDowngrade.statusCode).toBe(404);
    expect(afterDowngrade.json().error.code).toBe('RELEASE_NOT_FOUND');
  });
});
