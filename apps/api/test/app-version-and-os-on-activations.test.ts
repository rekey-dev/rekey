/**
 * The app version and operating system an installed app reports on verify and
 * refresh: kept on the activation, tidied, listed, and cleared on erasure.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type IssuedLicense, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

describe('the app version and OS on an activation', () => {
  let app: FastifyInstance;
  let w: Workspace;
  let issued: IssuedLicense;
  const { workspace, issueLicense } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    w = await workspace('app-details');
    issued = await issueLicense(w);
  });

  async function call(route: 'verify' | 'refresh', details: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/licenses/${route}`,
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { key: issued.rawKey, machineFingerprint: 'm-1', ...details },
    });
    expect(res.json().data, res.body).toMatchObject({ ok: true });
    const { appVersion, os } = await prisma.licenseActivation.findFirstOrThrow();
    return { appVersion, os };
  }

  it('is stored on the first verify, a later one, and a refresh, and kept when a call leaves it out', async () => {
    expect(await call('verify', { appVersion: '1.0.0', os: 'windows' })).toEqual({ appVersion: '1.0.0', os: 'windows' });
    expect(await call('verify', { appVersion: '1.1.0' })).toEqual({ appVersion: '1.1.0', os: 'windows' });
    expect(await call('refresh', { appVersion: '1.2.0', os: 'darwin' })).toEqual({ appVersion: '1.2.0', os: 'darwin' });
    expect(await call('refresh')).toEqual({ appVersion: '1.2.0', os: 'darwin' });
  });

  it('is null for an app that reports nothing', async () => {
    expect(await call('verify')).toEqual({ appVersion: null, os: null });
  });

  it('is trimmed, cut and stripped of markup rather than refused', async () => {
    expect(await call('verify', { appVersion: `  2.0.0-beta.1+${'9'.repeat(200)}`, os: '<b>win</b>\n dows' })).toEqual({
      appVersion: `2.0.0-beta.1+${'9'.repeat(51)}`,
      os: 'bwin/b dows',
    });
    expect(await call('verify', { appVersion: '   ', os: '😀' })).toMatchObject({ os: 'bwin/b dows' });
  });

  it("is in the operator's list and the export, and erasure clears it", async () => {
    await call('verify', { appVersion: '1.0.0', os: 'linux' });
    const headers = { authorization: `Bearer ${w.operator}` };
    const base = `/api/v1/tenant/applications/${w.applicationId}`;
    const list = await app.inject({ method: 'GET', url: `${base}/licenses/${issued.license.id}/activations`, headers });
    expect(list.json().data.items).toEqual([expect.objectContaining({ appVersion: '1.0.0', os: 'linux' })]);
    const exported = await app.inject({ method: 'GET', url: `${base}/end-users/${w.endUserId}/export`, headers });
    expect(exported.json().licenses[0].activations[0]).toMatchObject({ appVersion: '1.0.0', os: 'linux' });

    const erased = await app.inject({ method: 'DELETE', url: `${base}/end-users/${w.endUserId}?erasure=true`, headers });
    expect(erased.statusCode, erased.body).toBe(200);
    expect(await prisma.licenseActivation.findFirstOrThrow()).toMatchObject({ appVersion: null, os: null });
  });
});
