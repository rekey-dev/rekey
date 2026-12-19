/**
 * Write the shared offline licence file test vectors to
 * packages/shared-types/test-vectors/licence-file/. Every client that verifies
 * licence files runs against them. Each run makes new keys, so rerun only when
 * the format changes, and commit the result.
 *
 *   pnpm --filter @rekey.dev/api exec tsx scripts/write-license-file-vectors.mts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPrivateKey } from 'node:crypto';
import { canonicalJson } from '../src/lib/canonical-json.js';
import { generateLicenseFileKeySet, signLicenseFile, type LicenseFile } from '../src/lib/license-file.js';

const outDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/shared-types/test-vectors/licence-file',
);

function signingKeys() {
  const { publicKeys, privateKeys } = generateLicenseFileKeySet();
  return {
    publicKeys,
    signing: {
      kid: publicKeys.kid,
      ed25519: createPrivateKey(privateKeys.ed25519),
      mlDsa65: createPrivateKey(privateKeys.mlDsa65),
    },
  };
}

const known = signingKeys();
const stranger = signingKeys();
const fingerprint = `sha256:${'3f'.repeat(32)}`;
const now = '2026-12-12T00:00:00Z';
const claims = {
  licenseId: 'lic_vector',
  applicationId: 'app_vector',
  subject: 'user:usr_vector',
  fingerprint,
  policy: 'default',
  entitlements: { max_devices: 3, pro: true, tier: 'gold' },
  issuedAt: '2026-12-11T10:00:00Z',
  leaseUntil: '2026-12-25T10:00:00Z',
  graceUntil: '2027-01-01T10:00:00Z',
  updatesUntil: null,
};

function flipFirstByte(signature: string): string {
  const bytes = Buffer.from(signature, 'base64url');
  bytes[0] = bytes[0]! ^ 0xff;
  return bytes.toString('base64url');
}

const valid = signLicenseFile(claims, known.signing);
const withVersion2 = (() => {
  const file = signLicenseFile(claims, known.signing);
  const { sig: _sig, ...rest } = file;
  return signLicenseFile({ ...rest, v: 2 } as never, known.signing) as LicenseFile;
})();

const otherFingerprint = `sha256:${'a0'.repeat(32)}`;
const tampered = { ...valid, entitlements: { ...valid.entitlements, max_devices: 300 } };
const badMlDsa = { ...valid, sig: { ...valid.sig, mlDsa65: flipFirstByte(valid.sig.mlDsa65) } };
const expiredLease = signLicenseFile({ ...claims, leaseUntil: '2026-12-11T23:59:59Z' }, known.signing);
const unknownKid = signLicenseFile(claims, stranger.signing);
const { sig: _unused, ...unsigned } = valid;
const { mlDsa65: _mlDsa65, ...ed25519Only } = valid.sig;

type Expected = { ok: true } | { ok: false; code: string };
interface Vector {
  description: string;
  file: unknown;
  fingerprint?: string;
  /** What a `dual` verifier returns, and an `ed25519` one unless `ed25519Expected` says otherwise. */
  expected: Expected;
  ed25519Expected?: Expected;
}
const vectors: Record<string, Vector> = {
  valid: { description: 'A file that verifies.', file: valid, expected: { ok: true } },
  tampered: {
    description: 'An entitlement changed after signing; neither signature holds, Ed25519 is checked first.',
    file: tampered,
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' },
  },
  'wrong-fingerprint': {
    description: 'A valid file presented on another machine.',
    file: valid,
    fingerprint: otherFingerprint,
    expected: { ok: false, code: 'LICENSE_FILE_WRONG_FINGERPRINT' },
  },
  'bad-ed25519-signature': {
    description: 'Only the Ed25519 signature is broken. Both profiles reject it.',
    file: { ...valid, sig: { ...valid.sig, ed25519: flipFirstByte(valid.sig.ed25519) } },
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' },
  },
  'bad-ml-dsa-signature': {
    description:
      'Only the ML-DSA-65 signature is broken. A dual verifier rejects it; an ed25519 verifier never checks it.',
    file: badMlDsa,
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE' },
    ed25519Expected: { ok: true },
  },
  'expired-lease': {
    description: 'Correctly signed, but the lease ended before `now`.',
    file: expiredLease,
    expected: { ok: false, code: 'LICENSE_FILE_LEASE_EXPIRED' },
  },
  'unknown-kid': {
    description: 'Correctly signed by a key set the verifier does not hold.',
    file: unknownKid,
    expected: { ok: false, code: 'LICENSE_FILE_UNKNOWN_KID' },
  },
  'unknown-version': {
    description: 'Correctly signed, with a format version this verifier does not know.',
    file: withVersion2,
    expected: { ok: false, code: 'LICENSE_FILE_UNKNOWN_VERSION' },
  },
  'no-signatures': {
    description: 'No `sig` at all. Every profile reports the Ed25519 signature, the first one it checks.',
    file: unsigned,
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' },
  },
  'missing-ml-dsa-signature': {
    description: 'The ML-DSA-65 signature is absent. A dual verifier rejects it; an ed25519 verifier never reads it.',
    file: { ...valid, sig: ed25519Only },
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE' },
    ed25519Expected: { ok: true },
  },
  'version-before-kid': {
    description: 'An unknown version from an unknown key set. The version is checked first.',
    file: { ...unknownKid, v: 2 },
    expected: { ok: false, code: 'LICENSE_FILE_UNKNOWN_VERSION' },
  },
  'kid-before-signature': {
    description: 'Tampered, from an unknown key set. The key set is checked before any signature.',
    file: { ...unknownKid, entitlements: { ...unknownKid.entitlements, max_devices: 300 } },
    expected: { ok: false, code: 'LICENSE_FILE_UNKNOWN_KID' },
  },
  'signature-before-fingerprint': {
    description: 'Tampered and presented on another machine. Signatures are checked before the fingerprint.',
    file: tampered,
    fingerprint: otherFingerprint,
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ED25519_SIGNATURE' },
  },
  'ml-dsa-before-fingerprint': {
    description:
      'A broken ML-DSA-65 signature on another machine. A dual verifier stops at the signature; an ed25519 verifier at the fingerprint.',
    file: badMlDsa,
    fingerprint: otherFingerprint,
    expected: { ok: false, code: 'LICENSE_FILE_BAD_ML_DSA_SIGNATURE' },
    ed25519Expected: { ok: false, code: 'LICENSE_FILE_WRONG_FINGERPRINT' },
  },
  'fingerprint-before-lease': {
    description: 'An expired lease on another machine. The fingerprint is checked before the lease.',
    file: expiredLease,
    fingerprint: otherFingerprint,
    expected: { ok: false, code: 'LICENSE_FILE_WRONG_FINGERPRINT' },
  },
};

mkdirSync(outDir, { recursive: true });
const write = (name: string, body: unknown) =>
  writeFileSync(path.join(outDir, `${name}.json`), `${JSON.stringify(body, null, 2)}\n`);
write('keys', { keys: [known.publicKeys] });
const { sig: _validSig, ...validClaims } = valid;
write('canonical', {
  description: 'The RFC 8785 bytes both signatures in valid.json cover, as a UTF-8 string.',
  file: valid,
  signedBytes: canonicalJson(validClaims),
});
for (const [name, v] of Object.entries(vectors)) {
  write(name, {
    description: v.description,
    now,
    fingerprint: v.fingerprint ?? fingerprint,
    file: v.file,
    expected: { dual: v.expected, ed25519: v.ed25519Expected ?? v.expected },
  });
}
process.stdout.write(`wrote the vectors to ${outDir}\n`);
