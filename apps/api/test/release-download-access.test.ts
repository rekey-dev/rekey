/**
 * Who gets a download link from `POST /api/v1/releases/downloads`: a licence
 * activated on the calling machine by default, anyone holding the publishable
 * key once the Application is set to PUBLIC, and never for a build behind an
 * entitlement key the caller's licence does not hold.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const build = (version: string, file: string, over: Record<string, unknown> = {}) => ({
  platform: 'windows',
  arch: 'x64',
  version,
  artifactUrl: `https://dl.example.com/${file}`,
  sha512: sha512(file),
  size: 21,
  ...over,
});
const WINDOWS = { channel: 'latest', platform: 'windows', arch: 'x64' };

describe('release download access', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, patchRelease, setDownloadAccess, requestDownload } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  /** The request an installed app makes: the publishable key that ships inside it, and nothing else. */
  async function withPublishableKey(w: Workspace, payload: Record<string, unknown>): Promise<LightMyRequestResponse> {
    const { publicKey } = await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } });
    return app.inject({
      method: 'POST',
      url: '/api/v1/releases/downloads',
      headers: { authorization: `Bearer ${publicKey}` },
      payload,
    });
  }

  async function licensedMachine(slug: string) {
    const w = await workspace(slug);
    const { rawKey, license } = await issueLicense(w);
    expect((await activate(w, rawKey, 'win-1')).ok).toBe(true);
    return { w, license, licence: { rawKey, machineFingerprint: 'win-1' } };
  }

  function expectLicenceRequired(res: LightMyRequestResponse) {
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.code).toBe('RELEASE_DOWNLOAD_LICENSE_REQUIRED');
    expect(res.body).not.toContain('dl.example.com');
  }

  function expectNotFound(res: LightMyRequestResponse) {
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error.code).toBe('RELEASE_NOT_FOUND');
    expect(res.body).not.toContain('dl.example.com');
  }

  it('is LICENSE until an operator sets it, and only the two modes exist', async () => {
    const w = await workspace('dl-setting');
    const url = `/api/v1/tenant/applications/${w.applicationId}/release-settings`;
    const headers = { authorization: `Bearer ${w.operator}` };
    expect((await app.inject({ method: 'GET', url, headers })).json().data).toEqual({ releaseDownloadAccess: 'LICENSE', releaseAccountAccess: false });

    const set = await setDownloadAccess(w, 'PUBLIC');
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().data).toEqual({ releaseDownloadAccess: 'PUBLIC', releaseAccountAccess: false });
    expect((await app.inject({ method: 'GET', url, headers })).json().data).toEqual({ releaseDownloadAccess: 'PUBLIC', releaseAccountAccess: false });

    expect((await setDownloadAccess(w, 'EVERYONE')).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url, payload: { releaseDownloadAccess: 'PUBLIC' } })).statusCode).toBe(401);
    const other = await workspace('dl-setting-other');
    const foreign = await app.inject({
      method: 'PATCH',
      url,
      headers: { authorization: `Bearer ${other.operator}` },
      payload: { releaseDownloadAccess: 'LICENSE' },
    });
    expect(foreign.statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url, headers })).json().data).toEqual({ releaseDownloadAccess: 'PUBLIC', releaseAccountAccess: false });
  });

  it('does not put the setting in what the Application key reads about itself', async () => {
    const w = await workspace('dl-setting-private');
    await setDownloadAccess(w, 'PUBLIC');
    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${w.secretKey}` } });
    expect(me.statusCode).toBe(200);
    expect(me.body).not.toContain('releaseDownloadAccess');
    expect(me.body).not.toContain('releaseAccountAccess');
  });

  it('in LICENSE mode gives a link only to a licence activated on the calling machine', async () => {
    const { w, licence } = await licensedMachine('dl-license');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));

    expectLicenceRequired(await withPublishableKey(w, WINDOWS));
    expectLicenceRequired(await requestDownload(w, WINDOWS));

    const granted = await requestDownload(w, WINDOWS, licence);
    expect(granted.statusCode, granted.body).toBe(200);
    expect(granted.headers['cache-control']).toBe('no-store');
    expect(granted.json().data).toEqual({
      url: 'https://dl.example.com/App-Setup-1.0.0.exe',
      expiresAt: null,
      fileName: 'App-Setup-1.0.0.exe',
      signature: null,
      size: 21,
      sha512: sha512('App-Setup-1.0.0.exe'),
      version: '1.0.0',
    });

    const notActivated = await requestDownload(w, WINDOWS, { ...licence, machineFingerprint: 'another-machine' });
    expect(notActivated.statusCode).toBe(403);
    expect(notActivated.json().error).toMatchObject({ code: 'RELEASE_LICENSE_REFUSED', details: { reason: 'not_activated' } });
    const unknown = await requestDownload(w, WINDOWS, { ...licence, rawKey: 'not-a-licence-key' });
    expect(unknown.json().error).toMatchObject({ code: 'RELEASE_LICENSE_REFUSED', details: { reason: 'unknown' } });
    const halfHeaders = await app.inject({
      method: 'POST',
      url: '/api/v1/releases/downloads',
      headers: { authorization: `Bearer ${w.secretKey}`, 'x-rekey-license-key': licence.rawKey },
      payload: WINDOWS,
    });
    expect(halfHeaders.statusCode).toBe(400);
  });

  it.each([
    ['revoked', (licenseId: string) => prisma.license.update({ where: { id: licenseId }, data: { status: 'REVOKED' } })],
    ['expired', (licenseId: string) => prisma.license.update({ where: { id: licenseId }, data: { expiresAt: new Date(Date.now() - 1000) } })],
  ])('refuses a %s licence in either mode', async (reason, end) => {
    const { w, license, licence } = await licensedMachine(`dl-${reason}`);
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    await end(license.id);
    for (const mode of ['LICENSE', 'PUBLIC']) {
      await setDownloadAccess(w, mode);
      const res = await requestDownload(w, WINDOWS, licence);
      expect(res.statusCode, `${mode} ${res.body}`).toBe(403);
      expect(res.json().error).toMatchObject({ code: 'RELEASE_LICENSE_REFUSED', details: { reason } });
    }
  });

  it('refuses a blocked device and the licence of a suspended holder', async () => {
    const { w, licence } = await licensedMachine('dl-blocked');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    await prisma.endUser.update({ where: { id: w.endUserId }, data: { bannedAt: new Date() } });
    expect((await requestDownload(w, WINDOWS, licence)).json().error.details).toEqual({ reason: 'suspended' });
    await prisma.endUser.update({ where: { id: w.endUserId }, data: { bannedAt: null } });
    await prisma.device.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, fingerprint: 'win-1', status: 'BLOCKED', blockedAt: new Date() },
    });
    expect((await requestDownload(w, WINDOWS, licence)).json().error.details).toEqual({ reason: 'device_blocked' });
  });

  it('in PUBLIC mode gives a link for the publishable key alone', async () => {
    const w = await workspace('dl-public');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, build('1.1.0', 'App%20Setup-1.1.0.exe'));
    expectLicenceRequired(await withPublishableKey(w, WINDOWS));
    await setDownloadAccess(w, 'PUBLIC');

    const newest = await withPublishableKey(w, WINDOWS);
    expect(newest.statusCode, newest.body).toBe(200);
    expect(newest.json().data).toMatchObject({
      url: 'https://dl.example.com/App%20Setup-1.1.0.exe',
      fileName: 'App Setup-1.1.0.exe',
      version: '1.1.0',
    });
    const named = await withPublishableKey(w, { ...WINDOWS, version: '1.0.0' });
    expect(named.json().data).toMatchObject({ version: '1.0.0', fileName: 'App-Setup-1.0.0.exe' });
    const defaultChannel = await withPublishableKey(w, { platform: 'windows', arch: 'x64' });
    expect(defaultChannel.json().data.version).toBe('1.1.0');

    expectNotFound(await withPublishableKey(w, { ...WINDOWS, version: '7.0.0' }));
    expectNotFound(await withPublishableKey(w, { ...WINDOWS, arch: 'arm64' }));
    expectNotFound(await withPublishableKey(w, { ...WINDOWS, channel: 'beta' }));
    expect((await withPublishableKey(w, { ...WINDOWS, platform: 'plan9' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/releases/downloads', payload: WINDOWS })).statusCode).toBe(401);

    await setDownloadAccess(w, 'LICENSE');
    expectLicenceRequired(await withPublishableKey(w, WINDOWS));
  });

  it('never gives a draft or a withdrawn release, in either mode', async () => {
    const { w, licence } = await licensedMachine('dl-status');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, build('2.0.0', 'App-Setup-2.0.0.exe', { status: 'DRAFT' }));
    const pulled = (await register(w, build('3.0.0', 'App-Setup-3.0.0.exe'))).json().data as { id: string };
    await patchRelease(w, pulled.id, { status: 'WITHDRAWN' });

    for (const mode of ['LICENSE', 'PUBLIC']) {
      await setDownloadAccess(w, mode);
      const callers = mode === 'PUBLIC' ? [undefined, licence] : [licence];
      for (const caller of callers) {
        expect((await requestDownload(w, WINDOWS, caller)).json().data.version, mode).toBe('1.0.0');
        expectNotFound(await requestDownload(w, { ...WINDOWS, version: '2.0.0' }, caller));
        expectNotFound(await requestDownload(w, { ...WINDOWS, version: '3.0.0' }, caller));
      }
    }
  });

  it('gives a build behind an entitlement key only to a licence that holds it, in either mode', async () => {
    const { w, license, licence } = await licensedMachine('dl-entitled');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, build('2.0.0', 'App-Pro-Setup-2.0.0.exe', { entitlementKey: 'pro' }));
    await setDownloadAccess(w, 'PUBLIC');

    expect((await withPublishableKey(w, WINDOWS)).json().data.version).toBe('1.0.0');
    expectNotFound(await withPublishableKey(w, { ...WINDOWS, version: '2.0.0' }));
    expect((await requestDownload(w, WINDOWS, licence)).json().data.version).toBe('1.0.0');
    expectNotFound(await requestDownload(w, { ...WINDOWS, version: '2.0.0' }, licence));

    await prisma.license.update({ where: { id: license.id }, data: { entitlementKey: 'pro' } });
    for (const mode of ['PUBLIC', 'LICENSE']) {
      await setDownloadAccess(w, mode);
      const pro = await requestDownload(w, WINDOWS, licence);
      expect(pro.json().data, mode).toMatchObject({ version: '2.0.0', fileName: 'App-Pro-Setup-2.0.0.exe' });
    }
  });

  it('asks for the format when a version has several files for the architecture', async () => {
    const w = await workspace('dl-format');
    await setDownloadAccess(w, 'PUBLIC');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    await register(w, build('1.0.0', 'App-1.0.0.msi'));

    const ambiguous = await requestDownload(w, WINDOWS);
    expect(ambiguous.statusCode, ambiguous.body).toBe(409);
    expect(ambiguous.json().error).toMatchObject({
      code: 'RELEASE_DOWNLOAD_FORMAT_REQUIRED',
      fix: 'Send "format" as one of: exe, msi.',
      details: { formats: ['exe', 'msi'] },
    });
    expect(ambiguous.body).not.toContain('dl.example.com');
    expect((await requestDownload(w, { ...WINDOWS, format: 'msi' })).json().data.fileName).toBe('App-1.0.0.msi');
    expectNotFound(await requestDownload(w, { ...WINDOWS, format: 'zip' }));
  });

  it('refuses the sixty-first request in a minute from one address to one Application', async () => {
    const w = await workspace('dl-limit');
    await setDownloadAccess(w, 'PUBLIC');
    await register(w, build('1.0.0', 'App-Setup-1.0.0.exe'));
    process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = '1';
    let enforced: FastifyInstance;
    try {
      enforced = await buildApp({ logger: false });
      await enforced.ready();
    } finally {
      delete process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
    }
    try {
      const ask = (remoteAddress: string) =>
        enforced.inject({
          method: 'POST',
          url: '/api/v1/releases/downloads',
          headers: { authorization: `Bearer ${w.secretKey}` },
          payload: WINDOWS,
          remoteAddress,
        });
      const codes: number[] = [];
      for (let i = 0; i < 61; i++) codes.push((await ask('203.0.113.60')).statusCode);
      expect(codes.slice(0, 60).every((code) => code === 200)).toBe(true);
      expect(codes[60]).toBe(429);
      expect((await ask('203.0.113.61')).statusCode).toBe(200);
    } finally {
      await enforced.close();
    }
  });

  it('presigns the link for five minutes when the artefact is on the configured storage host', async () => {
    const w = await workspace('dl-presign');
    await setDownloadAccess(w, 'PUBLIC');
    const bucketUrl = 'https://my-bucket.s3.eu-west-1.amazonaws.com/App-Setup-1.0.0.exe';
    await register(w, build('1.0.0', 'ignored.exe', { artifactUrl: bucketUrl }));
    const put = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-storage`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { host: 'my-bucket.s3.eu-west-1.amazonaws.com', region: 'eu-west-1', accessKeyId: 'AKIDRELEASEKEY', secretAccessKey: 'release-secret-value' },
    });
    expect(put.statusCode).toBe(200);

    const before = Date.now();
    const res = await requestDownload(w, WINDOWS);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('release-secret-value');
    const { url, expiresAt } = res.json().data as { url: string; expiresAt: string };
    const signed = new URL(url);
    expect(signed.origin + signed.pathname).toBe(bucketUrl);
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(expiresAt) - before).toBeGreaterThanOrEqual(300_000);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
  });
});
