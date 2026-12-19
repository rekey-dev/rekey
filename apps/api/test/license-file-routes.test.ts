/**
 * Offline licence files on the wire: issued by verify, renewed by refresh,
 * refused once the machine or the licence loses its seat, and signed by keys
 * the public key list publishes, through a rotation.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptJson } from '../src/lib/secrets.js';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import {
  __resetForTests as resetLicenseFileKeys,
  getActiveLicenseFileKeySet,
} from '../src/lib/license-file-keys.js';
import { verifyLicenseFile, type LicenseFilePublicKeySet } from '../src/lib/license-file.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const DAY_MS = 24 * 60 * 60 * 1000;

describe('offline licence files', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function bootstrap(slug: string) {
    const tenant = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => r.json().data as { accessToken: string });
    const auth = { authorization: `Bearer ${tenant.accessToken}` };
    const application = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: auth,
        payload: { name: `App ${slug}`, slug, enableBilling: true },
      })
      .then((r) => r.json().data as { id: string });
    const key = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/api-keys`,
        headers: auth,
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => r.json().data as { rawKey: string });
    const endUser = await app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${key.rawKey}` },
        payload: { email: `eu-${slug}@example.com`, password: 'pw-one-two-three' },
      })
      .then((r) => r.json().data as { endUser: { id: string } });

    const issueLicense = async (payload: Record<string, unknown> = {}) => {
      const r = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/licenses`,
        headers: auth,
        payload: { endUserId: endUser.endUser.id, kind: 'PERPETUAL', ...payload },
      });
      expect(r.statusCode).toBe(201);
      return r.json().data as { license: { id: string }; rawKey: string };
    };
    const call = async (route: 'verify' | 'refresh' | 'deactivate', licenseKey: string, machineFingerprint: string) => {
      const r = await app.inject({
        method: 'POST',
        url: `/api/v1/licenses/${route}`,
        headers: { authorization: `Bearer ${key.rawKey}` },
        payload: { key: licenseKey, machineFingerprint },
      });
      expect(r.statusCode).toBe(200);
      return r.json().data as { ok: boolean; reason?: string; licenseFile?: Record<string, unknown> };
    };
    const revoke = (licenseId: string) =>
      app.inject({ method: 'DELETE', url: `/api/v1/tenant/applications/${application.id}/licenses/${licenseId}`, headers: auth });
    const blockMachine = async (fingerprint: string) => {
      const signIn = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        headers: { authorization: `Bearer ${key.rawKey}` },
        payload: { email: `eu-${slug}@example.com`, password: 'pw-one-two-three', device: { fingerprint } },
      });
      expect(signIn.statusCode).toBe(200);
      const { deviceId } = signIn.json().data as { deviceId: string };
      const block = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/end-users/${endUser.endUser.id}/devices/${deviceId}/block`,
        headers: auth,
        payload: {},
      });
      expect(block.statusCode).toBe(200);
    };
    return { applicationId: application.id, endUserId: endUser.endUser.id, issueLicense, call, revoke, blockMachine };
  }

  async function publishedKeys(): Promise<LicenseFilePublicKeySet[]> {
    const r = await app.inject({ method: 'GET', url: '/.well-known/license-file-keys.json' });
    expect(r.statusCode).toBe(200);
    return (r.json() as { keys: LicenseFilePublicKeySet[] }).keys;
  }

  it('verify returns a file bound to the machine that both signatures and the published keys accept', async () => {
    const b = await bootstrap('licfile-verify');
    const { license, rawKey } = await b.issueLicense();
    const result = await b.call('verify', rawKey, 'machine-1');
    expect(result.ok).toBe(true);
    const file = result.licenseFile!;
    expect(Object.keys(file).sort()).toEqual(
      [
        'applicationId', 'entitlements', 'fingerprint', 'graceUntil', 'issuedAt', 'kid', 'leaseUntil',
        'licenseId', 'policy', 'sig', 'subject', 'updatesUntil', 'v',
      ].sort(),
    );
    expect(file).toMatchObject({
      v: 1,
      licenseId: license.id,
      applicationId: b.applicationId,
      subject: `user:${b.endUserId}`,
      fingerprint: 'machine-1',
      policy: 'default',
      updatesUntil: null,
    });
    const issuedAt = Date.parse(file.issuedAt as string);
    expect(Date.parse(file.leaseUntil as string) - issuedAt).toBe(14 * DAY_MS);
    expect(Date.parse(file.graceUntil as string) - issuedAt).toBe(21 * DAY_MS);

    const publicKeys = await publishedKeys();
    expect(verifyLicenseFile(file, { profile: 'dual', publicKeys, fingerprint: 'machine-1', now: new Date() })).toMatchObject({
      ok: true,
    });
  });

  it('refresh renews the file only while the machine holds its seat', async () => {
    const b = await bootstrap('licfile-refresh');
    const { rawKey } = await b.issueLicense();
    await b.call('verify', rawKey, 'machine-1');

    const refreshed = await b.call('refresh', rawKey, 'machine-1');
    expect(refreshed.ok).toBe(true);
    expect(refreshed.licenseFile).toMatchObject({ fingerprint: 'machine-1' });

    expect(await b.call('refresh', rawKey, 'machine-never-activated')).toEqual({ ok: false, reason: 'not_activated' });

    await b.call('deactivate', rawKey, 'machine-1');
    expect(await b.call('refresh', rawKey, 'machine-1')).toEqual({ ok: false, reason: 'not_activated' });
  });

  it('a revoked licence gets no new file from refresh or verify', async () => {
    const b = await bootstrap('licfile-revoked');
    const { license, rawKey } = await b.issueLicense();
    await b.call('verify', rawKey, 'machine-1');
    await b.revoke(license.id);

    expect(await b.call('refresh', rawKey, 'machine-1')).toEqual({ ok: false, reason: 'revoked' });
    const verify = await b.call('verify', rawKey, 'machine-1');
    expect(verify).toMatchObject({ ok: false, reason: 'revoked' });
    expect(verify.licenseFile).toBeUndefined();
  });

  it("a banned holder's personal licence gets no new file", async () => {
    const b = await bootstrap('licfile-banned');
    const { rawKey } = await b.issueLicense();
    await b.call('verify', rawKey, 'machine-1');
    await prisma.endUser.update({ where: { id: b.endUserId }, data: { bannedAt: new Date() } });

    expect(await b.call('refresh', rawKey, 'machine-1')).toEqual({ ok: false, reason: 'suspended' });
  });

  it('never leases past the licence expiry', async () => {
    const b = await bootstrap('licfile-timed');
    const expiresAt = new Date(Date.now() + 3 * DAY_MS);
    expiresAt.setUTCMilliseconds(0);
    const { rawKey } = await b.issueLicense({ kind: 'TIMED', expiresAt: expiresAt.toISOString() });
    const file = (await b.call('verify', rawKey, 'machine-1')).licenseFile!;
    expect(Date.parse(file.leaseUntil as string)).toBe(expiresAt.getTime());
    expect(Date.parse(file.graceUntil as string)).toBe(expiresAt.getTime());
  });

  it('signs with a new key set after a rotation and keeps the old one published', async () => {
    const b = await bootstrap('licfile-rotate');
    const { rawKey } = await b.issueLicense();
    const before = (await b.call('verify', rawKey, 'machine-1')).licenseFile!;

    await prisma.licenseFileKeySet.updateMany({ where: { rotatedAt: null }, data: { rotatedAt: new Date() } });
    resetLicenseFileKeys();

    const after = (await b.call('refresh', rawKey, 'machine-1')).licenseFile!;
    expect(after.kid).not.toBe(before.kid);
    const publicKeys = await publishedKeys();
    expect(publicKeys[0]!.kid).toBe(after.kid);
    expect(publicKeys.map((k) => k.kid)).toContain(before.kid);
    for (const file of [before, after]) {
      expect(verifyLicenseFile(file, { profile: 'dual', publicKeys, fingerprint: 'machine-1', now: new Date() }).ok).toBe(
        true,
      );
    }
  });

  it("refresh refuses another application's licence and an expired one", async () => {
    const owner = await bootstrap('licfile-owner');
    const other = await bootstrap('licfile-other');
    const { license, rawKey } = await owner.issueLicense();
    await owner.call('verify', rawKey, 'machine-1');

    expect(await other.call('refresh', rawKey, 'machine-1')).toEqual({ ok: false, reason: 'wrong_application' });

    await prisma.license.update({ where: { id: license.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await owner.call('refresh', rawKey, 'machine-1')).toEqual({ ok: false, reason: 'expired' });
  });

  it('a blocked machine keeps its verify answer but gets no file from verify or refresh', async () => {
    const b = await bootstrap('licfile-blocked');
    const { rawKey } = await b.issueLicense();
    expect((await b.call('verify', rawKey, 'machine-1')).licenseFile).toBeDefined();
    await b.blockMachine('machine-1');

    const verify = await b.call('verify', rawKey, 'machine-1');
    expect(verify.ok).toBe(true);
    expect(verify.licenseFile).toBeUndefined();
    expect(await b.call('refresh', rawKey, 'machine-1')).toEqual({ ok: false, reason: 'device_blocked' });
  });

  it('verify still succeeds without a file when the key set cannot be read', async () => {
    const b = await bootstrap('licfile-unsignable');
    const { license, rawKey } = await b.issueLicense();
    const broken = await prisma.licenseFileKeySet.create({
      data: {
        kid: 'unreadable',
        ed25519PublicKey: 'x',
        mlDsa65PublicKey: 'x',
        privateKeysCiphertext: encryptJson({ ed25519: 'not a key', mlDsa65: 'not a key' }),
        createdAt: new Date(Date.now() + DAY_MS),
      },
    });
    resetLicenseFileKeys();
    try {
      const verify = await b.call('verify', rawKey, 'machine-1');
      expect(verify).toMatchObject({ ok: true, license: { id: license.id } });
      expect(verify.licenseFile).toBeUndefined();
    } finally {
      await prisma.licenseFileKeySet.delete({ where: { id: broken.id } });
      resetLicenseFileKeys();
    }
  });

  it('publishes only kid and the two public keys, cacheably', async () => {
    const r = await app.inject({ method: 'GET', url: '/.well-known/license-file-keys.json' });
    expect(r.headers['cache-control']).toBe('public, max-age=300');
    const { keys } = r.json() as { keys: Record<string, string>[] };
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(Object.keys(k).sort()).toEqual(['ed25519', 'kid', 'mlDsa65']);
      expect(Buffer.from(k.ed25519!, 'base64url')).toHaveLength(32);
      expect(Buffer.from(k.mlDsa65!, 'base64url')).toHaveLength(1952);
    }
  });

  it('replicas creating the first key set together leave exactly one active', async () => {
    await prisma.licenseFileKeySet.updateMany({ where: { rotatedAt: null }, data: { rotatedAt: new Date() } });
    const racers = Array.from({ length: 8 }, () => {
      resetLicenseFileKeys();
      return getActiveLicenseFileKeySet();
    });
    const kids = new Set((await Promise.all(racers)).map((k) => k.kid));
    expect(kids.size).toBe(1);
    expect(await prisma.licenseFileKeySet.count({ where: { rotatedAt: null } })).toBe(1);
  });
});
