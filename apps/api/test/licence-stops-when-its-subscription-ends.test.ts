/**
 * A licence handed out by a subscription plan works while the holder is
 * subscribed, stops when they are not, and works again when they come back.
 * A key bought outright is kept.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { licensesService } from '../src/modules/licenses/licenses.service.js';
import { refreshLicenseFile } from '../src/modules/licenses/license-file.service.js';

describe('a subscription plan licence', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let userId: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const post = async (method: 'POST' | 'PUT', path: string, payload: Record<string, unknown>) => {
    const r = await app.inject({ method, url: `/api/v1/tenant/applications/${appId}${path}`, headers: { authorization: `Bearer ${token}` }, payload });
    if (r.statusCode >= 300) throw new Error(`${path} ${r.statusCode}: ${r.body}`);
    return r.json().data as { id: string };
  };

  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `ls-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Ls', slug: `ls-${slug}`, enableBilling: true },
    });
    appId = (ac.json().data as { id: string }).id;
    userId = (await post('POST', '/end-users', { email: 'holder@example.com', password: 'pw-one-two-three' })).id;
  });

  async function planWithKey(slug: string, kind: 'SUBSCRIPTION' | 'LICENSE'): Promise<string> {
    await post('POST', '/plans', { slug, name: slug, kind, ...(kind === 'LICENSE' && { licenseKind: 'PERPETUAL' }) });
    if (kind === 'SUBSCRIPTION') await post('PUT', `/plans/${slug}/entitlements`, { kind: 'LICENSE', licenseKind: 'PERPETUAL' });
    return (await prisma.plan.findFirstOrThrow({ where: { applicationId: appId, slug } })).id;
  }

  async function subscribe(planId: string): Promise<string> {
    const sub = await prisma.subscription.create({ data: { applicationId: appId, endUserId: userId, planId, status: 'ACTIVE' } });
    await entitlementsService.provision({ subscription: sub });
    return sub.id;
  }

  async function keyFor(planId: string): Promise<string> {
    const licence = await prisma.license.findFirstOrThrow({ where: { applicationId: appId, planId } });
    return (await licensesService.currentKey(licence))!;
  }

  const check = (rawKey: string) => licensesService.verify({ applicationId: appId, rawKey, machineFingerprint: 'machine-a' });

  it('stops when the subscription ends, on a new check and on a refresh, and returns with it', async () => {
    const planId = await planWithKey('pro', 'SUBSCRIPTION');
    const subId = await subscribe(planId);
    const rawKey = await keyFor(planId);
    expect((await check(rawKey)).ok).toBe(true);

    await prisma.subscription.update({ where: { id: subId }, data: { status: 'CANCELED' } });
    expect(await check(rawKey)).toMatchObject({ ok: false, reason: 'expired' });
    const listed = await app.inject({ method: 'GET', url: `/api/v1/tenant/applications/${appId}/licenses`, headers: { authorization: `Bearer ${token}` } });
    expect(listed.json().data.items[0]).toMatchObject({ status: 'ACTIVE', subscriptionEnded: true });
    expect(await refreshLicenseFile({ applicationId: appId, rawKey, machineFingerprint: 'machine-a' })).toMatchObject({ ok: false, reason: 'expired' });

    const back = await prisma.subscription.update({ where: { id: subId }, data: { status: 'ACTIVE' } });
    await entitlementsService.provision({ subscription: back });
    expect(await keyFor(planId)).toBe(rawKey);
    expect((await check(rawKey)).ok).toBe(true);
    const again = await app.inject({ method: 'GET', url: `/api/v1/tenant/applications/${appId}/licenses`, headers: { authorization: `Bearer ${token}` } });
    expect(again.json().data.items[0].subscriptionEnded).toBeUndefined();
    expect(await prisma.license.count({ where: { applicationId: appId, planId } })).toBe(1);
  });

  it('keeps a key that was bought outright', async () => {
    const planId = await planWithKey('lifetime', 'LICENSE');
    const subId = await subscribe(planId);
    const rawKey = await keyFor(planId);
    await prisma.subscription.update({ where: { id: subId }, data: { status: 'CANCELED' } });
    expect((await check(rawKey)).ok).toBe(true);
  });

  it('leaves a key from before this rule alone until its subscription next renews', async () => {
    const planId = await planWithKey('pro', 'SUBSCRIPTION');
    const subId = await subscribe(planId);
    const rawKey = await keyFor(planId);
    await prisma.license.updateMany({ where: { applicationId: appId, planId }, data: { metadata: {} } });

    await prisma.subscription.update({ where: { id: subId }, data: { status: 'CANCELED' } });
    expect((await check(rawKey)).ok).toBe(true);

    const renewed = await prisma.subscription.update({ where: { id: subId }, data: { status: 'ACTIVE' } });
    await entitlementsService.provision({ subscription: renewed });
    await prisma.subscription.update({ where: { id: subId }, data: { status: 'CANCELED' } });
    expect(await check(rawKey)).toMatchObject({ ok: false, reason: 'expired' });
  });
});

describe('a timed licence on a plan that names no length', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('is issued to the end of the paid period, and each period moves it on', async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `tl-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    const headers = { authorization: `Bearer ${(su.json().data as { accessToken: string }).accessToken}` };
    const appId = ((await app.inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers, payload: { name: 'Tl', slug: `tl-${slug}`, enableBilling: true } })).json().data as { id: string }).id;
    const base = `/api/v1/tenant/applications/${appId}`;
    const userId = ((await app.inject({ method: 'POST', url: `${base}/end-users`, headers, payload: { email: 'timed@example.com', password: 'pw-one-two-three' } })).json().data as { id: string }).id;
    await app.inject({ method: 'POST', url: `${base}/plans`, headers, payload: { slug: 'monthly', name: 'Monthly', kind: 'SUBSCRIPTION' } });
    const put = await app.inject({ method: 'PUT', url: `${base}/plans/monthly/entitlements`, headers, payload: { kind: 'LICENSE', licenseKind: 'TIMED' } });
    expect(put.statusCode, put.body).toBeLessThan(300);
    const planId = (await prisma.plan.findFirstOrThrow({ where: { applicationId: appId, slug: 'monthly' } })).id;

    const first = new Date(Date.now() + 30 * 86_400_000);
    const sub = await prisma.subscription.create({ data: { applicationId: appId, endUserId: userId, planId, status: 'ACTIVE', currentPeriodEnd: first } });
    await entitlementsService.provision({ subscription: sub });
    const issued = await prisma.license.findFirstOrThrow({ where: { applicationId: appId, planId } });
    expect(issued.expiresAt?.getTime()).toBe(first.getTime());

    const second = new Date(Date.now() + 60 * 86_400_000);
    const renewed = await prisma.subscription.update({ where: { id: sub.id }, data: { currentPeriodEnd: second } });
    await entitlementsService.provision({ subscription: renewed });
    const after = await prisma.license.findUniqueOrThrow({ where: { id: issued.id } });
    expect(after.expiresAt?.getTime()).toBe(second.getTime());
  });
});
