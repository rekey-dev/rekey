/**
 * What each licence route answers for the same licence in the same state: a
 * blocked machine, a released seat, a revoked or expired licence, a banned
 * holder, a key from another Application. `/licenses/verify` keeps its 2.x
 * answers. Each case is a row of the table in docs/errors.md.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const MACHINE = 'win-1';

interface Verdicts {
  verify: { ok: boolean; reason?: string; hasFile: boolean };
  refresh: { ok: boolean; reason?: string };
  feed: { status: number; reason?: string };
  lemonSqueezy: { status: number; valid: boolean; error: string | null };
}

describe('licence refusals across routes', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, feed } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  /** One Windows build, one licence activated on MACHINE, and the License API switched on by an applied import. */
  async function activated(slug: string) {
    const w = await workspace(slug);
    const issued = await issueLicense(w);
    expect((await activate(w, issued.rawKey, MACHINE)).ok).toBe(true);
    const release = await register(w, {
      platform: 'windows',
      arch: 'x64',
      version: '1.0.0',
      artifactUrl: 'https://dl.example.com/App-Setup-1.0.0.exe',
      sha512: sha512(slug),
      size: 5,
    });
    expect(release.statusCode, release.body).toBe(201);
    await prisma.lemonSqueezyImportRun.create({
      data: { applicationId: w.applicationId, status: 'applied', startedBy: 'test' },
    });
    return { w, slug, ...issued };
  }

  /** Read-only routes first; verify last, because on a released seat it takes the seat again. */
  async function verdicts(w: Workspace, slug: string, rawKey: string): Promise<Verdicts> {
    const refresh = await app.inject({
      method: 'POST',
      url: '/api/v1/licenses/refresh',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { key: rawKey, machineFingerprint: MACHINE },
    });
    const feedRes = await feed(w, 'latest.yml', rawKey, MACHINE);
    const ls = await app.inject({
      method: 'POST',
      url: `/api/v1/lemon-squeezy/${slug}/v1/licenses/validate`,
      payload: { license_key: rawKey, instance_id: MACHINE },
    });
    const verify = await app.inject({
      method: 'POST',
      url: '/api/v1/licenses/verify',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { key: rawKey, machineFingerprint: MACHINE },
    });
    const v = verify.json().data as { ok: boolean; reason?: string; licenseFile?: unknown };
    const r = refresh.json().data as { ok: boolean; reason?: string };
    const lsBody = ls.json() as { valid: boolean; error: string | null };
    return {
      verify: { ok: v.ok, ...(v.reason !== undefined && { reason: v.reason }), hasFile: v.licenseFile !== undefined },
      refresh: { ok: r.ok, ...(r.reason !== undefined && { reason: r.reason }) },
      feed: {
        status: feedRes.statusCode,
        ...(feedRes.statusCode !== 200 && { reason: feedRes.json().error.details?.reason }),
      },
      lemonSqueezy: { status: ls.statusCode, valid: lsBody.valid, error: lsBody.error },
    };
  }

  it('gives a machine nothing new once an operator blocked it under any customer of the Application', async () => {
    const { w, slug, rawKey } = await activated('xr-blocked');
    const other = await prisma.endUser.create({
      data: { applicationId: w.applicationId, email: 'shared-machine@example.com', emailVerified: true, role: 'user' },
    });
    await prisma.device.create({
      data: { applicationId: w.applicationId, endUserId: other.id, fingerprint: MACHINE, status: 'BLOCKED', blockedAt: new Date() },
    });
    expect(await verdicts(w, slug, rawKey)).toEqual({
      verify: { ok: true, hasFile: false },
      refresh: { ok: false, reason: 'device_blocked' },
      feed: { status: 403, reason: 'device_blocked' },
      lemonSqueezy: { status: 200, valid: true, error: null },
    });
  });

  it('treats a released seat as not activated everywhere but verify, which takes it again', async () => {
    const { w, slug, rawKey } = await activated('xr-released');
    await prisma.licenseActivation.updateMany({ where: { applicationId: w.applicationId }, data: { releasedAt: new Date() } });
    expect(await verdicts(w, slug, rawKey)).toEqual({
      verify: { ok: true, hasFile: true },
      refresh: { ok: false, reason: 'not_activated' },
      feed: { status: 403, reason: 'not_activated' },
      lemonSqueezy: { status: 404, valid: false, error: 'instance_id not found.' },
    });
  });

  it('refuses a revoked licence everywhere', async () => {
    const { w, slug, rawKey } = await activated('xr-revoked');
    await prisma.license.updateMany({ where: { applicationId: w.applicationId }, data: { status: 'REVOKED', revokedAt: new Date() } });
    expect(await verdicts(w, slug, rawKey)).toEqual({
      verify: { ok: false, reason: 'revoked', hasFile: false },
      refresh: { ok: false, reason: 'revoked' },
      feed: { status: 403, reason: 'revoked' },
      lemonSqueezy: { status: 400, valid: false, error: 'This license key is disabled.' },
    });
  });

  it('refuses an expired licence everywhere', async () => {
    const { w, slug, rawKey } = await activated('xr-expired');
    await prisma.license.updateMany({ where: { applicationId: w.applicationId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await verdicts(w, slug, rawKey)).toEqual({
      verify: { ok: false, reason: 'expired', hasFile: false },
      refresh: { ok: false, reason: 'expired' },
      feed: { status: 403, reason: 'expired' },
      lemonSqueezy: { status: 400, valid: false, error: 'This license key is expired.' },
    });
  });

  it("refuses a banned holder's personal licence everywhere", async () => {
    const { w, slug, rawKey } = await activated('xr-banned');
    await prisma.endUser.update({ where: { id: w.endUserId }, data: { bannedAt: new Date() } });
    expect(await verdicts(w, slug, rawKey)).toEqual({
      verify: { ok: false, reason: 'suspended', hasFile: false },
      refresh: { ok: false, reason: 'suspended' },
      feed: { status: 403, reason: 'suspended' },
      lemonSqueezy: { status: 400, valid: false, error: 'This license key is disabled.' },
    });
  });

  it("refuses another Application's key: the verify family names it, the feed and the License API call it unknown", async () => {
    const { rawKey } = await activated('xr-owner');
    const { w, slug } = await activated('xr-caller');
    expect(await verdicts(w, slug, rawKey)).toEqual({
      verify: { ok: false, reason: 'wrong_application', hasFile: false },
      refresh: { ok: false, reason: 'wrong_application' },
      feed: { status: 403, reason: 'unknown' },
      lemonSqueezy: { status: 404, valid: false, error: 'license_key not found.' },
    });
  });
});
