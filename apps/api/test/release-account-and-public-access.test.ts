/**
 * Update checks and downloads without a licence: a signed-in account when the
 * operator turns account access on, and anyone with the app's key when
 * downloads are public. And a licence plan whose only rows are features still
 * issues its licence.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { load } from 'js-yaml';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type UpdateInfo, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const bundle = (version: string, over: Record<string, unknown> = {}) => ({
  platform: 'windows',
  arch: 'x64',
  version,
  artifactUrl: `https://dl.example.com/App_${version}_x64-setup.exe`,
  sha512: sha512(version),
  size: 21,
  signature: `c2lnbmF0dXJl${version.replace(/\./g, '')}==`,
  ...over,
});

describe('update access without a licence', () => {
  let app: FastifyInstance;
  const { workspace, register, setDownloadAccess, download } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const op = (w: Workspace) => ({ authorization: `Bearer ${w.operator}` });

  async function userToken(w: Workspace, slug: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { email: `eu-${slug}@example.com`, password: 'pw-one-two-three' },
    });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { accessToken: string }).accessToken;
  }

  function settings(w: Workspace, payload: Record<string, unknown>): Promise<LightMyRequestResponse> {
    return app.inject({ method: 'PATCH', url: `/api/v1/tenant/applications/${w.applicationId}/release-settings`, headers: op(w), payload });
  }

  function tauri(w: Workspace, headers: Record<string, string>): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'GET',
      url: '/api/v1/releases/tauri/latest/windows/x86_64/0.1.0',
      headers: { authorization: `Bearer ${w.secretKey}`, ...headers },
    });
  }

  function feed(w: Workspace, headers: Record<string, string>): Promise<LightMyRequestResponse> {
    return app.inject({ method: 'GET', url: '/api/v1/releases/feed/latest.yml', headers: { authorization: `Bearer ${w.secretKey}`, ...headers } });
  }

  async function subscribeWithFeature(w: Workspace, feature: string): Promise<void> {
    const plan = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans`,
      headers: op(w),
      payload: { slug: `plan-${feature}`, name: 'Paid', kind: 'SUBSCRIPTION' },
    });
    expect(plan.statusCode, plan.body).toBe(201);
    const row = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans/plan-${feature}/entitlements`,
      headers: op(w),
      payload: { kind: 'FEATURE', key: feature, value: 'true', valueType: 'BOOL' },
    });
    expect(row.statusCode, row.body).toBeLessThan(300);
    await prisma.subscription.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, planId: (plan.json().data as { id: string }).id, status: 'ACTIVE', provider: 'stripe' },
    });
  }

  it('reports and changes both settings, each on its own', async () => {
    const w = await workspace('access-settings');
    const url = `/api/v1/tenant/applications/${w.applicationId}/release-settings`;
    expect((await app.inject({ method: 'GET', url, headers: op(w) })).json().data).toEqual({
      releaseDownloadAccess: 'LICENSE',
      releaseAccountAccess: false,
    });
    expect((await settings(w, { releaseAccountAccess: true })).json().data).toEqual({ releaseDownloadAccess: 'LICENSE', releaseAccountAccess: true });
    expect((await setDownloadAccess(w, 'PUBLIC')).json().data).toEqual({ releaseDownloadAccess: 'PUBLIC', releaseAccountAccess: true });
    expect((await settings(w, {})).statusCode).toBe(400);
  });

  it('refuses a request with no licence while downloads are licence-only, and a user token while account access is off', async () => {
    const w = await workspace('access-closed');
    await register(w, bundle('1.0.0'));
    const none = await tauri(w, {});
    expect(none.statusCode).toBe(403);
    expect(none.json().error.code).toBe('RELEASE_DOWNLOAD_LICENSE_REQUIRED');
    const token = await userToken(w, 'access-closed');
    const off = await tauri(w, { 'x-rekey-user-token': token });
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe('RELEASE_ACCOUNT_ACCESS_OFF');
  });

  it('serves a signed-in account, offering a gated release only when its plan grants that key', async () => {
    const w = await workspace('access-account');
    await settings(w, { releaseAccountAccess: true });
    await register(w, bundle('1.0.0'));
    await register(w, bundle('2.0.0', { entitlementKey: 'pro' }));
    const token = await userToken(w, 'access-account');

    const free = await tauri(w, { 'x-rekey-user-token': token, 'x-rekey-install-id': 'install-0001' });
    expect(free.statusCode, free.body).toBe(200);
    expect(free.json().version).toBe('1.0.0');

    await subscribeWithFeature(w, 'pro');
    const paid = await feed(w, { 'x-rekey-user-token': token });
    expect(paid.statusCode, paid.body).toBe(200);
    const info = load(paid.body) as UpdateInfo;
    expect(info.version).toBe('2.0.0');

    const got = await download(w, info.files[0]!.url);
    expect(got.statusCode, got.body).toBe(302);
    expect(got.headers.location).toBe('https://dl.example.com/App_2.0.0_x64-setup.exe');
    // An updater forwards request headers to the storage host, so a download carrying the token is refused.
    expect((await download(w, info.files[0]!.url, { 'x-rekey-user-token': token })).statusCode).toBe(400);

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/releases',
      headers: { authorization: `Bearer ${w.secretKey}`, 'x-rekey-user-token': token },
    });
    const items = (listed.json().data as { items: Array<{ version: string; downloadToken: string; fileName: string }> }).items;
    expect(items.map((i) => i.version)).toEqual(['2.0.0']);
    const fromAccount = await app.inject({
      method: 'GET',
      url: `/api/v1/releases/download/${items[0]!.downloadToken}/${encodeURIComponent(items[0]!.fileName)}`,
      headers: { authorization: `Bearer ${w.secretKey}` },
    });
    expect(fromAccount.statusCode, fromAccount.body).toBe(302);

    await prisma.subscription.updateMany({ where: { applicationId: w.applicationId }, data: { status: 'CANCELED' } });
    expect((await download(w, info.files[0]!.url)).statusCode).toBe(404);
  });

  it('stops honouring an account link when account access is turned off', async () => {
    const w = await workspace('access-account-off');
    await settings(w, { releaseAccountAccess: true });
    await register(w, bundle('1.0.0'));
    const token = await userToken(w, 'access-account-off');
    const info = load((await feed(w, { 'x-rekey-user-token': token })).body) as UpdateInfo;
    await settings(w, { releaseAccountAccess: false });
    expect((await download(w, info.files[0]!.url)).statusCode).toBe(404);
  });

  it('serves anyone with the app key when downloads are public, ungated releases only', async () => {
    const w = await workspace('access-public');
    await setDownloadAccess(w, 'PUBLIC');
    await register(w, bundle('1.0.0'));
    await register(w, bundle('2.0.0', { entitlementKey: 'pro' }));
    const res = await tauri(w, { 'x-rekey-install-id': 'install-0002' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().version).toBe('1.0.0');
    const url = new URL(res.json().platforms['windows-x86_64'].url);
    const got = await app.inject({ method: 'GET', url: url.pathname, headers: { authorization: `Bearer ${w.secretKey}` } });
    expect(got.statusCode, got.body).toBe(302);

    await setDownloadAccess(w, 'LICENSE');
    expect((await app.inject({ method: 'GET', url: url.pathname, headers: { authorization: `Bearer ${w.secretKey}` } })).statusCode).toBe(404);
  });

  it('issues the licence of a licence plan whose only rows are features, and backfills earlier purchases', async () => {
    const w = await workspace('access-licence-plan');
    const plan = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans`,
      headers: op(w),
      payload: { slug: 'ultra', name: 'Ultra', kind: 'LICENSE', licenseKind: 'PERPETUAL' },
    });
    expect(plan.statusCode, plan.body).toBe(201);
    const planId = (plan.json().data as { id: string }).id;
    await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans/ultra/entitlements`,
      headers: op(w),
      payload: { kind: 'FEATURE', key: 'ultra', value: 'true', valueType: 'BOOL' },
    });
    const subscription = await prisma.subscription.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, planId, status: 'ACTIVE', provider: 'stripe' },
    });

    const backfill = () =>
      app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${w.applicationId}/plans/ultra/issue-missing-licenses`, headers: op(w) });
    const first = await backfill();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data).toEqual({ issued: 1 });
    expect((await backfill()).json().data).toEqual({ issued: 0 });

    await entitlementsService.provision({ subscription });
    expect(await prisma.license.count({ where: { applicationId: w.applicationId, planId } })).toBe(1);
  });

  it('never extends a timed licence when issuing missing ones', async () => {
    const w = await workspace('access-timed-plan');
    const plan = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/plans`,
      headers: op(w),
      payload: { slug: 'yearly', name: 'Yearly', kind: 'LICENSE', licenseKind: 'TIMED', licenseDurationDays: 365 },
    });
    expect(plan.statusCode, plan.body).toBe(201);
    const planId = (plan.json().data as { id: string }).id;
    const subscription = await prisma.subscription.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, planId, status: 'ACTIVE', provider: 'stripe' },
    });
    await entitlementsService.provision({ subscription, firstPeriod: true });
    const issued = await prisma.license.findFirstOrThrow({ where: { applicationId: w.applicationId, planId } });
    // A later period end differs from the checkout's anchor, which is what a renewal would extend on.
    await prisma.subscription.update({ where: { id: subscription.id }, data: { currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000) } });
    const run = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${w.applicationId}/plans/yearly/issue-missing-licenses`, headers: op(w) });
    expect(run.json().data).toEqual({ issued: 0 });
    const after = await prisma.license.findUniqueOrThrow({ where: { id: issued.id } });
    expect(after.expiresAt).toEqual(issued.expiresAt);
  });
});
