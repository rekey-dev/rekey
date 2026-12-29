/**
 * Uploads to an Application's own bucket. Rekey calls the host the operator
 * typed in, so it goes only to a public address, follows no redirect, and
 * passes on nothing the host answered beyond the status.
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { releasesChanged } from '../src/modules/releases/release-manifest-mirror.js';
import { letPanelUploadTo, letPanelUploadToManagedStorage } from '../src/modules/releases/release-upload-cors.js';
import { sweepReleaseUploads } from '../src/modules/releases/release-uploads.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const hashOf = (body: string) => createHash('sha512').update(body).digest('base64');
const OWN_KEY = { accessKeyId: 'AKIAOWNBUCKETKEY', secretAccessKey: 'own-bucket-secret-never-shown' };
const STORE_DETAIL = 'internal-detail-of-the-store';

interface Upload {
  uploadId: string;
  url: string;
  headers: Record<string, string>;
}

interface ReleaseOnTheWire {
  id: string;
  status: string;
  artifactUrl: string;
  upload: { storage: string; status: string; failure: string | null } | null;
}

// The stand-in bucket is what plays the Application's own one, redirects and refuses; a real server cannot.
describe.skipIf(process.env.RELEASE_TEST_S3_ENDPOINT !== undefined)('release uploads to an own bucket', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register } = releaseFixtures(() => app);
  // The suite allows private targets so fixtures can sit on loopback. Tests about the guard turn that off.
  const deployment = env as { WEBHOOK_ALLOW_PRIVATE_TARGETS: boolean };
  const suiteDefault = deployment.WEBHOOK_ALLOW_PRIVATE_TARGETS;

  beforeAll(async () => {
    bucket = await startTestBucket('own');
    bucket.trust(OWN_KEY.accessKeyId, OWN_KEY.secretAccessKey);
    __useManagedReleaseStorageForTests(null);
    app = await buildApp({ logger: false });
    await app.ready();

    // An own bucket is always reached over https and the test bucket speaks plain http.
    const send = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(`https://${bucket.host}/`)) return send(input, init);
      const plain = url.replace('https://', 'http://');
      return input instanceof Request ? send(new Request(plain, { method: input.method, headers: input.headers, body: input.body && (await input.arrayBuffer()) }), init) : send(plain, init);
    });
  });

  afterEach(() => {
    deployment.WEBHOOK_ALLOW_PRIVATE_TARGETS = suiteDefault;
    bucket.refuse(null);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    __useManagedReleaseStorageForTests(undefined);
    await app?.close();
    await bucket.close();
  });

  const operator = (w: Workspace) => ({ authorization: `Bearer ${w.operator}` });
  const at = (w: Workspace, path: string) => `/api/v1/tenant/applications/${w.applicationId}/${path}`;

  async function ownBucket(w: Workspace, host: string): Promise<void> {
    const res = await app.inject({ method: 'PUT', url: at(w, 'release-storage'), headers: operator(w), payload: { host, region: 'auto', ...OWN_KEY } });
    expect(res.statusCode, res.body).toBe(200);
  }

  async function issue(w: Workspace, body: string): Promise<Upload> {
    const res = await app.inject({
      method: 'POST',
      url: at(w, 'release-uploads'),
      headers: operator(w),
      payload: { fileName: 'App-1.0.0.exe', size: Buffer.byteLength(body), sha512: hashOf(body), version: '1.0.0', platform: 'windows', arch: 'x64' },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as Upload;
  }

  const registered = (w: Workspace, upload: Upload): Promise<LightMyRequestResponse> =>
    register(w, { platform: 'windows', arch: 'x64', version: '1.0.0', uploadId: upload.uploadId });

  async function read(w: Workspace, releaseId: string): Promise<ReleaseOnTheWire> {
    return (await app.inject({ method: 'GET', url: at(w, `releases/${releaseId}`), headers: operator(w) })).json().data as ReleaseOnTheWire;
  }

  async function settled(w: Workspace, releaseId: string): Promise<ReleaseOnTheWire> {
    for (let i = 0; i < 100; i++) {
      const now = await read(w, releaseId);
      if (now.upload?.status !== 'PENDING') return now;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the upload was never checked');
  }

  const uploadProven = async (w: Workspace) =>
    ((await app.inject({ method: 'GET', url: at(w, 'release-overview'), headers: operator(w) })).json().data as { storage: { uploadProven: boolean } })
      .storage.uploadProven;

  const CORS = () => `http://${bucket.host}/?cors`;
  const checkUploads = async (w: Workspace) =>
    app.inject({ method: 'POST', url: at(w, 'release-storage/check-uploads'), headers: operator(w) });
  const save = (w: Workspace) =>
    app.inject({ method: 'PUT', url: at(w, 'release-storage'), headers: operator(w), payload: { host: bucket.host, region: 'auto', ...OWN_KEY } });

  it('adds the CORS rule for the panel when the bucket is saved, and saves it anyway when the key may not', async () => {
    await bucket.remove(CORS());
    bucket.refuse('?cors', 403, undefined, 'PUT');
    const refused = await save(await workspace('own-cors-refused'));
    expect(refused.statusCode, refused.body).toBe(200);
    expect(refused.json().data).toMatchObject({ host: bucket.host, uploadCors: 'refused' });

    bucket.refuse(null);
    const allowed = await save(await workspace('own-cors-set'));
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().data.uploadCors).toBe('set');
  });

  it('fixes a bucket saved earlier without its keys, and keeps the rules it already had', async () => {
    const w = await workspace('own-cors-check');
    await ownBucket(w, bucket.host);
    const websiteRule = '<CORSRule><AllowedOrigin>https://www.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule>';
    await bucket.write(CORS(), `<CORSConfiguration>${websiteRule}</CORSConfiguration>`);

    const fixed = await checkUploads(w);
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect(fixed.json().data).toMatchObject({ storage: 'OWN', uploadCors: 'set', bucketStatus: null });
    const rules = await bucket.read(CORS());
    expect(rules).toContain(websiteRule);
    expect(rules).toContain(`<AllowedOrigin>${fixed.json().data.panelOrigin}</AllowedOrigin>`);

    const before = bucket.requests.length;
    expect((await checkUploads(w)).json().data.uploadCors).toBe('allowed');
    expect(bucket.requests.slice(before)).toEqual(['OPTIONS /upload-check']);
  });

  it('says the bucket gave no answer instead of waiting for it', async () => {
    const release = bucket.hold('/upload-check', 'OPTIONS');
    try {
      const check = await letPanelUploadTo(`https://${bucket.host}`, { region: 'auto', ...OWN_KEY }, 50);
      expect(check.uploadCors).toBe('unreachable');
    } finally {
      release();
    }
  });

  it('adds the rule once, however often it is checked before the bucket applies it', async () => {
    const w = await workspace('own-cors-once');
    await ownBucket(w, bucket.host);
    await bucket.remove(CORS());
    bucket.refuse('/upload-check', 403, undefined, 'OPTIONS');
    for (let i = 0; i < 3; i++) expect((await checkUploads(w)).json().data.uploadCors).toBe('set');
    bucket.refuse(null);
    expect((await bucket.read(CORS()))!.match(/<CORSRule>/g)).toHaveLength(1);
  });

  it('checks for the panel address in PANEL_URL, and skips the check when it is not a web address', async () => {
    const w = await workspace('own-cors-panel');
    await ownBucket(w, bucket.host);
    const settings = env as { PANEL_URL?: string | undefined };
    const configured = settings.PANEL_URL;
    try {
      settings.PANEL_URL = 'https://rekey.example.com/panel';
      expect((await checkUploads(w)).json().data.panelOrigin).toBe('https://rekey.example.com');
      for (const wrong of ['*', 'panel.example.com', 'localhost:3031']) {
        settings.PANEL_URL = wrong;
        const res = await checkUploads(w);
        expect(res.statusCode, wrong).toBe(200);
        expect(res.json().data, wrong).toMatchObject({ uploadCors: 'skipped', panelOrigin: null });
      }
    } finally {
      settings.PANEL_URL = configured;
    }
  });

  it('leaves the rules alone when the key may not read them, and says what the bucket answered', async () => {
    const w = await workspace('own-cors-unread');
    await ownBucket(w, bucket.host);
    await bucket.write(CORS(), '<CORSConfiguration><CORSRule><AllowedMethod>GET</AllowedMethod></CORSRule></CORSConfiguration>');
    bucket.refuse('?cors', 403, undefined, 'GET');
    const before = bucket.requests.length;
    const res = await checkUploads(w);
    expect(res.json().data).toMatchObject({ storage: 'OWN', uploadCors: 'refused', bucketStatus: 403 });
    expect(res.body).not.toContain(STORE_DETAIL);
    expect(bucket.requests.slice(before)).not.toContain('PUT /?cors');
  });

  it('sets the rule on managed storage at boot and from the check, and refuses the check with no storage', async () => {
    const w = await workspace('managed-cors');
    const none = await checkUploads(w);
    expect(none.statusCode).toBe(409);
    expect(none.json().error.code).toBe('RELEASE_STORAGE_NOT_CONFIGURED');

    __useManagedReleaseStorageForTests(bucket.storage);
    try {
      const warn = vi.fn();
      await letPanelUploadToManagedStorage({ warn });
      expect(warn).not.toHaveBeenCalled();
      expect((await checkUploads(w)).json().data).toMatchObject({ storage: 'MANAGED', uploadCors: 'allowed' });

      await bucket.remove(`${bucket.storage.endpoint}/${bucket.storage.bucket}/?cors`);
      bucket.refuse('?cors', 403, undefined, 'PUT');
      await letPanelUploadToManagedStorage({ warn });
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(bucket.storage.secretAccessKey);
    } finally {
      __useManagedReleaseStorageForTests(null);
    }
  });

  it('registers, checks and deletes a file in the own bucket, and records that the key can write', async () => {
    const w = await workspace('own-flow');
    await ownBucket(w, bucket.host);
    expect(await uploadProven(w)).toBe(false);
    const body = 'bytes in the own bucket';
    const upload = await issue(w, body);
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body })).status).toBe(200);
    // The signed length is the store's to enforce.
    const short = await issue(w, 'another length');
    expect((await fetch(short.url, { method: 'PUT', headers: short.headers, body: 'x' })).status).toBe(403);

    const created = await registered(w, upload);
    expect(created.statusCode, created.body).toBe(201);
    const release = await settled(w, (created.json().data as ReleaseOnTheWire).id);
    expect(release).toMatchObject({ status: 'PUBLISHED', upload: { storage: 'OWN', status: 'VERIFIED' } });
    expect(release.artifactUrl).toBe(`https://${bucket.host}/${w.applicationId}/${upload.uploadId}/App-1.0.0.exe`);
    expect(await uploadProven(w)).toBe(true);

    const stored = release.artifactUrl.replace('https://', 'http://');
    expect(await bucket.read(stored)).toBe(body);
    expect((await app.inject({ method: 'DELETE', url: at(w, `releases/${release.id}`), headers: operator(w) })).statusCode).toBe(200);
    expect(await bucket.read(stored)).toBeNull();

    // A new key has not been seen to write.
    await ownBucket(w, bucket.host);
    expect(await uploadProven(w)).toBe(false);
  });

  it('issues the address in the own bucket although the deployment has managed storage, and nowhere when there is neither', async () => {
    const w = await workspace('own-priority');
    const nowhere = await workspace('own-nowhere');
    const storageOf = async (of: Workspace) =>
      ((await app.inject({ method: 'GET', url: at(of, 'release-overview'), headers: operator(of) })).json().data as { storage: Record<string, unknown> }).storage;
    const payload = { fileName: 'App-1.0.0.exe', size: 3, sha512: hashOf('own'), version: '1.0.0', platform: 'windows', arch: 'x64' };

    const refused = await app.inject({ method: 'POST', url: at(nowhere, 'release-uploads'), headers: operator(nowhere), payload });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('RELEASE_STORAGE_NOT_CONFIGURED');
    expect(await storageOf(nowhere)).toMatchObject({ uploads: null, uploadProven: false, maxApplicationBytes: null });

    __useManagedReleaseStorageForTests(bucket.storage);
    try {
      expect(await storageOf(nowhere)).toMatchObject({ uploads: 'MANAGED', uploadProven: true });
      await ownBucket(w, 'my-bucket.s3.eu-west-1.amazonaws.com');
      const res = await app.inject({ method: 'POST', url: at(w, 'release-uploads'), headers: operator(w), payload });
      expect(res.statusCode, res.body).toBe(201);
      const upload = res.json().data as Upload;
      const target = new URL(upload.url);
      expect(target.origin).toBe('https://my-bucket.s3.eu-west-1.amazonaws.com');
      expect(target.pathname).toBe(`/${w.applicationId}/${upload.uploadId}/App-1.0.0.exe`);
      expect(target.searchParams.get('X-Amz-Credential')).toContain(OWN_KEY.accessKeyId);
      expect(res.body).not.toContain(OWN_KEY.secretAccessKey);
      expect(await storageOf(w)).toMatchObject({ uploads: 'OWN', uploadProven: false, usedBytes: 0 });
    } finally {
      __useManagedReleaseStorageForTests(null);
    }
  });

  it('never calls an own bucket host on a loopback, private or link-local address', async () => {
    deployment.WEBHOOK_ALLOW_PRIVATE_TARGETS = false;
    // The first is the test bucket itself, so a request that got through would be seen arriving.
    for (const [slug, host] of [
      ['loopback', bucket.host],
      ['loopback-name', `localhost:${new URL(bucket.storage.endpoint).port}`],
      ['private', '10.0.0.5'],
      ['metadata', '169.254.169.254'],
    ] as const) {
      const w = await workspace(`own-guard-${slug}`);
      await ownBucket(w, host);
      const upload = await issue(w, 'never fetched');
      const before = bucket.requests.length;

      const refused = await registered(w, upload);
      expect(refused.statusCode, `${host}: ${refused.body}`).toBe(400);
      expect(refused.json().error.code).toBe('SSRF_BLOCKED');
      expect(await prisma.release.count({ where: { applicationId: w.applicationId } })).toBe(0);

      // The cleanup reaches the same host a day later, and is held to the same rule.
      const tomorrow = new Date(Date.now() + 25 * 60 * 60 * 1000);
      expect((await sweepReleaseUploads(releasesChanged, tomorrow)).discarded).toBe(0);
      expect(bucket.requests.length, host).toBe(before);
      const row = await prisma.releaseUpload.findUniqueOrThrow({ where: { id: upload.uploadId } });
      expect(row).toMatchObject({ status: 'DISCARDING', discardAttempts: 1 });
      await prisma.releaseUpload.deleteMany({ where: { applicationId: w.applicationId } });
    }
  });

  it('follows no redirect from an own bucket, and says only that it got no answer', async () => {
    const hits: string[] = [];
    const inside = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.end('inside the network');
    });
    await new Promise<void>((done) => inside.listen(0, '127.0.0.1', done));
    try {
      const w = await workspace('own-redirect');
      await ownBucket(w, bucket.host);
      const upload = await issue(w, 'redirected');
      bucket.refuse(upload.uploadId, 302, `http://127.0.0.1:${(inside.address() as AddressInfo).port}/internal`);

      const refused = await registered(w, upload);
      expect(refused.statusCode, refused.body).toBe(502);
      expect(refused.json().error.code).toBe('RELEASE_STORAGE_UNREACHABLE');
      expect(refused.body).not.toContain('inside the network');
      expect(hits).toEqual([]);
    } finally {
      await new Promise((done) => inside.close(done));
    }
  });

  it('answers with a stable code when the bucket cannot be reached at all', async () => {
    const w = await workspace('own-unreachable');
    // Nothing listens there.
    await ownBucket(w, '127.0.0.1:1');
    const upload = await issue(w, 'nowhere');
    const refused = await registered(w, upload);
    expect(refused.statusCode, refused.body).toBe(502);
    expect(refused.json().error).toMatchObject({ code: 'RELEASE_STORAGE_UNREACHABLE' });
    expect(refused.json().error.fix).toContain('release storage settings');
  });

  it('passes on the status of a refusal and nothing the host wrote', async () => {
    const w = await workspace('own-refusal');
    await ownBucket(w, bucket.host);
    const body = 'refused later';
    const upload = await issue(w, body);
    await fetch(upload.url, { method: 'PUT', headers: upload.headers, body });

    bucket.refuse(upload.uploadId);
    const refused = await registered(w, upload);
    expect(refused.statusCode, refused.body).toBe(502);
    expect(refused.json().error).toMatchObject({ code: 'RELEASE_STORAGE_REFUSED', details: { status: 403 } });
    expect(refused.body).not.toContain(STORE_DETAIL);
    expect(refused.body).not.toContain(OWN_KEY.secretAccessKey);

    // Bound while the store answers, then refused when the check reads it.
    bucket.refuse(null);
    const release = (await registered(w, upload)).json().data as ReleaseOnTheWire;
    await settled(w, release.id);
    await prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { status: 'PENDING', claimedUntil: null } });
    // A refused read is the one answer that comes with a body.
    bucket.refuse(upload.uploadId, 403, undefined, 'GET');
    await sweepReleaseUploads(releasesChanged);
    const waiting = await read(w, release.id);
    expect(waiting.upload).toMatchObject({ status: 'PENDING' });
    expect(waiting.upload!.failure).toContain('HTTP 403');
    expect(waiting.upload!.failure).not.toContain(STORE_DETAIL);
  });

  it('fails a file that was uploaded with headers that change how it is served', async () => {
    const w = await workspace('own-headers');
    await ownBucket(w, bucket.host);
    const body = 'served as something else';
    const upload = await issue(w, body);
    // Not signed, so the store takes them.
    const sent = await fetch(upload.url, { method: 'PUT', headers: { ...upload.headers, 'content-encoding': 'gzip', 'cache-control': 'max-age=31536000' }, body });
    expect(sent.status).toBe(200);

    const release = await settled(w, ((await registered(w, upload)).json().data as ReleaseOnTheWire).id);
    expect(release).toMatchObject({ status: 'DRAFT', upload: { status: 'FAILED' } });
    expect(release.upload!.failure).toContain('cache-control, content-encoding');
  });
});
