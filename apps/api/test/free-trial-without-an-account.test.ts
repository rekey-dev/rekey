/**
 * A licence plan's free trial on one machine: no account, one per machine and
 * product, a signed file the shipped clients read as a trial, and daily caps.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { verifyLicenseFile } from '../src/lib/license-file.js';
import {
  NEW_TRIALS_PER_ADDRESS_A_DAY,
  NEW_TRIALS_PER_APPLICATION_A_DAY,
} from '../src/modules/licenses/license-trials.service.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const DAY = 86_400_000;

describe('a free trial without an account', () => {
  let app: FastifyInstance;
  let w: Workspace;
  let publicKey: string;
  const { workspace, issueLicense, activate } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    w = await workspace('trial');
    publicKey = (await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } })).publicKey;
    expect((await makePlan({ slug: 'pro', licenseTrialDays: 14 })).statusCode).toBe(201);
  });

  const operator = () => ({ authorization: `Bearer ${w.operator}` });
  const makePlan = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans`,
      headers: operator(),
      payload: { name: 'Pro', kind: 'LICENSE', licenseKind: 'PERPETUAL', ...payload },
    });
  const start = (fingerprint: string, planSlug = 'pro', remoteAddress = '198.51.100.7') =>
    app.inject({
      method: 'POST',
      url: '/api/v1/licenses/trial',
      headers: { authorization: `Bearer ${publicKey}` },
      remoteAddress,
      payload: { planSlug, fingerprint, label: 'Studio Mac' },
    });
  const endTrial = (fingerprint: string) =>
    prisma.licenseTrial.updateMany({ where: { fingerprint }, data: { expiresAt: new Date(Date.now() - 1000) } });

  it('starts on the first call and keeps its end date on every later one', async () => {
    const first = await start('m-1');
    expect(first.statusCode, first.body).toBe(200);
    const { trial, licenseFile } = first.json().data;
    expect(first.json().data.ok).toBe(true);
    expect(Date.parse(trial.expiresAt) - Date.parse(trial.startedAt)).toBe(14 * DAY);
    expect(licenseFile).toMatchObject({ policy: 'trial', fingerprint: 'm-1', applicationId: w.applicationId });

    const again = await start('m-1');
    expect(again.json().data.trial).toEqual(trial);
    expect(again.json().data.licenseFile.leaseUntil).toBe(licenseFile.leaseUntil);
    expect(await prisma.licenseTrial.count()).toBe(1);
  });

  it("signs a file that verifies with the deployment's public keys, carries the plan's features, and ends with the trial", async () => {
    const feature = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans/pro/entitlements`,
      headers: operator(),
      payload: { kind: 'FEATURE', key: 'pro_export', valueType: 'BOOL', value: 'true' },
    });
    expect(feature.statusCode, feature.body).toBeLessThan(300);
    const { trial, licenseFile } = (await start('m-1')).json().data;
    const keys = await app.inject({ method: 'GET', url: '/.well-known/license-file-keys.json' });
    const publicKeys = keys.json().keys ?? keys.json().data?.keys ?? keys.json();
    const at = (now: Date) => verifyLicenseFile(licenseFile, { profile: 'dual', publicKeys, fingerprint: 'm-1', now });
    expect(at(new Date()).ok).toBe(true);
    expect(at(new Date(trial.expiresAt))).toMatchObject({ ok: false, code: 'LICENSE_FILE_LEASE_EXPIRED' });
    expect(licenseFile.graceUntil).toBe(licenseFile.leaseUntil);
    expect(licenseFile.entitlements).toMatchObject({ pro_export: true });
  });

  it('is refused for good once it has ended, with a link to buy when the hosted portal is on', async () => {
    await start('m-1');
    await endTrial('m-1');
    const ended = await start('m-1');
    expect(ended.statusCode).toBe(403);
    expect(ended.json().error).toMatchObject({ code: 'LICENSE_TRIAL_ENDED', details: { planSlug: 'pro', buyUrl: null } });

    await prisma.application.update({
      where: { id: w.applicationId },
      data: { hostedPortalEnabled: true, portalDomain: 'buy.example.com', portalDomainVerifiedAt: new Date() },
    });
    expect((await start('m-1')).json().error.details.buyUrl).toBe('https://buy.example.com/plans/pro');
  });

  it('is one per machine whichever plan is asked for, and separate per product', async () => {
    await makePlan({ slug: 'studio', licenseTrialDays: 30 });
    const { trial } = (await start('m-1')).json().data;
    expect((await start('m-1', 'studio')).json().data.trial).toEqual(trial);
    await endTrial('m-1');
    expect((await start('m-1', 'studio')).json().error.code).toBe('LICENSE_TRIAL_ENDED');

    const other = await workspace('trial-other');
    const otherApp = await prisma.application.findUniqueOrThrow({ where: { id: other.applicationId } });
    await prisma.plan.create({
      data: { applicationId: other.applicationId, slug: 'pro', name: 'Pro', kind: 'LICENSE', licenseKind: 'PERPETUAL', licenseTrialDays: 7 },
    });
    publicKey = otherApp.publicKey;
    expect((await start('m-1')).statusCode).toBe(200);
  });

  it('starts one trial when a machine asks several times at once', async () => {
    const answers = await Promise.all(Array.from({ length: 6 }, () => start('m-1')));
    expect(answers.map((r) => r.statusCode)).toEqual(Array(6).fill(200));
    expect(new Set(answers.map((r) => r.json().data.trial.expiresAt)).size).toBe(1);
  });

  it('caps new trials per address and per product, and leaves started ones alone', async () => {
    for (let i = 0; i < NEW_TRIALS_PER_ADDRESS_A_DAY; i++) expect((await start(`m-${i}`)).statusCode).toBe(200);
    const refused = await start('m-extra');
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe('LICENSE_TRIAL_LIMIT_REACHED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(80_000);
    expect((await start('m-0')).statusCode).toBe(200);
    expect((await start('m-extra', 'pro', '203.0.113.9')).statusCode).toBe(200);

    const plan = await prisma.plan.findFirstOrThrow({ where: { applicationId: w.applicationId } });
    await prisma.licenseTrial.createMany({
      data: Array.from({ length: NEW_TRIALS_PER_APPLICATION_A_DAY }, (_, i) => ({
        applicationId: w.applicationId,
        planId: plan.id,
        fingerprint: `flood-${i}`,
        expiresAt: new Date(Date.now() + DAY),
      })),
    });
    expect((await start('m-late', 'pro', '192.0.2.44')).json().error.code).toBe('LICENSE_TRIAL_LIMIT_REACHED');
    await prisma.licenseTrial.updateMany({ data: { startedAt: new Date(Date.now() - 2 * DAY) } });
    expect((await start('m-late', 'pro', '192.0.2.44')).statusCode).toBe(200);
  });

  it('needs an active licence plan that offers one', async () => {
    await makePlan({ slug: 'no-trial' });
    expect((await start('m-1', 'no-trial')).json().error.code).toBe('LICENSE_TRIAL_NOT_OFFERED');
    expect((await start('m-1', 'missing')).statusCode).toBe(404);
    await prisma.plan.updateMany({ where: { slug: 'pro' }, data: { active: false } });
    expect((await start('m-1')).json().error.code).toBe('LICENSE_TRIAL_NOT_OFFERED');
    expect(await prisma.licenseTrial.count()).toBe(0);
  });

  it('is refused on a machine an operator blocked', async () => {
    await prisma.device.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, fingerprint: 'm-1', status: 'BLOCKED' },
    });
    const res = await start('m-1');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('DEVICE_BLOCKED');
  });

  it("takes no seat, is no licence, and is in the operator's own list", async () => {
    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 1 });
    await start('m-1');
    await start('m-2');
    expect((await activate(w, rawKey, 'm-3')).ok).toBe(true);
    expect(await prisma.license.count()).toBe(1);
    expect(await prisma.licenseActivation.count()).toBe(1);

    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/license-trials?limit=1`,
      headers: operator(),
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data.page.total).toBe(2);
    expect(list.json().data.items).toEqual([
      expect.objectContaining({ machineFingerprint: 'm-2', planSlug: 'pro', label: 'Studio Mac' }),
    ]);
    expect(list.body).not.toContain('ipHash');
  });

  it('is set and withdrawn on a licence plan only', async () => {
    const patch = (slug: string, licenseTrialDays: number | null) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenant/applications/${w.applicationId}/plans/${slug}`,
        headers: operator(),
        payload: { licenseTrialDays },
      });
    expect((await patch('pro', 30)).json().data.licenseTrialDays).toBe(30);
    expect((await patch('pro', null)).json().data.licenseTrialDays).toBeNull();
    const wrongKind = await makePlan({ slug: 'monthly', kind: 'SUBSCRIPTION', licenseKind: undefined, licenseTrialDays: 14 });
    expect(wrongKind.json().error.code).toBe('PLAN_LICENSE_TRIAL_NOT_APPLICABLE');
  });

  it("loses the machine's name when its owner is erased, and still counts as used", async () => {
    await prisma.device.create({ data: { applicationId: w.applicationId, endUserId: w.endUserId, fingerprint: 'm-1' } });
    await start('m-1');
    const erased = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/end-users/${w.endUserId}?erasure=true`,
      headers: operator(),
    });
    expect(erased.statusCode, erased.body).toBe(200);
    expect(await prisma.licenseTrial.findFirstOrThrow()).toMatchObject({ fingerprint: 'm-1', label: null, ipHash: null });
  });
});
