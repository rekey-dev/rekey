/**
 * A desktop app's licence on one machine: what is saved, what each state
 * needs, and what a refusal deletes. The server is a stubbed `fetch`; the
 * licence files are signed here with a generated Ed25519 key.
 */

import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesktopLicence, supportsDualProfile, type DesktopLicenceOptions } from '../src/desktop.js';
import { canonicalJson } from '../src/releases.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ISSUED = Date.parse('2026-06-01T12:00:00.000Z');
const FINGERPRINT = 'sha256:machine-1';
const APP = 'app_1';
const KEY = 'rl_lic_example';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeys = [{ kid: 'k1', ed25519: String(publicKey.export({ format: 'jwk' }).x), mlDsa65: '' }];
const iso = (ms: number) => new Date(ms).toISOString();

function licenceFile(changes: Record<string, unknown> = {}, issued = ISSUED) {
  const unsigned = {
    v: 1,
    kid: 'k1',
    licenseId: 'lic_1',
    applicationId: APP,
    subject: 'user:u_1',
    fingerprint: FINGERPRINT,
    policy: 'default',
    entitlements: { pro_export: true, seats: 3 },
    issuedAt: iso(issued),
    leaseUntil: iso(issued + 14 * DAY),
    graceUntil: iso(issued + 21 * DAY),
    updatesUntil: null,
    ...changes,
  };
  const signature = sign(null, Buffer.from(canonicalJson(unsigned), 'utf8'), privateKey).toString('base64url');
  return { ...unsigned, sig: { ed25519: signature, mlDsa65: '' } };
}

const server = vi.fn<typeof fetch>();
const answer = (data: unknown, status = 200) =>
  server.mockResolvedValueOnce(new Response(JSON.stringify(status === 200 ? { success: true, data } : data), { status }));
const accept = (file: unknown = licenceFile()) => answer({ ok: true, license: {}, licenseFile: file });
const refuse = (reason: string) => answer({ ok: false, reason });
const lastRequest = () => {
  const [url, init] = server.mock.lastCall!;
  return { path: new URL(String(url)).pathname, init: init!, body: JSON.parse(String(init!.body)) as Record<string, unknown> };
};

let storageDir: string;
const saved = (name: string) => path.join(storageDir, name);
const savedFiles = () => readdirSync(storageDir).sort();
const savedState = () => JSON.parse(readFileSync(saved('state.json'), 'utf8')) as Record<string, unknown>;

function open(options: Partial<DesktopLicenceOptions> = {}) {
  return createDesktopLicence({
    apiUrl: 'https://api.example.com',
    publishableKey: 'rp_pub_app_1',
    applicationId: APP,
    publicKeys,
    storageDir,
    profile: 'ed25519',
    fingerprint: FINGERPRINT,
    fetch: server,
    ...options,
  });
}

async function activated(options: Partial<DesktopLicenceOptions> = {}, file: unknown = licenceFile()) {
  const licence = open(options);
  accept(file);
  await licence.activate(KEY);
  return licence;
}

beforeEach(() => {
  storageDir = mkdtempSync(path.join(tmpdir(), 'rekey-desktop-'));
  vi.useFakeTimers({ toFake: ['Date'], now: ISSUED });
  server.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(storageDir, { recursive: true, force: true });
});

