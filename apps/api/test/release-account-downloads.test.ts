/**
 * A signed-in customer lists the installers their licences allow and follows
 * a download link, with no licence key or machine. Only their own live
 * licences count, and each download checks the licence again.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser } from './organization-fixtures.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';
import { countQueries } from './query-counter.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

interface AccountDownload {
  platform: string;
  arch: string;
  format: string;
  version: string;
  fileName: string;
  size: number;
  releaseDate: string;
  downloadToken: string;
}

const build = (platform: string, arch: string, version: string, file: string) => ({
  platform,
  arch,
  version,
  artifactUrl: `https://dl.example.com/${file}`,
  sha512: sha512(`${platform}-${arch}-${version}`),
  size: 7,
});

describe('account downloads', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, register, readFeed, activate } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function customer(w: Workspace, tag: string) {
    const user = await endUser(app, { key: w.secretKey }, `buyer-${tag}@example.com`);
    return { ...user, headers: as({ key: w.secretKey }, user) };
  }

  async function list(w: Workspace, headers: Record<string, string>): Promise<AccountDownload[]> {
    const res = await app.inject({ method: 'GET', url: '/api/v1/users/me/releases', headers });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data.items as AccountDownload[];
  }

  function download(key: string, token: string, fileName: string): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'GET',
      url: `/api/v1/releases/download/${token}/${encodeURIComponent(fileName)}`,
      headers: { authorization: `Bearer ${key}` },
    });
  }

  function expectRefused(res: LightMyRequestResponse, reason: string) {
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error).toMatchObject({ code: 'RELEASE_LICENSE_REFUSED', details: { reason } });
    expect(res.headers.location).toBeUndefined();
  }

  /** A workspace with a Windows build and a licensed customer holding one download link for it. */
  async function licensedCustomer(slug: string) {
    const w = await workspace(slug);
    await register(w, build('windows', 'x64', '1.0.0', 'App-Setup-1.0.0.exe'));
    const buyer = await customer(w, slug);
    const { license } = await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    const [item] = await list(w, buyer.headers);
    return { w, buyer, license, item: item! };
  }

  it('lists every installer kind of a version as its own item, and an Android build', async () => {
    const w = await workspace('acct-formats');
    await register(w, build('windows', 'x64', '1.2.0', 'App-1.2.0.msi'));
    await register(w, build('windows', 'x64', '1.2.0', 'App-1.2.0.zip'));
    await register(w, build('android', 'arm64', '1.2.0', 'app-release.apk'));
    const buyer = await customer(w, 'acct-formats');
    await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });

    expect((await list(w, buyer.headers)).map((i) => [i.platform, i.arch, i.format, i.fileName])).toEqual([
      ['windows', 'x64', 'msi', 'App-1.2.0.msi'],
      ['windows', 'x64', 'zip', 'App-1.2.0.zip'],
      ['android', 'arm64', 'apk', 'app-release.apk'],
    ]);
  });

  it('lists the newest stable build per system for a licence no machine has activated, and downloads it', async () => {
    const w = await workspace('acct-list');
    await register(w, build('windows', 'x64', '1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, build('windows', 'x64', '1.2.0', 'App-Setup-1.2.0.exe'));
    await register(w, build('mac', 'universal', '1.2.0', 'App-1.2.0.dmg'));
    await register(w, build('linux', 'x64', '1.1.0', 'App 1.1.0.AppImage'));
    await register(w, { ...build('windows', 'x64', '2.0.0-beta.1', 'App-Setup-2.0.0-beta.1.exe'), channel: 'beta' });
    const buyer = await customer(w, 'acct-list');
    const stranger = await customer(w, 'acct-list-stranger');
    await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });

    const items = await list(w, buyer.headers);
    expect(items.map((i) => [i.platform, i.arch, i.version, i.fileName])).toEqual([
      ['windows', 'x64', '1.2.0', 'App-Setup-1.2.0.exe'],
      ['mac', 'universal', '1.2.0', 'App-1.2.0.dmg'],
      ['linux', 'x64', '1.1.0', 'App 1.1.0.AppImage'],
    ]);
    expect(items[0]).toMatchObject({ size: 7, releaseDate: expect.any(String) });
    expect(await list(w, stranger.headers)).toEqual([]);

    const res = await download(w.secretKey, items[2]!.downloadToken, items[2]!.fileName);
    expect(res.statusCode, res.body).toBe(302);
    expect(res.headers.location).toBe('https://dl.example.com/App 1.1.0.AppImage');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('costs the same statements for six licences on one plan as for one', async () => {
    const w = await workspace('acct-budget');
    await register(w, build('windows', 'x64', '1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, build('mac', 'universal', '1.0.0', 'App-1.0.0.dmg'));
    const buyer = await customer(w, 'acct-budget');
    await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    await list(w, buyer.headers);
    const one = await countQueries(() => list(w, buyer.headers));
    for (let i = 0; i < 5; i += 1) await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    const six = await countQueries(() => list(w, buyer.headers));

    expect(six.count, six.queries.join('\n')).toBe(one.count);
    expect(await list(w, buyer.headers)).toHaveLength(2);
  });

  it('needs a signed-in customer', async () => {
    const w = await workspace('acct-anon');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/releases',
      headers: { authorization: `Bearer ${w.secretKey}` },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('USER_TOKEN_MISSING');
  });

  it('leaves out a licence that is revoked or expired, and a release outside its entitlement', async () => {
    const w = await workspace('acct-dead');
    await register(w, build('windows', 'x64', '1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, { ...build('mac', 'arm64', '1.0.0', 'App-Pro-1.0.0.dmg'), entitlementKey: 'pro' });
    const buyer = await customer(w, 'acct-dead');
    const { license } = await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    expect((await list(w, buyer.headers)).map((i) => i.platform)).toEqual(['windows']);

    await prisma.license.update({ where: { id: license.id }, data: { status: 'REVOKED', revokedAt: new Date() } });
    expect(await list(w, buyer.headers)).toEqual([]);

    await prisma.license.update({
      where: { id: license.id },
      data: { status: 'ACTIVE', revokedAt: null, expiresAt: new Date(Date.now() - 60_000) },
    });
    expect(await list(w, buyer.headers)).toEqual([]);
  });

  it('refuses a download once the licence is revoked', async () => {
    const { w, license, item } = await licensedCustomer('acct-revoke');
    await prisma.license.update({ where: { id: license.id }, data: { status: 'REVOKED', revokedAt: new Date() } });
    expectRefused(await download(w.secretKey, item.downloadToken, item.fileName), 'revoked');
  });

  it('refuses a download once the licence has expired', async () => {
    const { w, license, item } = await licensedCustomer('acct-expire');
    await prisma.license.update({ where: { id: license.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    expectRefused(await download(w.secretKey, item.downloadToken, item.fileName), 'expired');
  });

  it('refuses a download once the holder is banned', async () => {
    const { w, buyer, item } = await licensedCustomer('acct-ban');
    await prisma.endUser.update({ where: { id: buyer.id }, data: { bannedAt: new Date() } });
    expectRefused(await download(w.secretKey, item.downloadToken, item.fileName), 'suspended');
  });

  it("refuses another Application's key, a different file name and a forged token", async () => {
    const { w, item } = await licensedCustomer('acct-scope');
    const other = await workspace('acct-scope-other');
    expectRefused(await download(other.secretKey, item.downloadToken, item.fileName), 'unknown');

    const wrongFile = await download(w.secretKey, item.downloadToken, 'App-Setup-1.0.0.exe.blockmap');
    expect(wrongFile.statusCode).toBe(404);
    expect(wrongFile.json().error.code).toBe('RELEASE_NOT_FOUND');

    const forged = await download(w.secretKey, `${item.downloadToken.slice(0, -2)}AA`, item.fileName);
    expect(forged.statusCode).toBe(404);
    expect(forged.json().error.code).toBe('RELEASE_DOWNLOAD_LINK_INVALID');
  });

  it('keeps feed links and account links apart', async () => {
    const { w, buyer, item } = await licensedCustomer('acct-kinds');
    const { rawKey } = await issueLicense(w, { endUserId: buyer.id, kind: 'PERPETUAL' });
    expect((await activate(w, rawKey, 'win-1')).ok).toBe(true);
    const { path } = await readFeed(w, 'latest.yml', rawKey, 'win-1');
    const [, feedToken, feedFile] = path.split('/');

    const feedAsAccount = await download(w.secretKey, feedToken!, decodeURIComponent(feedFile!));
    expect(feedAsAccount.statusCode).toBe(404);
    expect(feedAsAccount.json().error.code).toBe('RELEASE_DOWNLOAD_LINK_INVALID');

    const accountAsFeed = await app.inject({
      method: 'GET',
      url: `/api/v1/releases/feed/download/${item.downloadToken}/${item.fileName}`,
      headers: { authorization: `Bearer ${w.secretKey}` },
    });
    expect(accountAsFeed.statusCode).toBe(404);
    expect(accountAsFeed.json().error.code).toBe('RELEASE_DOWNLOAD_LINK_INVALID');
  });
});
