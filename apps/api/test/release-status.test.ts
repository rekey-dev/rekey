/**
 * A release is a draft, published or withdrawn, and only a published one is
 * offered or downloadable. One version can carry several installer kinds.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser } from './organization-fixtures.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const build = (version: string, file: string, over: Record<string, unknown> = {}) => ({
  platform: 'windows',
  arch: 'x64',
  version,
  artifactUrl: `https://dl.example.com/${file}`,
  sha512: sha512(file),
  size: 9,
  ...over,
});

interface ReleaseOnTheWire {
  id: string;
  status: string;
  format: string;
  publishedAt: string | null;
  minimumVersion: string | null;
}

describe('release states and formats', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, feed, readFeed, download, patchRelease, publicDocument } =
    releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function licensedMachine(slug: string) {
    const w = await workspace(slug);
    const { rawKey, license } = await issueLicense(w);
    expect((await activate(w, rawKey, 'win-1')).ok).toBe(true);
    return { w, rawKey, license };
  }

  async function accountVersions(w: Workspace, tag: string): Promise<string[]> {
    const buyer = await endUser(app, { key: w.secretKey }, `buyer-${tag}@example.com`);
    await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/users/me/releases', headers: as({ key: w.secretKey }, buyer) });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data.items as Array<{ version: string }>).map((i) => i.version);
  }

  it('registers a new release as a draft unless it is sent as published', async () => {
    const w = await workspace('st-default');
    const unstated = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: build('1.1.0', 'App-Setup-1.1.0.exe'),
    });
    expect(unstated.json().data).toMatchObject({ status: 'DRAFT', publishedAt: null });

    const published = (await register(w, build('1.0.0', 'App-Setup-1.0.0.exe', { status: 'PUBLISHED' }))).json().data as ReleaseOnTheWire;
    expect(published).toMatchObject({ status: 'PUBLISHED', format: 'exe', minimumVersion: null });
    expect(Date.parse(published.publishedAt!)).toBeGreaterThan(Date.now() - 60_000);

    const withdrawnAtBirth = await register(w, build('1.2.0', 'App-Setup-1.2.0.exe', { status: 'WITHDRAWN' }));
    expect(withdrawnAtBirth.statusCode).toBe(400);
  });

  it('offers a draft to nobody until it is published, on the feed, in the account list and in the manifest', async () => {
    const { w, rawKey } = await licensedMachine('st-draft');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    const draft = (await register(w, build('2.0.0', 'App-Setup-2.0.0.exe', { status: 'DRAFT' }))).json().data as ReleaseOnTheWire;

    expect((await readFeed(w, 'latest.yml', rawKey, 'win-1')).version).toBe('1.0.0');
    expect(await accountVersions(w, 'st-draft-a')).toEqual(['1.0.0']);
    expect((await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml')).json().version).toBe('1.0.0');

    const published = (await patchRelease(w, draft.id, { status: 'PUBLISHED' })).json().data as ReleaseOnTheWire;
    expect(published.status).toBe('PUBLISHED');
    expect(published.publishedAt).not.toBeNull();

    expect((await readFeed(w, 'latest.yml', rawKey, 'win-1')).version).toBe('2.0.0');
    expect(await accountVersions(w, 'st-draft-b')).toEqual(['2.0.0']);
    expect((await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml')).json().version).toBe('2.0.0');
  });

  it('stops offering a withdrawn release and refuses a download link issued before', async () => {
    const { w, rawKey } = await licensedMachine('st-withdraw');
    const only = (await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'))).json().data as ReleaseOnTheWire;
    const { path } = await readFeed(w, 'latest.yml', rawKey, 'win-1');
    expect((await download(w, path)).statusCode).toBe(302);

    const withdrawn = (await patchRelease(w, only.id, { status: 'WITHDRAWN' })).json().data as ReleaseOnTheWire;
    expect(withdrawn).toMatchObject({ status: 'WITHDRAWN', publishedAt: only.publishedAt });

    const gone = await download(w, path);
    expect(gone.statusCode, gone.body).toBe(404);
    expect(gone.json().error.code).toBe('RELEASE_NOT_FOUND');
    expect(gone.headers.location).toBeUndefined();
    expect((await feed(w, 'latest.yml', rawKey, 'win-1')).statusCode).toBe(404);
    expect(await accountVersions(w, 'st-withdraw')).toEqual([]);

    const backToDraft = (await patchRelease(w, only.id, { status: 'DRAFT' })).json().data as ReleaseOnTheWire;
    expect(backToDraft.status).toBe('DRAFT');
    expect((await feed(w, 'latest.yml', rawKey, 'win-1')).statusCode).toBe(404);
    expect((await patchRelease(w, only.id, { status: 'DELETED' })).statusCode).toBe(400);
  });

  it('keeps several installer kinds of one version apart and lists them all in the feed', async () => {
    const { w, rawKey } = await licensedMachine('st-formats');
    const exe = await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    const msi = await register(w, build('1.0.0', 'App-1.0.0.MSI'));
    const named = await register(w, build('1.0.0', 'download', { format: 'zip' }));
    expect([exe, msi, named].map((r) => [r.statusCode, r.json().data.format])).toEqual([
      [201, 'exe'],
      [201, 'msi'],
      [201, 'zip'],
    ]);
    expect((await register(w, build('1.0.0', 'App-1.0.0.tar.gz', { platform: 'linux' }))).json().data.format).toBe('tar.gz');
    expect((await register(w, build('1.0.0', 'App-1.0.0.bin', { platform: 'linux' }))).json().data.format).toBe('other');

    const again = await register(w, build('1.0.0', 'Another-Setup.exe'));
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('RELEASE_EXISTS');
    expect((await register(w, build('1.0.0', 'App.exe', { format: 'installer' }))).statusCode).toBe(400);

    const info = await readFeed(w, 'latest.yml', rawKey, 'win-1');
    expect(info.files.map((f) => f.url.split('/').pop())).toEqual(['App-Setup-1.0.0.exe', 'App-1.0.0.MSI', 'download']);
  });

  it('registers an Android build, which the electron-updater feed has no file for', async () => {
    const { w, rawKey } = await licensedMachine('st-android');
    const apk = await register(w, build('3.1.0', 'app-release.apk', { platform: 'android', arch: 'arm64' }));
    expect(apk.statusCode, apk.body).toBe(201);
    expect(apk.json().data).toMatchObject({ platform: 'android', arch: 'arm64', format: 'apk' });
    expect((await publicDocument(w.applicationId, 'latest', 'android', 'latest.yml')).json().version).toBe('3.1.0');
    expect((await feed(w, 'latest.yml', rawKey, 'win-1')).statusCode).toBe(404);
    expect((await feed(w, 'latest-android.yml', rawKey, 'win-1')).json().error.code).toBe('RELEASE_FEED_NOT_FOUND');
  });

  it('refuses a version with build metadata, which would tie with its twin', async () => {
    const w = await workspace('st-build-metadata');
    const refused = await register(w, build('1.4.0+build.7', 'App-Setup-1.4.0.exe'));
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error).toMatchObject({
      code: 'RELEASE_VERSION_BUILD_METADATA',
      fix: 'Send "1.4.0" and raise the version number for each new build.',
    });
    expect((await register(w, build('1.4.0', 'App-Setup-1.4.0.exe'))).statusCode).toBe(201);
  });

  it('refuses a new download address that names another installer kind', async () => {
    const w = await workspace('st-format-change');
    const { id } = (await register(w, build('1.0.0', 'App-Setup-1.0.0.exe', { status: 'DRAFT' }))).json().data as ReleaseOnTheWire;

    const other = await patchRelease(w, id, { artifactUrl: 'https://dl.example.com/App-1.0.0.msi' });
    expect(other.statusCode, other.body).toBe(409);
    expect(other.json().error.code).toBe('RELEASE_ARTIFACT_FORMAT_CHANGED');
    expect(other.json().error.fix).toContain('POST a release with version 1.0.0');

    const moved = await patchRelease(w, id, { artifactUrl: 'https://cdn.example.com/v1/App-Setup-1.0.0.EXE' });
    expect(moved.json().data).toMatchObject({ format: 'exe', artifactUrl: 'https://cdn.example.com/v1/App-Setup-1.0.0.EXE' });
    const unnamed = await patchRelease(w, id, { artifactUrl: 'https://cdn.example.com/get/1234' });
    expect(unnamed.json().data).toMatchObject({ format: 'exe', artifactUrl: 'https://cdn.example.com/get/1234' });
    // The fix text holds: the other kind registers as its own release.
    expect((await register(w, build('1.0.0', 'App-1.0.0.msi'))).statusCode).toBe(201);
  });

  it('takes a minimum version no higher than the release itself', async () => {
    const w = await workspace('st-minimum');
    const created = await register(w, build('2.0.0', 'App-Setup-2.0.0.exe', { minimumVersion: '1.5.0' }));
    expect(created.json().data.minimumVersion).toBe('1.5.0');
    const { id } = created.json().data as ReleaseOnTheWire;

    const above = await register(w, build('2.1.0', 'App-Setup-2.1.0.exe', { minimumVersion: '2.2.0' }));
    expect(above.statusCode).toBe(400);
    expect(above.json().error.code).toBe('RELEASE_MINIMUM_VERSION_ABOVE_VERSION');
    const patchedAbove = await patchRelease(w, id, { minimumVersion: '2.0.1' });
    expect(patchedAbove.statusCode).toBe(400);
    expect(patchedAbove.json().error.code).toBe('RELEASE_MINIMUM_VERSION_ABOVE_VERSION');
    expect((await patchRelease(w, id, { minimumVersion: 'two' })).statusCode).toBe(400);

    expect((await patchRelease(w, id, { minimumVersion: '2.0.0' })).json().data.minimumVersion).toBe('2.0.0');
    expect((await patchRelease(w, id, { minimumVersion: null })).json().data.minimumVersion).toBeNull();
  });
});
