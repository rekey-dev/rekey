/**
 * Who may read the update feed and follow its download links, and where a
 * download is sent.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { createDownloadToken, DOWNLOAD_TOKEN_TTL_SECONDS } from '../src/modules/releases/release-download-token.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const WINDOWS_BUILD = {
  platform: 'windows',
  arch: 'x64',
  version: '1.0.0',
  artifactUrl: 'https://dl.example.com/App-Setup-1.0.0.exe',
  sha512: sha512('w'),
  size: 5,
};

describe('update feed access', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, feed, readFeed, download } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  /** A workspace with one Windows build and one licence activated on `win-1`, plus the feed's download path for it. */
  async function readyToUpdate(slug: string) {
    const w = await workspace(slug);
    const issued = await issueLicense(w);
    expect((await activate(w, issued.rawKey, 'win-1')).ok).toBe(true);
    await register(w, WINDOWS_BUILD);
    const { path } = await readFeed(w, 'latest.yml', issued.rawKey, 'win-1');
    return { w, ...issued, path };
  }

  async function expectRefused(res: Awaited<ReturnType<typeof feed>>, reason: string) {
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error).toMatchObject({ code: 'RELEASE_LICENSE_REFUSED', details: { reason } });
    expect(res.headers.location).toBeUndefined();
  }

  function releaseSeat(w: Workspace, licenseId: string, activationId: string) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/licenses/${licenseId}/activations/${activationId}/release`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
  }

  it('refuses a machine that never activated, without taking a seat', async () => {
    const w = await workspace('acc-seat');
    const { license, rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 2 });
    await register(w, { ...WINDOWS_BUILD, platform: 'linux', artifactUrl: 'https://dl.example.com/App-1.0.0.AppImage' });
    expect((await activate(w, rawKey, 'machine-a')).ok).toBe(true);

    await expectRefused(await feed(w, 'latest-linux.yml', rawKey, 'machine-b'), 'not_activated');

    expect((await activate(w, rawKey, 'machine-c')).ok).toBe(true);
    const activations = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/licenses/${license.id}/activations`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    const fingerprints = (activations.json().data.items as Array<{ machineFingerprint: string }>).map((a) => a.machineFingerprint);
    expect(fingerprints.sort()).toEqual(['machine-a', 'machine-c']);

    expect((await feed(w, 'latest-linux.yml', rawKey, 'machine-a')).statusCode).toBe(200);
    expect((await feed(w, 'latest-linux-arm64.yml', rawKey, 'machine-a')).statusCode).toBe(404);
  });

  it('does not bring back a seat the operator released, on the feed or on a download link issued before', async () => {
    const { w, license, rawKey, path } = await readyToUpdate('acc-released');
    const activationsUrl = `/api/v1/tenant/applications/${w.applicationId}/licenses/${license.id}/activations`;
    const headers = { authorization: `Bearer ${w.operator}` };
    const [activation] = (await app.inject({ method: 'GET', url: activationsUrl, headers })).json().data.items as Array<{ id: string }>;
    expect((await releaseSeat(w, license.id, activation!.id)).statusCode).toBe(200);

    await expectRefused(await feed(w, 'latest.yml', rawKey, 'win-1'), 'not_activated');
    await expectRefused(await download(w, path), 'not_activated');

    const after = (await app.inject({ method: 'GET', url: activationsUrl, headers })).json().data.items as Array<{ releasedAt: string | null }>;
    expect(after).toHaveLength(1);
    expect(after[0]!.releasedAt).not.toBeNull();
  });

  it('gives a revoked licence no release and no download', async () => {
    const { w, license, rawKey, path } = await readyToUpdate('acc-revoked');
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/licenses/${license.id}`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    await expectRefused(await feed(w, 'latest.yml', rawKey, 'win-1'), 'revoked');
    await expectRefused(await download(w, path), 'revoked');
  });

  it('gives an expired licence no release and no download', async () => {
    const { w, license, rawKey, path } = await readyToUpdate('acc-expired');
    await prisma.license.update({ where: { id: license.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectRefused(await feed(w, 'latest.yml', rawKey, 'win-1'), 'expired');
    await expectRefused(await download(w, path), 'expired');
  });

  it("refuses a banned holder's licence", async () => {
    const { w, rawKey, path } = await readyToUpdate('acc-banned');
    await prisma.endUser.update({ where: { id: w.endUserId }, data: { bannedAt: new Date() } });
    await expectRefused(await feed(w, 'latest.yml', rawKey, 'win-1'), 'suspended');
    await expectRefused(await download(w, path), 'suspended');
  });

  it('refuses a blocked device', async () => {
    const { w, rawKey, path } = await readyToUpdate('acc-blocked');
    await prisma.device.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, fingerprint: 'win-1', status: 'BLOCKED', blockedAt: new Date() },
    });
    await expectRefused(await feed(w, 'latest.yml', rawKey, 'win-1'), 'device_blocked');
    await expectRefused(await download(w, path), 'device_blocked');
  });

  it('keeps serving the other machine on the same licence when one is blocked', async () => {
    const w = await workspace('acc-blocked-one');
    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 2 });
    await register(w, WINDOWS_BUILD);
    expect((await activate(w, rawKey, 'win-1')).ok).toBe(true);
    expect((await activate(w, rawKey, 'win-2')).ok).toBe(true);
    await prisma.device.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, fingerprint: 'win-1', status: 'BLOCKED', blockedAt: new Date() },
    });
    await expectRefused(await feed(w, 'latest.yml', rawKey, 'win-1'), 'device_blocked');
    expect((await feed(w, 'latest.yml', rawKey, 'win-2')).statusCode).toBe(200);
  });

  it("answers an unknown key and another Application's key identically", async () => {
    const mine = await readyToUpdate('acc-mine');
    const theirs = await readyToUpdate('acc-theirs');

    const unknown = await feed(mine.w, 'latest.yml', 'rk_lic_not-a-real-key', 'win-1');
    const foreign = await feed(mine.w, 'latest.yml', theirs.rawKey, 'win-1');
    await expectRefused(unknown, 'unknown');
    expect(foreign.statusCode).toBe(unknown.statusCode);
    const withoutRequestId = (body: string) => body.replace(/"requestId":"[^"]*"/, '');
    expect(withoutRequestId(foreign.body)).toBe(withoutRequestId(unknown.body));

    await expectRefused(await download(mine.w, theirs.path), 'unknown');
  });

  it('refuses a download that carries the licence key header', async () => {
    const { w, rawKey, path } = await readyToUpdate('acc-header');
    const res = await download(w, path, { 'x-rekey-license-key': rawKey, 'x-rekey-machine-fingerprint': 'win-1' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('RELEASE_DOWNLOAD_LICENSE_HEADER');
    expect(res.headers.location).toBeUndefined();
    // Older electron-updater versions strip only a lowercase `authorization` when they follow the redirect.
    expect(res.json().error.fix).toContain('{ authorization: "Bearer <publishable key>" }');
    expect(res.json().error.fix).not.toContain('Authorization');
  });

  it('refuses a forged, expired or misnamed download link', async () => {
    const { w, license, path } = await readyToUpdate('acc-links');
    const [, token, fileName] = path.split('/');
    const [releaseId, activationId, expiresAt] = token!.split('.');
    const activation = await prisma.licenseActivation.findFirstOrThrow({ where: { licenseId: license.id } });
    expect(activationId).toBe(activation.id);

    const badSignature = `${releaseId}.${activationId}.${expiresAt}.${'A'.repeat(22)}`;
    const otherRelease = `cl${'x'.repeat(23)}.${activationId}.${expiresAt}.${token!.split('.')[3]}`;
    const expired = createDownloadToken({ releaseId: releaseId!, activationId: activationId! }, Date.now() - (DOWNLOAD_TOKEN_TTL_SECONDS + 1) * 1000);
    for (const bad of [badSignature, otherRelease, expired]) {
      const res = await download(w, `download/${bad}/${fileName}`);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('RELEASE_DOWNLOAD_LINK_INVALID');
    }

    const blockmap = await download(w, `download/${token}/${fileName}.blockmap`);
    expect(blockmap.statusCode).toBe(404);
    expect(blockmap.json().error.code).toBe('RELEASE_NOT_FOUND');

    const noSuchActivation = createDownloadToken({ releaseId: releaseId!, activationId: `cl${'y'.repeat(23)}` });
    await expectRefused(await download(w, `download/${noSuchActivation}/${fileName}`), 'unknown');
  });

  it('redirects a download to the stored URL, or to a presigned one on the configured bucket host', async () => {
    const w = await workspace('acc-download');
    const { rawKey } = await issueLicense(w);
    await activate(w, rawKey, 'win-1');
    const bucketUrl = 'https://my-bucket.s3.eu-west-1.amazonaws.com/App%20Setup-1.0.0.exe';
    await register(w, { ...WINDOWS_BUILD, artifactUrl: bucketUrl });
    await register(w, { ...WINDOWS_BUILD, platform: 'linux', artifactUrl: 'https://my-bucket.s3.eu-west-1.amazonaws.com.evil.example/App-1.0.0.AppImage' });
    const { path } = await readFeed(w, 'latest.yml', rawKey, 'win-1');
    expect(path).toMatch(/\/App%20Setup-1\.0\.0\.exe$/);

    const plain = await download(w, path);
    expect(plain.statusCode).toBe(302);
    expect(plain.headers.location).toBe(bucketUrl);

    const storageUrl = `/api/v1/tenant/applications/${w.applicationId}/release-storage`;
    const headers = { authorization: `Bearer ${w.operator}` };
    const put = await app.inject({
      method: 'PUT',
      url: storageUrl,
      headers,
      payload: { host: 'My-Bucket.s3.eu-west-1.amazonaws.com', region: 'eu-west-1', accessKeyId: 'AKIDRELEASEKEY', secretAccessKey: 'release-secret-value' },
    });
    expect(put.statusCode).toBe(200);
    const read = await app.inject({ method: 'GET', url: storageUrl, headers });
    for (const body of [put.body, read.body]) {
      expect(body).not.toContain('AKIDRELEASEKEY');
      expect(body).not.toContain('release-secret-value');
    }
    expect(read.json().data).toMatchObject({ host: 'my-bucket.s3.eu-west-1.amazonaws.com', region: 'eu-west-1' });
    const stored = await prisma.releaseStorage.findUniqueOrThrow({ where: { applicationId: w.applicationId } });
    expect(stored.credentialsCiphertext).not.toContain('release-secret-value');

    const signed = await download(w, path);
    expect(signed.statusCode).toBe(302);
    const location = new URL(signed.headers.location as string);
    expect(location.origin + location.pathname).toBe(bucketUrl);
    expect(location.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(location.searchParams.get('X-Amz-Credential')).toMatch(/^AKIDRELEASEKEY\/\d{8}\/eu-west-1\/s3\/aws4_request$/);
    expect(location.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);

    const lookalike = await readFeed(w, 'latest-linux.yml', rawKey, 'win-1');
    const unsigned = await download(w, lookalike.path);
    expect(unsigned.headers.location).toBe('https://my-bucket.s3.eu-west-1.amazonaws.com.evil.example/App-1.0.0.AppImage');
  });
});
