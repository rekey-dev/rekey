/**
 * With a release signing key set, a file goes live only when its minisign
 * signature verifies against that key over the bytes Rekey checked. A stolen
 * CI token can then attach a signature, but not one that would ship.
 */

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { legacySignatureVerifies } from '../src/modules/releases/release-signature-check.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

interface KeyPair {
  keyId: Buffer;
  privateKey: KeyObject;
  /** The `.pub` file minisign writes, in base64 the way Tauri's config holds it. */
  tauriPublicKey: string;
}

function keyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = randomBytes(8);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const line = Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64');
  return { keyId, privateKey, tauriPublicKey: Buffer.from(`untrusted comment: minisign public key\n${line}\n`).toString('base64') };
}

/** A minisign signature as `tauri build` writes the `.sig`: the signature file's text, in base64. */
function minisign(pair: KeyPair, body: string, algorithm: 'Ed' | 'ED'): string {
  const message = algorithm === 'ED' ? createHash('blake2b512').update(body).digest() : Buffer.from(body);
  const signature = sign(null, message, pair.privateKey);
  const trusted = 'timestamp:1765000000\tfile:app.tar.gz';
  const global = sign(null, Buffer.concat([signature, Buffer.from(trusted)]), pair.privateKey);
  const text =
    'untrusted comment: signature from tauri secret key\n' +
    `${Buffer.concat([Buffer.from(algorithm), pair.keyId, signature]).toString('base64')}\n` +
    `trusted comment: ${trusted}\n${global.toString('base64')}\n`;
  return Buffer.from(text).toString('base64');
}

describe('minisign signature format', () => {
  // A vector minisign itself produced (from the minisign-verify crate), so the parser is not only checked against itself.
  const publicKey = 'RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3';
  const signature =
    'untrusted comment: signature from minisign secret key\n' +
    'RWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\n' +
    'trusted comment: timestamp:1555779966\tfile:test\n' +
    'QtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==';

  it('verifies a signature minisign made over the file, and refuses other bytes or another trusted comment', () => {
    expect(legacySignatureVerifies(publicKey, signature, Buffer.from('test'))).toBe(true);
    expect(legacySignatureVerifies(publicKey, signature, Buffer.from('tesT'))).toBe(false);
    expect(legacySignatureVerifies(publicKey, signature.replace('file:test', 'file:evil'), Buffer.from('test'))).toBe(false);
  });

  it('keeps a trusted comment byte for byte, and refuses base64 that is not padded', () => {
    const pair = keyPair();
    const signature = sign(null, Buffer.from('test'), pair.privateKey);
    const trusted = 'timestamp:1\tfile:test ';
    const global = sign(null, Buffer.concat([signature, Buffer.from(trusted)]), pair.privateKey);
    const sigLine = Buffer.concat([Buffer.from('Ed'), pair.keyId, signature]).toString('base64');
    const text = (line: string) => `untrusted comment: x\n${line}\ntrusted comment: ${trusted}\n${global.toString('base64')}\n`;
    expect(legacySignatureVerifies(pair.tauriPublicKey, text(sigLine), Buffer.from('test'))).toBe(true);
    expect(legacySignatureVerifies(pair.tauriPublicKey, text(sigLine.replace(/=+$/, '')), Buffer.from('test'))).toBe(false);
  });
});

