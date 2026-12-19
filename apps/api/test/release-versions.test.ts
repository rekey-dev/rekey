/**
 * A version's files move together, a CI token stages but does not ship, a
 * published file never changes, and the operator's own signature rides with
 * the file into the signed manifest and the download answer.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const MINISIGN = 'untrusted comment: signature from tauri secret key\nRUQf6LRCGA9i5/sBdu7wZ3Jw==\ntrusted comment: timestamp:1700000000\tfile:App.exe\nabc==\n';

const file = (version: string, platform: string, name: string, over: Record<string, unknown> = {}) => ({
  version,
  platform,
  arch: platform === 'mac' ? 'universal' : 'x64',
  artifactUrl: `https://dl.example.com/${name}`,
  sha512: sha512(name),
  size: 9,
  status: 'DRAFT',
  ...over,
});

describe('release versions', () => {
  let app: FastifyInstance;
  const { workspace, register, patchRelease, publicDocument } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const versionUrl = (w: Workspace, version: string) => `/api/v1/tenant/applications/${w.applicationId}/release-versions/${version}`;

  function patchVersion(w: Workspace, version: string, payload: Record<string, unknown>, bearer = w.operator) {
    return app.inject({ method: 'PATCH', url: versionUrl(w, version), headers: { authorization: `Bearer ${bearer}` }, payload });
  }

  async function token(w: Workspace, scopes: string[]): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/api-tokens',
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { name: `ci-${scopes.join('-')}`, scopes },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json().data as { rawToken: string }).rawToken;
  }

  it('lists a version once with every file, and publishes all of them together', async () => {
    const w = await workspace('rv-group');
    await register(w, file('1.3.0', 'windows', 'App-Setup-1.3.0.exe', { status: 'PUBLISHED' }));
    await register(w, file('1.4.0', 'windows', 'App-Setup-1.4.0.exe'));
    await register(w, file('1.4.0', 'mac', 'App-1.4.0.dmg'));

    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-versions`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    expect(list.statusCode, list.body).toBe(200);
    const page = list.json().data as { items: Array<{ version: string; status: string; platforms: string[]; files: unknown[] }>; page: { total: number } };
    expect(page.page.total).toBe(2);
    expect(page.items[0]).toMatchObject({ version: '1.4.0', status: 'DRAFT', platforms: ['windows', 'mac'] });
    expect(page.items[0]!.files).toHaveLength(2);

    const published = await patchVersion(w, '1.4.0', { status: 'PUBLISHED', notes: 'Faster start.', rolloutPercentage: 25 });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json().data).toMatchObject({ status: 'PUBLISHED', notes: 'Faster start.', rolloutPercentage: 25 });
    const rows = await prisma.release.findMany({ where: { applicationId: w.applicationId, version: '1.4.0' } });
    expect(rows.map((r) => [r.status, r.notes, r.rolloutPercentage, r.publishedAt !== null])).toEqual([
      ['PUBLISHED', 'Faster start.', 25, true],
      ['PUBLISHED', 'Faster start.', 25, true],
    ]);
    const events = await waitForSecurityEvents({ applicationId: w.applicationId, type: 'release.published' });
    expect(events).toHaveLength(1);
  });

  it('publishes none of a version while one uploaded file is unchecked', async () => {
    const w = await workspace('rv-unchecked');
    await register(w, file('2.0.0', 'windows', 'App-Setup-2.0.0.exe'));
    const mac = (await register(w, file('2.0.0', 'mac', 'App-2.0.0.dmg'))).json().data as { id: string };
    await prisma.releaseUpload.create({
      data: {
        applicationId: w.applicationId,
        storage: 'MANAGED',
        uploadUrl: 'https://bucket.example.com/u',
        objectUrl: 'https://bucket.example.com/o',
        fileName: 'App-2.0.0.dmg',
        size: 9,
        sha512: sha512('App-2.0.0.dmg'),
        status: 'PENDING',
        releaseId: mac.id,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });

    const refused = await patchVersion(w, '2.0.0', { status: 'PUBLISHED' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({ code: 'RELEASE_UPLOAD_NOT_VERIFIED', details: { releaseId: mac.id } });
    const statuses = await prisma.release.findMany({ where: { applicationId: w.applicationId }, select: { status: true } });
    expect(statuses.every((r) => r.status === 'DRAFT')).toBe(true);
  });

  it('lets a CI token stage a draft but not publish it without releases:publish', async () => {
    const w = await workspace('rv-token');
    const ci = await token(w, ['applications:write']);
    const create = (payload: Record<string, unknown>, bearer: string) =>
      app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${w.applicationId}/releases`, headers: { authorization: `Bearer ${bearer}` }, payload });

    expect((await create(file('3.0.0', 'windows', 'App-Setup-3.0.0.exe'), ci)).statusCode).toBe(201);
    const shipped = await create(file('3.0.1', 'windows', 'App-Setup-3.0.1.exe', { status: 'PUBLISHED' }), ci);
    expect(shipped.statusCode).toBe(403);
    expect(shipped.json().error).toMatchObject({ code: 'OPERATOR_SCOPE_INSUFFICIENT', details: { needed: 'releases:publish' } });
    expect((await patchVersion(w, '3.0.0', { status: 'PUBLISHED' }, ci)).statusCode).toBe(403);
    expect((await patchVersion(w, '3.0.0', { rolloutPercentage: 10 }, ci)).statusCode).toBe(403);
    expect((await patchVersion(w, '3.0.0', { notes: 'Staged by CI.' }, ci)).statusCode).toBe(200);

    const publisher = await token(w, ['applications:write', 'releases:publish']);
    expect((await patchVersion(w, '3.0.0', { status: 'PUBLISHED' }, publisher)).statusCode).toBe(200);
    const [event] = await waitForSecurityEvents({ applicationId: w.applicationId, type: 'release.published' });
    expect(event?.metadata).toMatchObject({ version: '3.0.0', viaToken: true });
  });

  it('leaves a withdrawn file out of a publish unless it is asked for', async () => {
    const w = await workspace('rv-withdrawn');
    const mac = (await register(w, file('6.0.0', 'mac', 'App-6.0.0.dmg', { status: 'PUBLISHED' }))).json().data as { id: string };
    expect((await patchRelease(w, mac.id, { status: 'WITHDRAWN' })).statusCode).toBe(200);
    await register(w, file('6.0.0', 'windows', 'App-Setup-6.0.0.exe'));

    const published = await patchVersion(w, '6.0.0', { status: 'PUBLISHED' });
    expect(published.json().data).toMatchObject({ status: 'MIXED' });
    expect((await prisma.release.findUniqueOrThrow({ where: { id: mac.id } })).status).toBe('WITHDRAWN');
    expect(await waitForSecurityEvents({ applicationId: w.applicationId, type: 'release.published' })).toHaveLength(1);

    expect((await patchVersion(w, '6.0.0', { status: 'PUBLISHED', includeWithdrawn: true })).json().data).toMatchObject({ status: 'PUBLISHED' });
  });

  it('needs releases:publish to change who a published version is for, and records it', async () => {
    const w = await workspace('rv-offer');
    await register(w, file('7.0.0', 'windows', 'App-Setup-7.0.0.exe', { status: 'PUBLISHED', entitlementKey: 'pro', rolloutPercentage: 5 }));
    const ci = await token(w, ['applications:write']);
    for (const change of [{ entitlementKey: null }, { minimumVersion: '7.0.0' }]) {
      expect((await patchVersion(w, '7.0.0', change, ci)).statusCode, JSON.stringify(change)).toBe(403);
    }
    const draftRollout = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases`,
      headers: { authorization: `Bearer ${ci}` },
      payload: file('7.0.0', 'windows', 'App-Setup-7.0.0.msi', { format: 'msi', rolloutPercentage: 100 }),
    });
    expect(draftRollout.statusCode).toBe(403);

    expect((await patchVersion(w, '7.0.0', { entitlementKey: null })).statusCode).toBe(200);
    const [event] = await waitForSecurityEvents({ applicationId: w.applicationId, type: 'release.offer_changed' });
    expect(event?.metadata).toMatchObject({ entitlementKey: { from: 'pro', to: null } });
  });

  it('orders versions by version number, not by when files were added', async () => {
    const w = await workspace('rv-order');
    for (const version of ['1.10.0', '1.4.0', '1.3.9', '2.0.0-beta.1']) {
      await register(w, file(version, 'windows', `App-Setup-${version}.exe`, version.includes('-') ? { channel: 'beta' } : {}));
    }
    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-versions?limit=3`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    const page = list.json().data as { items: Array<{ version: string }>; page: { total: number } };
    expect(page.items.map((v) => v.version)).toEqual(['2.0.0-beta.1', '1.10.0', '1.4.0']);
    expect(page.page.total).toBe(4);
  });

  it('keeps a withdrawn file out of a move back to draft, and refuses that move to a CI token', async () => {
    const w = await workspace('rv-withdrawn-draft');
    const mac = (await register(w, file('6.1.0', 'mac', 'App-6.1.0.dmg', { status: 'PUBLISHED' }))).json().data as { id: string };
    await register(w, file('6.1.0', 'windows', 'App-Setup-6.1.0.exe', { status: 'PUBLISHED' }));
    expect((await patchRelease(w, mac.id, { status: 'WITHDRAWN' })).statusCode).toBe(200);

    const ci = await token(w, ['applications:write']);
    expect((await patchVersion(w, '6.1.0', { status: 'DRAFT' }, ci)).statusCode).toBe(403);
    expect((await patchRelease(w, mac.id, { status: 'DRAFT' }, ci)).statusCode).toBe(403);
    expect((await patchVersion(w, '6.1.0', { status: 'WITHDRAWN' }, ci)).statusCode).toBe(403);

    expect((await patchVersion(w, '6.1.0', { status: 'DRAFT' })).statusCode).toBe(200);
    expect((await patchVersion(w, '6.1.0', { status: 'PUBLISHED' })).statusCode).toBe(200);
    expect((await prisma.release.findUniqueOrThrow({ where: { id: mac.id } })).status).toBe('WITHDRAWN');
  });

  it('records a version rollout change that moves only some of its files', async () => {
    const w = await workspace('adv-audit');
    await register(w, file('8.0.0', 'mac', 'App-8.0.0.dmg', { status: 'PUBLISHED', rolloutPercentage: 10 }));
    await register(w, file('8.0.0', 'windows', 'App-Setup-8.0.0.exe', { status: 'PUBLISHED', rolloutPercentage: 100 }));
    expect((await patchVersion(w, '8.0.0', { rolloutPercentage: 10 })).statusCode).toBe(200);
    const rows = await prisma.release.findMany({ where: { applicationId: w.applicationId, version: '8.0.0' } });
    expect(rows.map((r) => r.rolloutPercentage)).toEqual([10, 10]);
    await waitForSecurityEvents({ applicationId: w.applicationId, type: 'release.rollout_changed' }, { atLeast: 1 });
  });
  it('records opening a gated file that is not the newest of its version', async () => {
    const w = await workspace('adv-audit2');
    await register(w, file('9.0.0', 'mac', 'App-9.0.0.dmg', { status: 'PUBLISHED', entitlementKey: 'pro' }));
    await new Promise((r) => setTimeout(r, 20));
    await register(w, file('9.0.0', 'windows', 'App-Setup-9.0.0.exe', { status: 'PUBLISHED' }));
    expect((await patchVersion(w, '9.0.0', { entitlementKey: null })).statusCode).toBe(200);
    const rows = await prisma.release.findMany({ where: { applicationId: w.applicationId, version: '9.0.0' } });
    expect(rows.every((r) => r.entitlementKey === null)).toBe(true);
    await waitForSecurityEvents({ applicationId: w.applicationId, type: 'release.offer_changed' });
  });
  it('keeps a published file and its signature as they were', async () => {
    const w = await workspace('rv-fixed');
    const draft = (await register(w, file('4.0.0', 'windows', 'App-Setup-4.0.0.exe'))).json().data as { id: string };
    expect((await patchRelease(w, draft.id, { signature: MINISIGN })).statusCode).toBe(200);
    expect((await patchVersion(w, '4.0.0', { status: 'PUBLISHED' })).statusCode).toBe(200);

    for (const change of [{ signature: null }, { sha512: sha512('other') }, { artifactUrl: 'https://dl.example.com/App-Setup-4.0.0-b.exe' }]) {
      const refused = await patchRelease(w, draft.id, change);
      expect(refused.statusCode, JSON.stringify(change)).toBe(409);
      expect(refused.json().error.code).toBe('RELEASE_FILE_PUBLISHED');
    }
    expect((await patchVersion(w, '4.0.0', { status: 'WITHDRAWN' })).statusCode).toBe(200);
    expect((await patchRelease(w, draft.id, { signature: null })).statusCode).toBe(409);
  });

  it('serves the signature next to the file in the signed manifest', async () => {
    const w = await workspace('rv-sig');
    await register(w, file('5.0.0', 'windows', 'App-Setup-5.0.0.exe', { status: 'PUBLISHED', signature: MINISIGN }));
    const manifest = await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml');
    expect(manifest.statusCode, manifest.body).toBe(200);
    expect(JSON.parse(manifest.body).files[0]).toMatchObject({ fileName: 'App-Setup-5.0.0.exe', signature: MINISIGN });

    const binary = await register(w, file('5.0.1', 'windows', 'App-Setup-5.0.1.exe', { signature: 'bad\u0000bytes' }));
    expect(binary.statusCode).toBe(400);
  });
});
