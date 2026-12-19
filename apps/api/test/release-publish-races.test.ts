/**
 * A change to a release decides whether it is live under the version lock,
 * which every publish also takes, so a publish landing between its checks and
 * its write cannot let it swap a live file or open a gated build.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { releaseVersionsService } from '../src/modules/releases/release-versions.js';
import { markUploadVerified } from '../src/modules/releases/release-uploads.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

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

describe('release changes racing a publish', () => {
  let app: FastifyInstance;
  const { workspace, register, patchRelease } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const patchFile = (w: Workspace, id: string, payload: Record<string, unknown>, bearer: string) =>
    app.inject({ method: 'PATCH', url: `/api/v1/tenant/applications/${w.applicationId}/releases/${id}`, headers: { authorization: `Bearer ${bearer}` }, payload });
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

  /** Runs `between` once, after releasesService.update has checked its input and before it writes. */
  function interleave(between: () => Promise<unknown>): () => void {
    const delegate = prisma.releaseUpload as unknown as { findUnique: (...a: unknown[]) => Promise<unknown> };
    const original = delegate.findUnique;
    let fired = false;
    delegate.findUnique = async (...args: unknown[]) => {
      if (!fired) {
        fired = true;
        await between();
      }
      return original.apply(prisma.releaseUpload, args);
    };
    return () => {
      delegate.findUnique = original;
    };
  }

  it('refuses to change the file of a release published while the change was in flight', async () => {
    const w = await workspace('adv-swap');
    const win = (await register(w, file('4.0.0', 'windows', 'App-Setup-4.0.0.exe'))).json().data as { id: string };
    const ci = await token(w, ['applications:write']);
    const restore = interleave(() => releaseVersionsService.update(w.applicationId, { version: '4.0.0', channel: 'latest' }, { status: 'PUBLISHED' }));
    let res;
    try {
      res = await patchFile(w, win.id, { artifactUrl: 'https://evil.example.com/App-Setup-4.0.0.exe', sha512: sha512('evil') }, ci);
    } finally {
      restore();
    }
    const row = await prisma.release.findUniqueOrThrow({ where: { id: win.id } });
    expect(row.status).toBe('PUBLISHED');
    expect({ code: res.statusCode, url: row.artifactUrl }).toEqual({ code: 409, url: 'https://dl.example.com/App-Setup-4.0.0.exe' });
  });
  it('refuses a CI token opening a gated build that went live while the change was in flight', async () => {
    const w = await workspace('adv-gate');
    const win = (await register(w, file('7.0.0', 'windows', 'App-Setup-7.0.0.exe', { entitlementKey: 'pro' }))).json().data as { id: string };
    const ci = await token(w, ['applications:write']);
    const restore = interleave(() => releaseVersionsService.update(w.applicationId, { version: '7.0.0', channel: 'latest' }, { status: 'PUBLISHED' }));
    let res;
    try {
      res = await patchFile(w, win.id, { entitlementKey: null }, ci);
    } finally {
      restore();
    }
    const row = await prisma.release.findUniqueOrThrow({ where: { id: win.id } });
    expect(row.status).toBe('PUBLISHED');
    expect({ code: res.statusCode, entitlementKey: row.entitlementKey }).toEqual({ code: 403, entitlementKey: 'pro' });
  });

  const patchVersion = (w: Workspace, version: string, payload: Record<string, unknown>, bearer: string) =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-versions/${version}`,
      headers: { authorization: `Bearer ${bearer}` },
      payload,
    });

  /** The upload check passes and publishes `releaseId` in a transaction held open while `run` is sent. */
  async function checkPassesDuring(w: Workspace, releaseId: string, run: () => Promise<{ statusCode: number }>) {
    const upload = await prisma.releaseUpload.create({
      data: {
        applicationId: w.applicationId,
        storage: 'MANAGED',
        uploadUrl: 'https://bucket.example.com/u',
        objectUrl: 'https://bucket.example.com/o',
        fileName: 'x',
        size: 9,
        sha512: sha512('x'),
        status: 'PENDING',
        releaseId,
        publishWhenVerified: true,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    let ready!: () => void;
    const held = new Promise<void>((r) => (ready = r));
    const check = prisma.$transaction(
      async (tx) => {
        expect(await markUploadVerified(tx, upload)).toBe('published');
        ready();
        await new Promise((r) => setTimeout(r, 500));
      },
      { timeout: 10_000 },
    );
    await held;
    const res = await run();
    await check;
    return res;
  }

  it('refuses to change the signature of a file its upload check publishes meanwhile', async () => {
    const w = await workspace('race-check-sig');
    const win = (await register(w, file('11.0.0', 'windows', 'App-Setup-11.0.0.exe', { signature: 'good-sig' }))).json().data as { id: string };
    const res = await checkPassesDuring(w, win.id, () => patchRelease(w, win.id, { signature: 'other-sig' }));
    const row = await prisma.release.findUniqueOrThrow({ where: { id: win.id } });
    expect({ status: row.status, code: res.statusCode, signature: row.signature }).toEqual({ status: 'PUBLISHED', code: 409, signature: 'good-sig' });
  });

  it('refuses a CI token opening the gate of a file, or of its version, that its upload check publishes meanwhile', async () => {
    const w = await workspace('race-check-gate');
    const ci = await token(w, ['applications:write']);
    const file12 = (await register(w, file('12.0.0', 'windows', 'App-Setup-12.0.0.exe', { entitlementKey: 'pro' }))).json().data as { id: string };
    const file13 = (await register(w, file('13.0.0', 'windows', 'App-Setup-13.0.0.exe', { entitlementKey: 'pro' }))).json().data as { id: string };
    const viaFile = await checkPassesDuring(w, file12.id, () => patchFile(w, file12.id, { entitlementKey: null }, ci));
    const viaVersion = await checkPassesDuring(w, file13.id, () => patchVersion(w, '13.0.0', { entitlementKey: null }, ci));
    const rows = await prisma.release.findMany({ where: { id: { in: [file12.id, file13.id] } }, orderBy: { version: 'asc' } });
    expect([viaFile.statusCode, viaVersion.statusCode]).toEqual([403, 403]);
    expect(rows.map((r) => [r.status, r.entitlementKey])).toEqual([
      ['PUBLISHED', 'pro'],
      ['PUBLISHED', 'pro'],
    ]);
  });
});