describe('activating', () => {
  it('sends the trimmed key, the fingerprint and the label, and saves what the server signed', async () => {
    const licence = open();
    expect(await licence.check()).toEqual({ status: 'none' });
    accept();
    expect(await licence.activate(` ${KEY}\n`, { label: ' Studio Mac ' })).toMatchObject({
      status: 'licensed',
      entitlements: { pro_export: true, seats: 3 },
      leaseUntil: new Date(ISSUED + 14 * DAY),
      updatesUntil: null,
    });
    expect(lastRequest().path).toBe('/api/v1/licenses/verify');
    expect(lastRequest().init.headers).toMatchObject({ Authorization: 'Bearer rp_pub_app_1' });
    expect(lastRequest().body).toEqual({ key: KEY, machineFingerprint: FINGERPRINT, label: 'Studio Mac', os: process.platform });
  });

  it('is checked by a later run with no network', async () => {
    await activated();
    server.mockReset();
    expect(await open().check()).toMatchObject({ status: 'licensed', licenceId: 'lic_1' });
    expect(server).not.toHaveBeenCalled();
  });

  it('saves the same two files as the Rust client, readable by this user only', async () => {
    await activated();
    expect(savedFiles()).toEqual(['licence.json', 'state.json']);
    expect(savedState()).toEqual({ licenceKey: KEY, lastSeenSecs: ISSUED / 1000 });
    if (process.platform !== 'win32') {
      for (const name of savedFiles()) expect(statSync(saved(name)).mode & 0o777).toBe(0o600);
    }
  });

  it('cuts a label to what the server accepts without splitting a character', async () => {
    const licence = open();
    refuse('unknown');
    await licence.activate(KEY, { label: `${'a'.repeat(119)}😀` });
    expect(lastRequest().body.label).toBe('a'.repeat(119));
    refuse('unknown');
    await licence.activate(KEY, { label: '  ' });
    expect(lastRequest().body).not.toHaveProperty('label');
  });

  it('keeps the licence already saved when another key is refused', async () => {
    const licence = await activated();
    refuse('seats_exhausted');
    expect(await licence.activate('another')).toEqual({ status: 'refused', reason: 'seats_exhausted' });
    expect(await licence.check()).toMatchObject({ status: 'licensed' });
    expect(savedState().licenceKey).toBe(KEY);
  });

  it('saves nothing when the file is for another machine', async () => {
    const licence = open();
    accept(licenceFile({ fingerprint: 'sha256:other' }));
    await expect(licence.activate(KEY)).rejects.toMatchObject({ code: 'LICENSE_FILE_WRONG_FINGERPRINT' });
    expect(savedFiles()).toEqual([]);
  });

  it('keeps the key when the server takes the seat and sends no file, so a refresh can finish', async () => {
    const licence = await activated();
    answer({ ok: true, license: {} });
    await expect(licence.activate(KEY)).rejects.toMatchObject({ code: 'LICENSE_FILE_NOT_ISSUED' });
    expect(await licence.check()).toEqual({ status: 'none' });
    expect(licence.refreshDue()).toBe(true);
    accept();
    expect(await licence.refresh()).toMatchObject({ status: 'licensed' });
  });
});

describe('reporting the app version', () => {
  it('goes with the key on activate and refresh, and not on release', async () => {
    const licence = await activated({ appVersion: '1.4.0' });
    expect(lastRequest().body).toMatchObject({ appVersion: '1.4.0', os: process.platform });
    accept();
    await licence.refresh();
    expect(lastRequest().body).toMatchObject({ appVersion: '1.4.0', os: process.platform });
    answer({ ok: true, released: true });
    await licence.release();
    expect(lastRequest().body).toEqual({ key: KEY, machineFingerprint: FINGERPRINT });
  });
});

describe('a free trial without an account', () => {
  const end = iso(ISSUED + 14 * DAY);
  const trialFile = () => licenceFile({ policy: 'trial', subject: 'trial:t_1', leaseUntil: end, graceUntil: end });
  const start = () => answer({ ok: true, trial: { planSlug: 'pro', startedAt: iso(ISSUED), expiresAt: end }, licenseFile: trialFile() });

  it('is saved with no key, counts its days with no network, and ends without grace', async () => {
    const licence = open();
    start();
    expect(await licence.startTrial('pro', { label: ' Studio Mac ' })).toMatchObject({ status: 'trial', daysLeft: 14, subject: 'trial:t_1' });
    expect(lastRequest()).toMatchObject({ path: '/api/v1/licenses/trial', body: { planSlug: 'pro', fingerprint: FINGERPRINT, label: 'Studio Mac' } });
    expect(savedState().licenceKey).toBeNull();

    server.mockReset();
    vi.setSystemTime(ISSUED + 13 * DAY + HOUR);
    expect(await open().check()).toMatchObject({ status: 'trial', daysLeft: 1 });
    expect(licence.refreshDue()).toBe(false);
    expect(await licence.refresh()).toMatchObject({ status: 'trial' });
    vi.setSystemTime(ISSUED + 14 * DAY + 1);
    expect(await licence.check()).toMatchObject({ status: 'expired', policy: 'trial' });
    expect(server).not.toHaveBeenCalled();
  });

  it('is replaced by a bought key, which then starts no trial', async () => {
    const licence = open();
    start();
    await licence.startTrial('pro');
    accept();
    expect(await licence.activate(KEY)).toMatchObject({ status: 'licensed' });
    server.mockReset();
    expect(await licence.startTrial('pro')).toMatchObject({ status: 'licensed' });
    expect(server).not.toHaveBeenCalled();
  });

  it('throws the reason and the link to buy once it is used up', async () => {
    const error = { code: 'LICENSE_TRIAL_ENDED', message: 'ended', details: { buyUrl: 'https://buy.example.com/plans/pro' } };
    answer({ success: false, error }, 403);
    await expect(open().startTrial('pro')).rejects.toMatchObject(error);
    expect(savedFiles()).toEqual([]);
  });
});

