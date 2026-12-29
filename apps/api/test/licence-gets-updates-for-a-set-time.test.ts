/**
 * "A year of updates": a licence the buyer keeps, which installs the releases
 * dated inside its update window and keeps working on those after it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512 } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const DAY = 86_400_000;

function build(version: string, releaseDate: string) {
  return {
    platform: 'windows',
    arch: 'x64',
    version,
    releaseDate,
    artifactUrl: `https://dl.example.com/App-Setup-${version}.exe`,
    sha512: sha512(version),
    size: 5,
  };
}

describe('a licence with an update window', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, register, readFeed } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('is offered the newest release inside the window, says so in its licence file, and moves on when extended', async () => {
    const w = await workspace('upd-window');
    const { license, rawKey } = await issueLicense(w, { kind: 'PERPETUAL', updatesUntil: '2026-06-30T23:59:59.000Z' });
    expect((await register(w, build('1.0.0', '2026-03-01T08:00:00.000Z'))).statusCode).toBeLessThan(300);
    expect((await register(w, build('2.0.0', '2026-09-01T08:00:00.000Z'))).statusCode).toBeLessThan(300);

    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/licenses/verify',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { key: rawKey, machineFingerprint: 'win-1' },
    });
    expect(verified.json().data).toMatchObject({ ok: true, licenseFile: { updatesUntil: '2026-06-30T23:59:59Z' } });
    expect((await readFeed(w, 'latest.yml', rawKey, 'win-1')).version).toBe('1.0.0');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/licenses/${license.id}`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { updatesUntil: '2027-06-30T23:59:59.000Z' },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect((await readFeed(w, 'latest.yml', rawKey, 'win-1')).version).toBe('2.0.0');
  });

  it('gets its window from the plan at purchase, and another from buying again, once per purchase', async () => {
    const w = await workspace('upd-plan');
    const base = `/api/v1/tenant/applications/${w.applicationId}`;
    const headers = { authorization: `Bearer ${w.operator}` };
    const made = await app.inject({ method: 'POST', url: `${base}/plans`, headers, payload: { slug: 'pro', name: 'Pro', kind: 'LICENSE', licenseKind: 'PERPETUAL', licenseUpdateDays: 365 } });
    expect(made.statusCode, made.body).toBeLessThan(300);
    expect(made.json().data.licenseUpdateDays).toBe(365);
    const plan = await prisma.plan.findFirstOrThrow({ where: { applicationId: w.applicationId, slug: 'pro' } });

    const sub = await prisma.subscription.create({ data: { applicationId: w.applicationId, endUserId: w.endUserId, planId: plan.id, status: 'ACTIVE' } });
    await entitlementsService.provision({ subscription: sub, purchaseRef: 'cs_first' });
    await entitlementsService.provision({ subscription: sub, purchaseRef: 'cs_first' });
    const issued = await prisma.license.findFirstOrThrow({ where: { applicationId: w.applicationId, planId: plan.id } });
    const firstEnd = issued.updatesUntil!.getTime();
    expect(Math.round((firstEnd - Date.now()) / DAY)).toBe(365);
    expect(issued.expiresAt).toBeNull();

    await entitlementsService.provision({ subscription: sub, purchaseRef: 'cs_renewal' });
    await entitlementsService.provision({ subscription: sub, purchaseRef: 'cs_renewal' });
    await entitlementsService.provision({ subscription: sub });
    const renewed = await prisma.license.findUniqueOrThrow({ where: { id: issued.id } });
    expect(renewed.updatesUntil!.getTime()).toBe(firstEnd + 365 * DAY);
    expect(await prisma.license.count({ where: { applicationId: w.applicationId, planId: plan.id } })).toBe(1);
  });

  it('is refused on a plan that sells no licence to keep', async () => {
    const w = await workspace('upd-refuse');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { slug: 'monthly', name: 'Monthly', kind: 'SUBSCRIPTION', licenseUpdateDays: 365 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PLAN_UPDATE_WINDOW_NOT_APPLICABLE');
  });
});
