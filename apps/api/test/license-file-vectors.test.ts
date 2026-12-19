/**
 * The shared licence file vectors, checked with node:crypto under both
 * verifier profiles. Every client that verifies licence files runs the same
 * files, so a change that breaks one here breaks them all.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/lib/canonical-json.js';
import {
  verifyLicenseFile,
  type LicenseFilePublicKeySet,
  type LicenseFileVerifyProfile,
} from '../src/lib/license-file.js';

const dir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/shared-types/test-vectors/licence-file',
);
const read = <T>(name: string): T => JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as T;

type Expected = { ok: true } | { ok: false; code: string };
interface Vector {
  now: string;
  fingerprint: string;
  file: Record<string, unknown>;
  expected: Record<LicenseFileVerifyProfile, Expected>;
}

const { keys } = read<{ keys: LicenseFilePublicKeySet[] }>('keys.json');
const vectorNames = readdirSync(dir)
  .filter((f) => f.endsWith('.json') && f !== 'keys.json' && f !== 'canonical.json')
  .sort();

describe('licence file test vectors', () => {
  it('cover every failure with its own code', () => {
    const dualCodes = vectorNames.map((n) => read<Vector>(n).expected.dual).flatMap((e) => (e.ok ? [] : [e.code]));
    expect(new Set(dualCodes)).toEqual(
      new Set([
        'LICENSE_FILE_UNKNOWN_VERSION',
        'LICENSE_FILE_UNKNOWN_KID',
        'LICENSE_FILE_BAD_ED25519_SIGNATURE',
        'LICENSE_FILE_BAD_ML_DSA_SIGNATURE',
        'LICENSE_FILE_WRONG_FINGERPRINT',
        'LICENSE_FILE_LEASE_EXPIRED',
      ]),
    );
  });

  for (const profile of ['dual', 'ed25519'] as const) {
    for (const name of vectorNames) {
      it(`${name} under the ${profile} profile`, () => {
        const v = read<Vector>(name);
        const result = verifyLicenseFile(v.file, {
          profile,
          publicKeys: keys,
          fingerprint: v.fingerprint,
          now: new Date(v.now),
        });
        const expected = v.expected[profile];
        expect(result.ok ? { ok: true } : { ok: false, code: result.code }).toEqual(expected);
        if (result.ok) {
          expect(result.signaturesChecked).toEqual(profile === 'dual' ? ['ed25519', 'mlDsa65'] : ['ed25519']);
        }
      });
    }
  }

  it('are the same files the Rust client crate carries', () => {
    const crateDir = path.resolve(dir, '../../../../crates/rekey-client/test-vectors/licence-file');
    const names = readdirSync(dir).sort();
    expect(readdirSync(crateDir).sort()).toEqual(names);
    for (const name of names) {
      expect(readFileSync(path.join(crateDir, name), 'utf8'), name).toBe(readFileSync(path.join(dir, name), 'utf8'));
    }
  });

  it('signs the RFC 8785 bytes recorded in canonical.json', () => {
    const { file, signedBytes } = read<{ file: Record<string, unknown>; signedBytes: string }>('canonical.json');
    const { sig: _sig, ...claims } = file;
    expect(canonicalJson(claims as Parameters<typeof canonicalJson>[0])).toBe(signedBytes);
  });
});

describe('RFC 8785 canonical JSON', () => {
  it('sorts keys by UTF-16 code unit and drops whitespace', () => {
    expect(canonicalJson({ b: [1, { z: null, a: true }], a: 'x', '€': 1, '😀': 2, A: 3 })).toBe(
      '{"A":3,"a":"x","b":[1,{"a":true,"z":null}],"€":1,"😀":2}',
    );
  });

  it('writes numbers the way ECMAScript does', () => {
    expect(canonicalJson([1e21, 1e-7, 0.000001, -0, 333333333.3333333, 4.5])).toBe(
      '[1e+21,1e-7,0.000001,0,333333333.3333333,4.5]',
    );
  });

  it('matches the RFC 8785 sorting sample, where UTF-16 order differs from code point order', () => {
    const input = JSON.parse(
      '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One",' +
        '"\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}',
    ) as Record<string, string>;
    const order = ['\r', '1', '\u0080', 'ö', '€', '😀', 'דּ'];
    expect(canonicalJson(input)).toBe(`{${order.map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`).join(',')}}`);
  });

  it('matches the RFC 8785 serialisation sample', () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    ) as Parameters<typeof canonicalJson>[0];
    expect(canonicalJson(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('matches the RFC 8785 number samples', () => {
    const samples: Array<[string, string]> = [
      ['0000000000000000', '0'],
      ['8000000000000000', '0'],
      ['0000000000000001', '5e-324'],
      ['8000000000000001', '-5e-324'],
      ['7fefffffffffffff', '1.7976931348623157e+308'],
      ['ffefffffffffffff', '-1.7976931348623157e+308'],
      ['4340000000000000', '9007199254740992'],
      ['c340000000000000', '-9007199254740992'],
      ['4430000000000000', '295147905179352830000'],
      ['44b52d02c7e14af5', '9.999999999999997e+22'],
      ['44b52d02c7e14af6', '1e+23'],
      ['44b52d02c7e14af7', '1.0000000000000001e+23'],
      ['444b1ae4d6e2ef4e', '999999999999999700000'],
      ['444b1ae4d6e2ef4f', '999999999999999900000'],
      ['444b1ae4d6e2ef50', '1e+21'],
      ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'],
      ['3eb0c6f7a0b5ed8d', '0.000001'],
      ['41b3de4355555553', '333333333.3333332'],
      ['41b3de4355555554', '333333333.33333325'],
      ['41b3de4355555555', '333333333.3333333'],
      ['41b3de4355555556', '333333333.3333334'],
      ['41b3de4355555557', '333333333.33333343'],
      ['becbf647612f3696', '-0.0000033333333333333333'],
      ['43143ff3c1cb0959', '1424953923781206.2'],
    ];
    for (const [bits, expected] of samples) {
      expect(canonicalJson(Buffer.from(bits, 'hex').readDoubleBE(0))).toBe(expected);
    }
  });

  it('refuses a number JSON cannot hold', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});