describe('release signature verification', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register, patchRelease } = releaseFixtures(() => app);

  beforeAll(async () => {
    bucket = await startTestBucket('signatures', { maxFileBytes: 2000, maxApplicationBytes: 50_000 });
    __useManagedReleaseStorageForTests(bucket.storage);
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    __useManagedReleaseStorageForTests(undefined);
    await app.close();
    await bucket.close();
  });

  const appUrl = (w: Workspace) => `/api/v1/tenant/applications/${w.applicationId}`;

  function setKey(w: Workspace, publicKey: string, bearer = w.operator) {
    return app.inject({
      method: 'PUT',
      url: `${appUrl(w)}/release-signing-key`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { format: 'MINISIGN', publicKey },
    });
  }

  async function signedWorkspace(slug: string): Promise<{ w: Workspace; pair: KeyPair }> {
    const w = await workspace(slug);
    const pair = keyPair();
    const res = await setKey(w, pair.tauriPublicKey);
    expect(res.statusCode, res.body).toBe(200);
    return { w, pair };
  }

  /** Upload `body`, register it to publish on its check, and wait for the check. */
  async function uploadAndRegister(w: Workspace, version: string, body: string, signature?: string) {
    const issued = await app.inject({
      method: 'POST',
      url: `${appUrl(w)}/release-uploads`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { fileName: `App-${version}.exe`, size: Buffer.byteLength(body), sha512: sha512(body), version, platform: 'windows', arch: 'x64' },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const upload = issued.json().data as { uploadId: string; url: string; headers: Record<string, string> };
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body })).ok).toBe(true);
    const created = await register(w, { platform: 'windows', arch: 'x64', version, uploadId: upload.uploadId, ...(signature && { signature }) });
    expect(created.statusCode, created.body).toBe(201);
    const releaseId = (created.json().data as { id: string }).id;
    for (let i = 0; i < 100; i++) {
      const file = await versionFile(w, version);
      if (file.upload.status !== 'PENDING') return file;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the upload of ${releaseId} was never checked`);
  }

  async function versionFile(w: Workspace, version: string) {
    const res = await app.inject({ method: 'GET', url: `${appUrl(w)}/release-versions/${version}`, headers: { authorization: `Bearer ${w.operator}` } });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { files: Array<{ id: string; status: string; upload: { status: string }; signatureCheck: { status: string } | null }> }).files[0]!;
  }

  function publishVersion(w: Workspace, version: string) {
    return app.inject({
      method: 'PATCH',
      url: `${appUrl(w)}/release-versions/${version}`,
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { status: 'PUBLISHED' },
    });
  }

  it('publishes an uploaded file on its check when its prehashed (ED) signature verifies', async () => {
    const { w, pair } = await signedWorkspace('sig-ed-prehashed');
    const body = 'installer bytes, prehashed';
    const file = await uploadAndRegister(w, '1.0.0', body, minisign(pair, body, 'ED'));
    expect(file).toMatchObject({ status: 'PUBLISHED', signatureCheck: { status: 'verified' } });
  });

  it('publishes an uploaded file on its check when its legacy (Ed) signature verifies', async () => {
    const { w, pair } = await signedWorkspace('sig-ed-legacy');
    const body = 'installer bytes, legacy';
    const file = await uploadAndRegister(w, '1.0.0', body, minisign(pair, body, 'Ed'));
    expect(file).toMatchObject({ status: 'PUBLISHED', signatureCheck: { status: 'verified' } });
  });

  it('keeps a tampered file a draft and refuses to publish it', async () => {
    const { w, pair } = await signedWorkspace('sig-tampered');
    const file = await uploadAndRegister(w, '1.0.0', 'installer bytes, swapped', minisign(pair, 'installer bytes, signed', 'ED'));
    expect(file).toMatchObject({ status: 'DRAFT', upload: { status: 'VERIFIED' }, signatureCheck: { status: 'invalid' } });

    const res = await publishVersion(w, '1.0.0');
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'RELEASE_SIGNATURE_INVALID', fix: expect.stringContaining('Releases Setup') });
  });

  it('refuses a file signed with another key, through the version and the file', async () => {
    const { w } = await signedWorkspace('sig-wrong-key');
    const body = 'installer bytes, other key';
    const file = await uploadAndRegister(w, '1.0.0', body, minisign(keyPair(), body, 'ED'));
    expect(file).toMatchObject({ status: 'DRAFT', signatureCheck: { status: 'invalid' } });

    expect((await publishVersion(w, '1.0.0')).json().error.code).toBe('RELEASE_SIGNATURE_INVALID');
    expect((await patchRelease(w, file.id, { status: 'PUBLISHED' })).json().error.code).toBe('RELEASE_SIGNATURE_INVALID');
  });

  it('refuses a file with no signature, and publishes it once a verifying one is attached', async () => {
    const { w, pair } = await signedWorkspace('sig-missing');
    const body = 'installer bytes, signed later';
    const file = await uploadAndRegister(w, '1.0.0', body);
    expect(file).toMatchObject({ status: 'DRAFT', signatureCheck: { status: 'unsigned' } });

    const refused = await publishVersion(w, '1.0.0');
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error).toMatchObject({ code: 'RELEASE_SIGNATURE_MISSING', fix: expect.stringContaining('signature') });

    expect((await patchRelease(w, file.id, { signature: minisign(pair, body, 'ED') })).statusCode).toBe(200);
    const published = await publishVersion(w, '1.0.0');
    expect(published.statusCode, published.body).toBe(200);
  });

  it('publishes a file linked by address when its signature is by the signing key, and refuses another key', async () => {
    const { w, pair } = await signedWorkspace('sig-by-address');
    const hosted = (version: string, signer: KeyPair) =>
      register(w, {
        platform: 'windows',
        arch: 'x64',
        version,
        artifactUrl: `https://downloads.example.com/App-${version}.exe`,
        sha512: sha512('x'),
        size: 1,
        signature: minisign(signer, 'x', 'ED'),
      });
    const ours = await hosted('1.0.0', pair);
    expect(ours.statusCode, ours.body).toBe(201);
    expect(ours.json().data.status).toBe('PUBLISHED');

    const theirs = await hosted('1.0.1', keyPair());
    expect(theirs.statusCode, theirs.body).toBe(409);
    expect(theirs.json().error.code).toBe('RELEASE_SIGNATURE_INVALID');
  });

  it('takes the key from a signed-in session only', async () => {
    const w = await workspace('sig-key-session');
    const minted = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/api-tokens',
      headers: { authorization: `Bearer ${w.operator}` },
      payload: { name: 'ci', scopes: ['applications:write', 'releases:publish'] },
    });
    const token = (minted.json().data as { rawToken: string }).rawToken;
    const refused = await setKey(w, keyPair().tauriPublicKey, token);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.code).toBe('OPERATOR_TOKEN_NOT_ACCEPTED');

    const invalid = await setKey(w, 'not a key');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('RELEASE_SIGNING_KEY_INVALID');
  });
});
