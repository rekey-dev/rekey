/**
 * Write the shared release manifest test vectors to
 * packages/shared-types/test-vectors/release-manifest/. Every client that
 * verifies a manifest or changelog runs against them. Each run makes new keys,
 * so rerun only when the format changes, and commit the result.
 *
 *   pnpm --filter @rekey.dev/api exec tsx scripts/write-release-manifest-vectors.mts
 */
import { createPrivateKey } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson } from '../src/lib/canonical-json.js';
import { generateLicenseFileKeySet, signDocument } from '../src/lib/license-file.js';
import { releaseChangelog, releaseManifest, type ManifestRow } from '../src/modules/releases/release-manifest.js';

const outDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/shared-types/test-vectors/release-manifest',
);

const { publicKeys, privateKeys } = generateLicenseFileKeySet();
const keys = {
  kid: publicKeys.kid,
  ed25519: createPrivateKey(privateKeys.ed25519),
  mlDsa65: createPrivateKey(privateKeys.mlDsa65),
};

const target = { applicationId: 'app_vector', channel: 'latest', platform: 'windows' };
const row = (over: Partial<ManifestRow>): ManifestRow => ({
  version: '1.4.0',
  arch: 'x64',
  format: 'exe',
  artifactUrl: 'https://downloads.example.com/My%20App-Setup-1.4.0.exe',
  size: 81234567n,
  sha512: `${'A'.repeat(86)}==`,
  releaseDate: new Date('2026-12-10T09:00:00.000Z'),
  notes: 'Faster start.\nFixes "Save as" on network drives.',
  signature: null,
  minimumVersion: '1.2.0',
  rolloutPercentage: 100,
  ...over,
});
const rows = [
  row({}),
  row({ format: 'msi', artifactUrl: 'https://downloads.example.com/MyApp-1.4.0.msi', size: 80000001n, minimumVersion: null }),
  row({ arch: 'arm64', artifactUrl: 'https://downloads.example.com/MyApp-Setup-1.4.0-arm64.exe', minimumVersion: null }),
  row({ version: '1.3.0', releaseDate: new Date('2026-11-02T09:00:00.000Z'), notes: null, minimumVersion: null }),
];

function flipFirstByte(signature: string): string {
  const bytes = Buffer.from(signature, 'base64url');
  bytes[0] = bytes[0]! ^ 0xff;
  return bytes.toString('base64url');
}

const issuedAt = new Date('2026-12-13T10:00:00.000Z');
const manifest = signDocument(releaseManifest(rows, target, issuedAt)!, keys);
const changelog = signDocument(releaseChangelog(rows, target, issuedAt)!, keys);
const { sig: _sig, ...unsigned } = manifest;
const staged = row({
  version: '1.5.0',
  artifactUrl: 'https://downloads.example.com/MyApp-Setup-1.5.0.exe',
  releaseDate: new Date('2026-12-12T09:00:00.000Z'),
  minimumVersion: '1.4.0',
  rolloutPercentage: 25,
});

const vectors = {
  valid: { description: 'A manifest that verifies.', document: manifest, expected: { dual: true, ed25519: true } },
  rollout: {
    description:
      'A staged rollout: 1.4.0 is offered to everyone and 1.5.0 to installs whose bucket is below 25. The floor 1.5.0 sets counts only inside the rollout.',
    document: signDocument(releaseManifest([...rows, staged], target, issuedAt)!, keys),
    expected: { dual: true, ed25519: true },
  },
  'staged-only': {
    description:
      'No version is fully rolled out, so the top level offers nothing (version null, no files, no floor) and the staged version is only under rollout.',
    document: signDocument(releaseManifest([staged], target, issuedAt)!, keys),
    expected: { dual: true, ed25519: true },
  },
  changelog: { description: 'A changelog that verifies.', document: changelog, expected: { dual: true, ed25519: true } },
  tampered: {
    description: 'The minimum version changed after signing; neither signature holds.',
    document: { ...manifest, minimumVersion: '1.4.0' },
    expected: { dual: false, ed25519: false },
  },
  'bad-ml-dsa-signature': {
    description: 'The ML-DSA-65 signature is damaged. Only a verifier that checks both refuses it.',
    document: { ...manifest, sig: { ...manifest.sig, mlDsa65: flipFirstByte(manifest.sig.mlDsa65) } },
    expected: { dual: false, ed25519: true },
  },
};

mkdirSync(outDir, { recursive: true });
const write = (name: string, value: unknown) =>
  writeFileSync(path.join(outDir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
write('keys', { keys: [publicKeys] });
write('canonical', {
  description: 'The RFC 8785 bytes both signatures in valid.json cover, as a UTF-8 string.',
  document: manifest,
  signedBytes: canonicalJson(unsigned as unknown as Parameters<typeof canonicalJson>[0]),
});
for (const [name, vector] of Object.entries(vectors)) write(name, vector);
