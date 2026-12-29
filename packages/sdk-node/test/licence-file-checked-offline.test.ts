/**
 * `verifyLicenseFile` against the shared licence file vectors the API signs,
 * so the SDK and the server agree on every file.
 */

import { generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { verifyLicenseFile, type ReleaseSigningKeySet } from '../src/index.js';
import { canonicalJson } from '../src/releases.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared-types/test-vectors/licence-file');
const read = <T>(name: string): T => JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as T;

type Expected = { ok: true } | { ok: false; code: string };
interface Vector {
  now: string;
  fingerprint: string;
  file: Record<string, unknown>;
  expected: Record<'dual' | 'ed25519', Expected>;
}

const { keys } = read<{ keys: ReleaseSigningKeySet[] }>('keys.json');
const names = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'keys.json' && f !== 'canonical.json').sort();

describe('a licence file checked with no network', () => {
  for (const name of names) {
    for (const profile of ['dual', 'ed25519'] as const) {
      it(`${name} under ${profile}`, () => {
        const vector = read<Vector>(name);
        const result = verifyLicenseFile(vector.file, {
          publicKeys: keys,
          profile,
          applicationId: String(vector.file.applicationId),
          fingerprint: vector.fingerprint,
          now: new Date(vector.now),
        });
        const want = vector.expected[profile];
        expect(result.ok).toBe(want.ok);
        if (!want.ok && !result.ok) expect(result.code).toBe(want.code);
      });
    }
  }

  const valid = read<Vector>('valid.json');
  const base = { publicKeys: keys, profile: 'dual' as const, fingerprint: valid.fingerprint, now: new Date(valid.now) };

  it('refuses a file signed for another product on the same server', () => {
    expect(verifyLicenseFile(valid.file, { ...base, applicationId: 'app_other' })).toEqual({
      ok: false,
      code: 'LICENSE_FILE_WRONG_APPLICATION',
    });
  });

  it('says whether an ended lease is still in grace', () => {
    const check = { ...base, applicationId: String(valid.file.applicationId) };
    const between = new Date(Date.parse(String(valid.file.leaseUntil)) + 1000);
    const after = new Date(Date.parse(String(valid.file.graceUntil)) + 1000);
    expect(verifyLicenseFile(valid.file, { ...check, now: between })).toMatchObject({ code: 'LICENSE_FILE_LEASE_EXPIRED', inGrace: true });
    expect(verifyLicenseFile(valid.file, { ...check, now: after })).toMatchObject({ code: 'LICENSE_FILE_LEASE_EXPIRED', inGrace: false });
  });

  it('refuses something that is not a licence file at all', () => {
    expect(verifyLicenseFile(null, { ...base, applicationId: 'app_vector' })).toEqual({ ok: false, code: 'LICENSE_FILE_UNKNOWN_VERSION' });
  });

  it('refuses a build dated after the update window, and runs one dated inside it', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const unsigned = { ...valid.file, kid: 'test-key', updatesUntil: '2026-06-30T23:59:59Z' } as Record<string, unknown>;
    delete unsigned.sig;
    const file = { ...unsigned, sig: { ed25519: sign(null, Buffer.from(canonicalJson(unsigned), 'utf8'), privateKey).toString('base64url'), mlDsa65: '' } };
    const check = {
      publicKeys: [{ kid: 'test-key', ed25519: String(publicKey.export({ format: 'jwk' }).x), mlDsa65: '' }],
      profile: 'ed25519' as const,
      applicationId: String(valid.file.applicationId),
      fingerprint: valid.fingerprint,
      now: new Date(valid.now),
    };
    expect(verifyLicenseFile(file, { ...check, buildDate: new Date('2026-09-01T00:00:00Z') })).toMatchObject({ ok: false, code: 'LICENSE_FILE_BUILD_NOT_COVERED' });
    expect(verifyLicenseFile(file, { ...check, buildDate: new Date('2026-03-01T00:00:00Z') }).ok).toBe(true);
    expect(verifyLicenseFile(file, check).ok).toBe(true);
    expect(verifyLicenseFile(valid.file, { ...base, applicationId: String(valid.file.applicationId), buildDate: new Date('2099-01-01T00:00:00Z') }).ok).toBe(true);
  });
});