describe('checking the saved licence', () => {
  it('goes from licensed to grace to expired', async () => {
    const licence = await activated();
    vi.setSystemTime(ISSUED + 13 * DAY);
    expect(await licence.check()).toMatchObject({ status: 'licensed' });
    vi.setSystemTime(ISSUED + 15 * DAY);
    expect(await licence.check()).toMatchObject({ status: 'grace', graceUntil: new Date(ISSUED + 21 * DAY) });
    vi.setSystemTime(ISSUED + 22 * DAY);
    expect(await licence.check()).toMatchObject({ status: 'expired' });
  });

  it('refuses a file altered after signing, and one that is not JSON', async () => {
    const licence = await activated();
    writeFileSync(saved('licence.json'), JSON.stringify({ ...licenceFile(), entitlements: { seats: 300 } }));
    expect(await licence.check()).toEqual({ status: 'invalid', code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' });
    writeFileSync(saved('licence.json'), '{"v":1,');
    expect(await licence.check()).toEqual({ status: 'invalid', code: 'LICENSE_FILE_MALFORMED' });
    expect(licence.refreshDue()).toBe(true);
  });

  it('refuses a file copied from another machine', async () => {
    await activated();
    expect(await open({ fingerprint: 'sha256:other' }).check()).toEqual({ status: 'invalid', code: 'LICENSE_FILE_WRONG_FINGERPRINT' });
  });

  it('separates a build made after the update window from a missing licence', async () => {
    const updatesUntil = '2026-06-30T23:59:59.000Z';
    await activated({}, licenceFile({ updatesUntil }));
    expect(await open({ buildDate: new Date('2026-07-01T00:00:00Z') }).check()).toMatchObject({
      status: 'build-not-covered',
      updatesUntil: new Date(updatesUntil),
    });
    expect(await open({ buildDate: new Date('2026-06-30T00:00:00Z') }).check()).toMatchObject({ status: 'licensed' });
  });

  it('refuses a clock more than a day behind the last time seen, until a refresh', async () => {
    const licence = await activated();
    vi.setSystemTime(ISSUED + 5 * DAY);
    await licence.check();
    vi.setSystemTime(ISSUED + 4 * DAY + HOUR);
    expect(await licence.check()).toMatchObject({ status: 'licensed' });
    vi.setSystemTime(ISSUED + 3 * DAY);
    expect(await licence.check()).toEqual({ status: 'clock-rolled-back' });
    accept(licenceFile({}, ISSUED + 3 * DAY));
    expect(await licence.refresh()).toMatchObject({ status: 'licensed' });
  });

  it('refuses a clock more than a day behind the issue time', async () => {
    const licence = await activated();
    vi.setSystemTime(ISSUED - 2 * DAY);
    expect(await licence.check()).toEqual({ status: 'clock-rolled-back' });
  });

  it('does not skip the clock check when state.json is damaged, and activating repairs it', async () => {
    const licence = await activated();
    writeFileSync(saved('state.json'), '{"lastSeenSecs":');
    await expect(licence.check()).rejects.toMatchObject({ code: 'LICENSE_STORAGE_FAILED' });
    accept();
    expect(await licence.activate(KEY)).toMatchObject({ status: 'licensed' });
  });
});

describe('refreshing', () => {
  it('is due a day after issue, once the lease has ended, and never without a key', async () => {
    expect(open().refreshDue()).toBe(false);
    const licence = await activated();
    expect(licence.refreshDue(new Date(ISSUED - 2 * DAY))).toBe(false);
    expect(licence.refreshDue(new Date(ISSUED + DAY - 1))).toBe(false);
    expect(licence.refreshDue(new Date(ISSUED + DAY))).toBe(true);

    accept(licenceFile({ leaseUntil: iso(ISSUED + HOUR), graceUntil: iso(ISSUED + HOUR) }));
    await licence.refresh();
    expect(licence.refreshDue(new Date(ISSUED + 2 * HOUR))).toBe(true);
  });

  it('saves the new file', async () => {
    const licence = await activated();
    vi.setSystemTime(ISSUED + 10 * DAY);
    accept(licenceFile({}, ISSUED + 10 * DAY));
    expect(await licence.refresh()).toMatchObject({ status: 'licensed', leaseUntil: new Date(ISSUED + 24 * DAY) });
    expect(lastRequest()).toMatchObject({ path: '/api/v1/licenses/refresh', body: { key: KEY, machineFingerprint: FINGERPRINT } });
    expect(licence.refreshDue()).toBe(false);
  });

  it('asks nothing of the server when no key is saved', async () => {
    expect(await open().refresh()).toEqual({ status: 'none' });
    expect(server).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'wrong_application', 'revoked', 'expired', 'suspended', 'not_activated'])(
    'deletes the licence and the key when refused as %s',
    async (reason) => {
      const licence = await activated();
      refuse(reason);
      expect(await licence.refresh()).toEqual({ status: 'refused', reason });
      expect(savedFiles()).toEqual([]);
      expect(await licence.check()).toEqual({ status: 'none' });
    },
  );

  it('keeps the key of a blocked machine, so a refresh after the unblock succeeds', async () => {
    const licence = await activated();
    refuse('device_blocked');
    expect(await licence.refresh()).toEqual({ status: 'refused', reason: 'device_blocked' });
    expect(await licence.check()).toEqual({ status: 'none' });
    accept();
    expect(await licence.refresh()).toMatchObject({ status: 'licensed' });
  });

  it('keeps everything when the answer is not about the key', async () => {
    const licence = await activated();
    server.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(licence.refresh()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    answer({ success: false, error: { code: 'BILLING_DISABLED', message: 'off' } }, 403);
    await expect(licence.refresh()).rejects.toMatchObject({ code: 'BILLING_DISABLED' });
    server.mockResolvedValueOnce(new Response('<html>Sign in to the Wi-Fi</html>', { status: 200 }));
    await expect(licence.refresh()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
    accept(licenceFile({ kid: 'a-newer-key' }));
    await expect(licence.refresh()).rejects.toMatchObject({ code: 'LICENSE_FILE_UNKNOWN_KID' });
    expect(await licence.check()).toMatchObject({ status: 'licensed' });
  });
});

describe('releasing the seat', () => {
  it('gives the seat back and deletes the saved files', async () => {
    const licence = await activated();
    answer({ ok: true, released: true });
    await licence.release();
    expect(lastRequest()).toMatchObject({ path: '/api/v1/licenses/deactivate', body: { key: KEY, machineFingerprint: FINGERPRINT } });
    expect(savedFiles()).toEqual([]);
    await expect(licence.release()).rejects.toMatchObject({ code: 'LICENSE_NOT_ACTIVATED' });
  });

  it('keeps the licence when the server cannot be reached', async () => {
    const licence = await activated();
    server.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(licence.release()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(await licence.check()).toMatchObject({ status: 'licensed' });
  });

  it('deletes the files and gives the reason when the server refuses the key', async () => {
    const licence = await activated();
    refuse('revoked');
    await expect(licence.release()).rejects.toMatchObject({ code: 'LICENSE_REJECTED', details: { reason: 'revoked' } });
    expect(savedFiles()).toEqual([]);
  });

  it('is not undone by a refresh that was still in flight', async () => {
    const licence = await activated();
    accept();
    answer({ ok: true, released: true });
    await Promise.all([licence.refresh(), licence.release()]);
    expect(savedFiles()).toEqual([]);
  });
});

describe('a codec', () => {
  const codec = {
    encrypt: (text: string) => Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
    decrypt: (data: Buffer) => Buffer.from(data.map((byte) => byte ^ 0x5a)).toString('utf8'),
  };

  it('is what the saved files pass through both ways', async () => {
    await activated({ codec });
    expect(readFileSync(saved('state.json'), 'utf8')).not.toContain(KEY);
    expect(readFileSync(saved('licence.json'), 'utf8')).not.toContain('lic_1');
    expect(await open({ codec }).check()).toMatchObject({ status: 'licensed' });
  });

  it('that cannot read the files back is a storage failure, not a missing licence', async () => {
    await activated({ codec });
    const locked = { ...codec, decrypt: () => { throw new Error('the keychain is locked'); } };
    await expect(open({ codec: locked }).check()).rejects.toMatchObject({ code: 'LICENSE_STORAGE_FAILED' });
    expect(await open({ codec }).check()).toMatchObject({ status: 'licensed' });
  });
});

describe('the headers for an update check', () => {
  it('carry the licence on the check and never on the download', async () => {
    const licence = await activated();
    expect(await licence.updateHeaders()).toEqual({
      check: {
        authorization: 'Bearer rp_pub_app_1',
        'x-rekey-license-key': KEY,
        'x-rekey-machine-fingerprint': FINGERPRINT,
      },
      download: { authorization: 'Bearer rp_pub_app_1' },
    });
  });

  it('need an activated licence', async () => {
    await expect(open().updateHeaders()).rejects.toMatchObject({ code: 'LICENSE_NOT_ACTIVATED' });
  });
});

describe('opening a licence', () => {
  it('refuses a secret key', () => {
    expect(() => open({ publishableKey: 'rp_live_secret' })).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID_PUBLISHABLE_KEY' }));
  });

  it("takes profile 'dual' only where the runtime can check it", () => {
    if (supportsDualProfile()) expect(() => open({ profile: 'dual' })).not.toThrow();
    else expect(() => open({ profile: 'dual' })).toThrow(expect.objectContaining({ code: 'CONFIG_DUAL_PROFILE_UNSUPPORTED' }));
  });

  it.runIf(Number(process.versions.node.split('.')[0]) >= 24)('finds ML-DSA-65 on Node 24', () => {
    expect(supportsDualProfile()).toBe(true);
  });
});
