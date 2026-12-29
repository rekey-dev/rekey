/**
 * An installed Tauri app checks its updater endpoint: the version the
 * electron-updater feed would offer the machine, as Tauri's JSON, with only
 * signed bundles in it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { rolloutBucket } from '../src/modules/releases/release-rollout.js';
import { tauriSignature } from '../src/modules/releases/release-tauri-update.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const SIG = (seed: string) => `dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZS${seed}==`;

const bundle = (version: string, fileName: string, over: Record<string, unknown> = {}) => ({
  platform: 'windows',
  arch: 'x64',
  version,
  artifactUrl: `https://dl.example.com/${fileName}`,
  sha512: sha512(fileName),
  size: 21,
  signature: SIG(fileName.replace(/[^A-Za-z0-9]/g, '')),
  ...over,
});

interface TauriUpdate {
  version: string;
  notes?: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
  minimumVersion: string | null;
}

describe('the Tauri updater endpoint', () => {
  let app: FastifyInstance;
  const { workspace, issueLicense, activate, register, patchRelease } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  function check(w: Workspace, path: string, rawKey: string, machineFingerprint: string): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'GET',
      url: `/api/v1/releases/tauri/${path}`,
      headers: {
        authorization: `Bearer ${w.secretKey}`,
        'x-rekey-license-key': rawKey,
        'x-rekey-machine-fingerprint': machineFingerprint,
      },
    });
  }

  async function readUpdate(w: Workspace, path: string, rawKey: string, machineFingerprint: string): Promise<TauriUpdate> {
    const res = await check(w, path, rawKey, machineFingerprint);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as TauriUpdate;
  }

  async function licensed(slug: string, machine = 'machine-1') {
    const w = await workspace(slug);
    const { rawKey } = await issueLicense(w);
    expect((await activate(w, rawKey, machine)).ok).toBe(true);
    return { w, rawKey, machine };
  }

  it('offers the newest signed version in the shape Tauri reads, keyed by installer, with links the download route serves', async () => {
    const { w, rawKey, machine } = await licensed('tauri-shape');
    await register(w, bundle('1.0.0', 'App_1.0.0_x64-setup.exe', { minimumVersion: '0.9.0' }));
    const common = { releaseDate: '2026-12-01T00:00:00.000Z', notes: 'Faster start.' };
    await register(w, bundle('1.1.0', 'App_1.1.0_x64-setup.exe', { ...common, signature: `${SIG('nsis')}\n` }));
    await register(w, bundle('1.1.0', 'App_1.1.0_x64_en-US.msi', { ...common, releaseDate: '2026-12-02T00:00:00.000Z' }));

    const res = await check(w, 'latest/windows/x86_64/1.0.0', rawKey, machine);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const update = res.json() as TauriUpdate;
    expect(Object.keys(update).sort()).toEqual(['minimumVersion', 'notes', 'platforms', 'pub_date', 'version']);
    expect(update).toMatchObject({ version: '1.1.0', notes: 'Faster start.', pub_date: '2026-12-01T00:00:00.000Z', minimumVersion: '0.9.0' });
    expect(Object.keys(update.platforms).sort()).toEqual(['windows-x86_64', 'windows-x86_64-msi', 'windows-x86_64-nsis']);
    expect(update.platforms['windows-x86_64']).toEqual(update.platforms['windows-x86_64-nsis']);
    expect(update.platforms['windows-x86_64-nsis']!.signature).toBe(SIG('nsis'));

    const nsisUrl = new URL(update.platforms['windows-x86_64-nsis']!.url);
    expect(nsisUrl.pathname).toMatch(/^\/api\/v1\/releases\/feed\/download\/[A-Za-z0-9_.-]+\/App_1\.1\.0_x64-setup\.exe$/);
    // The download as Tauri makes it once downloadAndInstall replaces the check's headers with the Application key.
    const download = await app.inject({ method: 'GET', url: nsisUrl.pathname, headers: { authorization: `Bearer ${w.secretKey}` } });
    expect(download.statusCode).toBe(302);
    expect(download.headers.location).toBe('https://dl.example.com/App_1.1.0_x64-setup.exe');
  });

  it('gives https links on the public address when the proxy passes the request on as plain http', async () => {
    const { w, rawKey, machine } = await licensed('tauri-behind-proxy');
    await register(w, bundle('1.1.0', 'App_1.1.0_x64-setup.exe'));
    const settings = env as { PUBLIC_WEBHOOK_BASE_URL?: string | undefined };
    const configured = settings.PUBLIC_WEBHOOK_BASE_URL;
    settings.PUBLIC_WEBHOOK_BASE_URL = 'https://api.rekey.example';
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/releases/tauri/latest/windows/x86_64/1.0.0',
        headers: {
          host: 'elsewhere.example',
          authorization: `Bearer ${w.secretKey}`,
          'x-rekey-license-key': rawKey,
          'x-rekey-machine-fingerprint': machine,
        },
      });
      expect(res.statusCode, res.body).toBe(200);
      const links = Object.values((res.json() as TauriUpdate).platforms).map((p) => new URL(p.url).origin);
      expect(new Set(links)).toEqual(new Set(['https://api.rekey.example']));
    } finally {
      settings.PUBLIC_WEBHOOK_BASE_URL = configured;
    }
  });

  it('answers 204 when the offered version is not above the running one', async () => {
    const { w, rawKey, machine } = await licensed('tauri-current');
    await register(w, bundle('1.1.0', 'App_1.1.0_x64-setup.exe'));

    for (const current of ['1.1.0', '1.2.0', '1.1.0+build.7']) {
      const res = await check(w, `latest/windows/x86_64/${encodeURIComponent(current)}`, rawKey, machine);
      expect(res.statusCode, current).toBe(204);
      expect(res.body).toBe('');
    }
    expect((await readUpdate(w, 'latest/windows/x86_64/1.1.0-beta.1', rawKey, machine)).version).toBe('1.1.0');
    expect((await check(w, 'beta/windows/x86_64/1.0.0', rawKey, machine)).statusCode).toBe(204);
  });

  it('never offers an unsigned bundle, and never falls back to an older signed version for it', async () => {
    const { w, rawKey, machine } = await licensed('tauri-unsigned');
    await register(w, bundle('1.0.0', 'App_1.0.0_x64-setup.exe'));
    await register(w, bundle('1.1.0', 'App_1.1.0_x64-setup.exe', { signature: undefined }));
    await register(w, bundle('1.1.0', 'App_1.1.0_x64_en-US.msi'));

    const update = await readUpdate(w, 'latest/windows/x86_64/1.0.0', rawKey, machine);
    expect(update.version).toBe('1.1.0');
    expect(Object.keys(update.platforms).sort()).toEqual(['windows-x86_64', 'windows-x86_64-msi']);

    const { w: bare, rawKey: bareKey } = await licensed('tauri-unsigned-only');
    await register(bare, bundle('1.0.0', 'App_1.0.0_x64-setup.exe'));
    await register(bare, bundle('1.1.0', 'App_1.1.0_x64-setup.exe', { signature: undefined }));
    expect((await check(bare, 'latest/windows/x86_64/0.9.0', bareKey, machine)).statusCode).toBe(204);
  });

  it('offers only updater bundles: the .app.tar.gz on macOS, not the disk image, and a universal build to both architectures', async () => {
    const { w, rawKey, machine } = await licensed('tauri-mac');
    const mac = { platform: 'mac' };
    await register(w, bundle('2.0.0', 'App_2.0.0_universal.dmg', { ...mac, arch: 'universal' }));
    await register(w, bundle('2.0.0', 'App_universal.app.tar.gz', { ...mac, arch: 'universal', format: 'tar.gz' }));
    await register(w, bundle('2.0.0', 'App_aarch64.app.tar.gz', { ...mac, arch: 'arm64', format: 'tar.gz' }));

    const intel = await readUpdate(w, 'latest/darwin/x86_64/1.0.0', rawKey, machine);
    expect(Object.keys(intel.platforms).sort()).toEqual(['darwin-x86_64', 'darwin-x86_64-app']);
    expect(intel.platforms['darwin-x86_64']!.url).toMatch(/\/App_universal\.app\.tar\.gz$/);

    const silicon = await readUpdate(w, 'latest/darwin/aarch64/1.0.0', rawKey, machine);
    expect(silicon.platforms['darwin-aarch64']!.url).toMatch(/\/App_aarch64\.app\.tar\.gz$/);

    await register(w, bundle('2.0.0', 'App_2.0.0_amd64.AppImage', { platform: 'linux' }));
    await register(w, bundle('2.0.0', 'App_2.0.0_amd64.deb', { platform: 'linux' }));
    const linux = await readUpdate(w, 'latest/linux/x86_64/1.0.0', rawKey, machine);
    expect(Object.keys(linux.platforms).sort()).toEqual(['linux-x86_64', 'linux-x86_64-appimage', 'linux-x86_64-deb']);
    expect(linux.platforms['linux-x86_64']!.url).toMatch(/\.AppImage$/);
    expect((await check(w, 'latest/linux/aarch64/1.0.0', rawKey, machine)).statusCode).toBe(204);
  });

  it('offers only published builds the licence may install', async () => {
    const { w, rawKey, machine } = await licensed('tauri-allowed');
    await register(w, bundle('1.0.0', 'App_1.0.0_x64-setup.exe'));
    await register(w, bundle('1.1.0', 'App_1.1.0_x64-setup.exe', { status: 'DRAFT' }));
    await register(w, bundle('1.2.0', 'App_1.2.0_x64-setup.exe', { entitlementKey: 'pro' }));
    const withdrawn = (await register(w, bundle('1.3.0', 'App_1.3.0_x64-setup.exe'))).json().data as { id: string };
    expect((await patchRelease(w, withdrawn.id, { status: 'WITHDRAWN' })).statusCode).toBe(200);

    expect((await readUpdate(w, 'latest/windows/x86_64/0.9.0', rawKey, machine)).version).toBe('1.0.0');
  });

  it('places the machine in a staged rollout by its fingerprint, as the feed does', async () => {
    const w = await workspace('tauri-rollout');
    const target = { applicationId: w.applicationId, channel: 'latest', platform: 'windows' };
    const ids = Array.from({ length: 500 }, (_, i) => `machine-${i}`);
    const inside = ids.find((id) => rolloutBucket(target, '2.0.0', id) < 20)!;
    const outside = ids.find((id) => rolloutBucket(target, '2.0.0', id) >= 20)!;
    const { rawKey } = await issueLicense(w, { kind: 'SEATS', seatsAllowed: 2 });
    expect((await activate(w, rawKey, inside)).ok).toBe(true);
    expect((await activate(w, rawKey, outside)).ok).toBe(true);
    await register(w, bundle('1.0.0', 'App_1.0.0_x64-setup.exe'));
    await register(w, bundle('2.0.0', 'App_2.0.0_x64-setup.exe', { rolloutPercentage: 20, minimumVersion: '1.5.0' }));

    expect(await readUpdate(w, 'latest/windows/x86_64/0.9.0', rawKey, inside)).toMatchObject({ version: '2.0.0', minimumVersion: '1.5.0' });
    // A floor set on the staged version does not reach a machine that is not offered it.
    expect(await readUpdate(w, 'latest/windows/x86_64/0.9.0', rawKey, outside)).toMatchObject({ version: '1.0.0', minimumVersion: null });
  });

  it('refuses a licence the feed refuses, an unknown target and a malformed version', async () => {
    const { w, rawKey, machine } = await licensed('tauri-refusals');
    await register(w, bundle('1.1.0', 'App_1.1.0_x64-setup.exe'));

    const notActivated = await check(w, 'latest/windows/x86_64/1.0.0', rawKey, 'never-activated');
    expect(notActivated.statusCode).toBe(403);
    expect(notActivated.json().error).toMatchObject({ code: 'RELEASE_LICENSE_REFUSED', details: { reason: 'not_activated' } });

    const unknownKey = await check(w, 'latest/windows/x86_64/1.0.0', 'not-a-key', machine);
    expect(unknownKey.json().error.code).toBe('RELEASE_LICENSE_REFUSED');

    const target = await check(w, 'latest/android/x86_64/1.0.0', rawKey, machine);
    expect(target.statusCode).toBe(404);
    expect(target.json().error).toMatchObject({ code: 'RELEASE_TAURI_TARGET_UNKNOWN', fix: expect.stringContaining('{{target}}') });
    expect((await check(w, 'latest/windows/riscv64/1.0.0', rawKey, machine)).statusCode).toBe(404);

    expect((await check(w, 'latest/windows/x86_64/v1', rawKey, machine)).statusCode).toBe(400);
    expect((await check(w, 'Latest/windows/x86_64/1.0.0', rawKey, machine)).statusCode).toBe(400);
  });

  it('sends a signature stored as minisign text base64-encoded, as Tauri decodes it', () => {
    const text = 'untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i5w==\ntrusted comment: timestamp:1\tfile:App.exe\nAAAA';
    expect(Buffer.from(tauriSignature(`${text}\n`), 'base64').toString('utf8')).toBe(`${text}\n`);
    expect(tauriSignature(`${SIG('x')}\n`)).toBe(SIG('x'));
  });
});
