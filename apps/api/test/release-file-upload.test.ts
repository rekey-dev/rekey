/**
 * Uploading an installer through Rekey: the address is for one object under
 * the Application's own prefix, and the release that names the upload cannot
 * be published until the stored file has the declared size and SHA-512.
 */

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { releasesChanged } from '../src/modules/releases/release-manifest-mirror.js';
import { safeFileName, sweepReleaseUploads } from '../src/modules/releases/release-uploads.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const hashOf = (body: string) => createHash('sha512').update(body).digest('base64');

interface Upload {
  uploadId: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

interface ReleaseOnTheWire {
  id: string;
  status: string;
  format: string;
  artifactUrl: string;
  size: number;
  sha512: string;
  upload: { storage: string; status: string; failure: string | null; publishWhenVerified: boolean } | null;
}

describe('release file upload', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register, patchRelease, publicDocument, requestDownload, setDownloadAccess } = releaseFixtures(() => app);

  beforeAll(async () => {
    bucket = await startTestBucket('upload', { maxFileBytes: 2000, maxApplicationBytes: 5000 });
    __useManagedReleaseStorageForTests(bucket.storage);
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    __useManagedReleaseStorageForTests(undefined);
    await app.close();
    await bucket.close();
  });

  const operator = (w: Workspace) => ({ authorization: `Bearer ${w.operator}` });

  function issue(w: Workspace, fileName: string, body: string, over: Record<string, unknown> = {}): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-uploads`,
      headers: operator(w),
      // The release named here is checked only for already existing, so one no test registers serves every upload.
      payload: { fileName, size: Buffer.byteLength(body), sha512: hashOf(body), version: '99.0.0', platform: 'windows', arch: 'x64', ...over },
    });
  }

  function put(upload: Upload, body: string): Promise<Response> {
    return fetch(upload.url, { method: 'PUT', headers: upload.headers, body });
  }

  /** Ask for an upload and send the bytes. `sent` differs from `declared` when the test is about a mismatch. */
  async function uploaded(w: Workspace, fileName: string, declared: string, sent = declared): Promise<Upload> {
    const res = await issue(w, fileName, declared);
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().data as Upload;
    expect((await put(upload, sent)).ok).toBe(true);
    return upload;
  }

  const release = (version: string, uploadId: string, over: Record<string, unknown> = {}) => ({
    platform: 'windows',
    arch: 'x64',
    version,
    uploadId,
    ...over,
  });

  async function read(w: Workspace, releaseId: string): Promise<ReleaseOnTheWire> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases/${releaseId}`,
      headers: operator(w),
    });
    return res.json().data as ReleaseOnTheWire;
  }

  async function settled(w: Workspace, releaseId: string): Promise<ReleaseOnTheWire> {
    for (let i = 0; i < 100; i++) {
      const now = await read(w, releaseId);
      if (now.upload?.status !== 'PENDING') return now;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the upload was never checked');
  }

  const overview = async (w: Workspace) =>
    (
      await app.inject({ method: 'GET', url: `/api/v1/tenant/applications/${w.applicationId}/release-overview`, headers: operator(w) })
    ).json().data as { drafts: number; storage: { uploads: string | null; usedBytes: number; maxApplicationBytes: number; maxFileBytes: number } };

  it('publishes an uploaded file once the stored bytes match, and serves it from the managed bucket', async () => {
    const w = await workspace('up-publish');
    const body = 'installer bytes for 1.0.0';
    const res = await issue(w, 'App Setup 1.0.0.exe', body);
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().data as Upload;
    expect(upload.method).toBe('PUT');
    expect(Date.parse(upload.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    const target = new URL(upload.url);
    expect(target.pathname).toBe(`/${bucket.storage.bucket}/incoming/${w.applicationId}/${upload.uploadId}/App-Setup-1.0.0.exe`);
    expect(target.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(res.body).not.toContain(bucket.storage.secretAccessKey);

    expect((await put(upload, body)).ok).toBe(true);
    const created = await register(w, release('1.0.0', upload.uploadId));
    expect(created.statusCode, created.body).toBe(201);
    expect(created.body).not.toContain(bucket.storage.secretAccessKey);
    const draft = created.json().data as ReleaseOnTheWire;
    expect(draft).toMatchObject({ status: 'DRAFT', format: 'exe', size: body.length, sha512: hashOf(body) });
    expect(draft.upload).toMatchObject({ storage: 'MANAGED', publishWhenVerified: true });
    expect(draft.artifactUrl).toBe(`${bucket.storage.endpoint}/${bucket.storage.bucket}/${w.applicationId}/files/${upload.uploadId}/App-Setup-1.0.0.exe`);

    const published = await settled(w, draft.id);
    expect(published).toMatchObject({ status: 'PUBLISHED', upload: { status: 'VERIFIED', failure: null } });
    expect(await bucket.read(draft.artifactUrl)).toBe(body);
    // The address that was handed out no longer leads to the file that is served.
    expect(await bucket.read(target.origin + target.pathname)).toBeNull();
    expect((await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml')).json().version).toBe('1.0.0');

    await setDownloadAccess(w, 'PUBLIC');
    const grant = (await requestDownload(w, { platform: 'windows', arch: 'x64' })).json().data as { url: string; expiresAt: string | null };
    expect(grant.expiresAt).not.toBeNull();
    expect(new URL(grant.url).searchParams.has('X-Amz-Signature')).toBe(true);
    expect(await (await fetch(grant.url)).text()).toBe(body);
  });

  it('keeps an upload registered as a draft unpublished after the check passes', async () => {
    const w = await workspace('up-draft');
    const upload = await uploaded(w, 'App-1.0.0.msi', 'draft bytes');
    const created = (await register(w, release('1.0.0', upload.uploadId, { status: 'DRAFT' }))).json().data as ReleaseOnTheWire;
    expect(await settled(w, created.id)).toMatchObject({ status: 'DRAFT', upload: { status: 'VERIFIED', publishWhenVerified: false } });
    expect((await overview(w)).drafts).toBe(1);
    expect((await patchRelease(w, created.id, { status: 'PUBLISHED' })).json().data.status).toBe('PUBLISHED');
  });

  it('never publishes a file whose bytes are not the ones declared', async () => {
    const w = await workspace('up-mismatch');
    // The same length, so only the hash can tell them apart.
    const upload = await uploaded(w, 'App-1.0.0.exe', 'declared bytes!', 'tampered bytes!');
    const created = (await register(w, release('1.0.0', upload.uploadId))).json().data as ReleaseOnTheWire;
    const failed = await settled(w, created.id);
    expect(failed).toMatchObject({ status: 'DRAFT', upload: { status: 'FAILED' } });
    expect(failed.upload!.failure).toContain('SHA-512');

    const publish = await patchRelease(w, created.id, { status: 'PUBLISHED' });
    expect(publish.statusCode, publish.body).toBe(409);
    expect(publish.json().error.code).toBe('RELEASE_UPLOAD_FAILED_CHECK');
    expect((await read(w, created.id)).status).toBe('DRAFT');
    expect((await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml')).statusCode).toBe(404);
  });

  it('refuses to register an upload whose stored size differs, or that was never sent', async () => {
    const w = await workspace('up-size');
    const neverSent = (await issue(w, 'App-1.0.0.exe', 'never sent')).json().data as Upload;
    const missing = await register(w, release('1.0.0', neverSent.uploadId));
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error.code).toBe('RELEASE_UPLOAD_NOT_RECEIVED');

    const short = (await issue(w, 'App-1.1.0.exe', 'the declared length')).json().data as Upload;
    const target = new URL(short.url);
    // Written past the signed address, as a store that did not hold the signed length would allow.
    await bucket.write(target.origin + target.pathname, 'short');
    const wrongSize = await register(w, release('1.1.0', short.uploadId));
    expect(wrongSize.statusCode).toBe(409);
    expect(wrongSize.json().error.code).toBe('RELEASE_UPLOAD_SIZE_MISMATCH');
    expect(await prisma.release.count({ where: { applicationId: w.applicationId } })).toBe(0);
  });

  it('holds a release back while its file is still being checked, and fixes the file of an uploaded release', async () => {
    const w = await workspace('up-pending');
    const upload = await uploaded(w, 'App-1.0.0.exe', 'pending bytes');
    const created = (await register(w, release('1.0.0', upload.uploadId, { status: 'DRAFT' }))).json().data as ReleaseOnTheWire;
    await settled(w, created.id);
    await prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { status: 'PENDING', claimedUntil: new Date(Date.now() + 60_000) } });

    const early = await patchRelease(w, created.id, { status: 'PUBLISHED' });
    expect(early.statusCode, early.body).toBe(409);
    expect(early.json().error.code).toBe('RELEASE_UPLOAD_NOT_VERIFIED');
    expect((await patchRelease(w, created.id, { notes: 'Notes can change.' })).statusCode).toBe(200);

    for (const change of [{ artifactUrl: 'https://dl.example.com/App-1.0.0.exe' }, { sha512: hashOf('other') }, { size: 3 }]) {
      const res = await patchRelease(w, created.id, change);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe('RELEASE_UPLOAD_FILE_FIXED');
    }
  });

  it('gives an upload to one release only, and only inside its own Application', async () => {
    const w = await workspace('up-own');
    const other = await workspace('up-other');
    const upload = await uploaded(w, 'App-1.0.0.exe', 'one release only');

    const stolen = await register(other, release('1.0.0', upload.uploadId));
    expect(stolen.statusCode, stolen.body).toBe(404);
    expect(stolen.json().error.code).toBe('RELEASE_UPLOAD_NOT_FOUND');

    expect((await register(w, release('1.0.0', upload.uploadId))).statusCode).toBe(201);
    const again = await register(w, release('1.0.1', upload.uploadId));
    expect(again.statusCode).toBe(404);
    expect(again.json().error.code).toBe('RELEASE_UPLOAD_NOT_FOUND');

    const both = await register(w, { ...release('1.0.2', upload.uploadId), artifactUrl: 'https://dl.example.com/App.exe', sha512: hashOf('x'), size: 1 });
    expect(both.statusCode).toBe(400);
    expect((await register(w, { platform: 'windows', arch: 'x64', version: '1.0.3' })).statusCode).toBe(400);
  });

  it('refuses an artifactUrl inside the managed bucket, which would skip the check and could name another Application', async () => {
    const w = await workspace('up-address');
    const other = await workspace('up-address-other');
    const upload = await uploaded(other, 'Secret-1.0.0.exe', 'another application file');
    const theirs = (await register(other, release('1.0.0', upload.uploadId))).json().data as ReleaseOnTheWire;
    await settled(other, theirs.id);

    const byHand = { platform: 'windows' as const, arch: 'x64' as const, version: '1.0.0', sha512: hashOf('x'), size: 1 };
    // The route takes https addresses only and the test bucket is plain http, so the rule is asserted on the service.
    const { releasesService } = await import('../src/modules/releases/releases.service.js');
    const direct = releasesService.create(w.applicationId, { ...byHand, channel: 'latest', status: 'PUBLISHED', artifactUrl: theirs.artifactUrl });
    await expect(direct).rejects.toMatchObject({ code: 'RELEASE_ARTIFACT_URL_MANAGED' });

    const mine = (await register(w, { ...byHand, artifactUrl: 'https://dl.example.com/App-1.0.0.exe' })).json().data as ReleaseOnTheWire;
    await expect(releasesService.update(w.applicationId, mine.id, { artifactUrl: theirs.artifactUrl })).rejects.toMatchObject({
      code: 'RELEASE_ARTIFACT_URL_MANAGED',
    });
    // Even a row that somehow pointed there is not presigned with the deployment's key.
    await prisma.release.update({ where: { id: mine.id }, data: { artifactUrl: theirs.artifactUrl } });
    await setDownloadAccess(w, 'PUBLIC');
    const grant = (await requestDownload(w, { platform: 'windows', arch: 'x64' })).json().data as { url: string; expiresAt: string | null };
    expect(grant).toMatchObject({ url: theirs.artifactUrl, expiresAt: null });
  });

  it('keeps the file name inside one key segment', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('..\\..\\App Setup (1).exe')).toBe('App-Setup--1-.exe');
    expect(safeFileName('..')).toBe('file');
    expect(safeFileName('.hidden')).toBe('hidden');
    expect(safeFileName('a/b/../c%2F..%2Fd.exe')).toBe('c-2F..-2Fd.exe');
    expect(safeFileName(`${'x'.repeat(300)}.exe`)).toHaveLength(180);
  });

  it('holds each Application to the largest file and to its share of the managed bucket', async () => {
    const w = await workspace('up-limits');
    const tooLarge = await issue(w, 'Big.exe', 'x', { size: 2001 });
    expect(tooLarge.statusCode, tooLarge.body).toBe(413);
    expect(tooLarge.json().error).toMatchObject({ code: 'RELEASE_UPLOAD_TOO_LARGE', details: { limitBytes: 2000 } });

    const first = await uploaded(w, 'A.exe', 'a'.repeat(2000));
    const second = await uploaded(w, 'B.exe', 'b'.repeat(2000));
    expect(await overview(w)).toMatchObject({ storage: { uploads: 'MANAGED', usedBytes: 4000, maxApplicationBytes: 5000, maxFileBytes: 2000 } });
    const over = await issue(w, 'C.exe', 'c'.repeat(1001));
    expect(over.statusCode, over.body).toBe(409);
    expect(over.json().error).toMatchObject({ code: 'RELEASE_STORAGE_QUOTA_EXCEEDED', details: { usedBytes: 5001, limitBytes: 5000 } });
    expect((await issue(w, 'C.exe', 'c'.repeat(1000))).statusCode).toBe(201);

    // Both limits are checked again when the release is registered: either may have come down since the address was issued.
    __useManagedReleaseStorageForTests({ ...bucket.storage, maxApplicationBytes: 3000 });
    try {
      const late = await register(w, release('1.0.0', first.uploadId));
      expect(late.statusCode, late.body).toBe(409);
      expect(late.json().error.code).toBe('RELEASE_STORAGE_QUOTA_EXCEEDED');
    } finally {
      __useManagedReleaseStorageForTests(bucket.storage);
    }
    __useManagedReleaseStorageForTests({ ...bucket.storage, maxFileBytes: 1999 });
    try {
      const late = await register(w, release('1.0.0', first.uploadId));
      expect(late.statusCode, late.body).toBe(413);
      expect(late.json().error.code).toBe('RELEASE_UPLOAD_TOO_LARGE');
    } finally {
      __useManagedReleaseStorageForTests(bucket.storage);
    }

    const other = await workspace('up-limits-other');
    expect((await overview(other)).storage.usedBytes).toBe(0);
    expect((await issue(other, 'A.exe', 'a'.repeat(2000))).statusCode).toBe(201);
    expect(second.uploadId).not.toBe(first.uploadId);
  });

  it('needs billing-write access, and an Application the operator can see', async () => {
    const w = await workspace('up-access');
    const stranger = await workspace('up-access-stranger');
    const anonymous = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-uploads`,
      payload: { fileName: 'A.exe', size: 1, sha512: hashOf('a'), version: '99.0.0', platform: 'windows', arch: 'x64' },
    });
    expect(anonymous.statusCode).toBe(401);
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/release-uploads`,
      headers: operator(stranger),
      payload: { fileName: 'A.exe', size: 1, sha512: hashOf('a'), version: '99.0.0', platform: 'windows', arch: 'x64' },
    });
    expect(foreign.statusCode).toBe(404);
    expect(await prisma.releaseUpload.count({ where: { applicationId: w.applicationId } })).toBe(0);
  });

  it('lets a personal access token publish from CI, and nothing more than its scopes or those routes allow', async () => {
    const w = await workspace('up-token');
    const token = async (scopes: string[]) =>
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/tenant/auth/api-tokens',
          headers: operator(w),
          payload: { name: `ci ${scopes.join(' ')}`, scopes },
        })
      ).json().data.rawToken as string;
    const ci = { ...w, operator: await token(['read', 'applications:write', 'releases:publish']) };
    const readOnly = { ...w, operator: await token(['read']) };

    const upload = await uploaded(ci, 'App-1.0.0.exe', 'published from ci');
    const created = await register(ci, release('1.0.0', upload.uploadId));
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json().data as ReleaseOnTheWire).id;
    expect(await settled(ci, id)).toMatchObject({ status: 'PUBLISHED' });
    expect((await patchRelease(ci, id, { status: 'WITHDRAWN' })).statusCode).toBe(200);
    expect((await overview(readOnly)).drafts).toBe(0);

    const refused = await issue(readOnly, 'App-1.1.0.exe', 'not allowed');
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.code).toBe('OPERATOR_SCOPE_INSUFFICIENT');
    expect((await patchRelease(readOnly, id, { status: 'PUBLISHED' })).json().error.code).toBe('OPERATOR_SCOPE_INSUFFICIENT');

    for (const [method, path] of [
      ['GET', 'release-storage'],
      ['PUT', 'release-storage'],
      ['PATCH', 'release-settings'],
      ['DELETE', `releases/${id}`],
    ] as const) {
      const res = await app.inject({ method, url: `/api/v1/tenant/applications/${w.applicationId}/${path}`, headers: operator(ci), payload: {} });
      expect(res.statusCode, `${method} ${path}`).toBe(403);
      expect(res.json().error.code).toBe('OPERATOR_TOKEN_NOT_ACCEPTED');
    }
  });

  it('refuses the thirty-first upload in a minute by one operator for one Application', async () => {
    const w = await workspace('up-rate');
    const other = await workspace('up-rate-other');
    process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = '1';
    let enforced: FastifyInstance;
    try {
      enforced = await buildApp({ logger: false });
      await enforced.ready();
    } finally {
      delete process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
    }
    try {
      const ask = (to: Workspace) =>
        enforced.inject({
          method: 'POST',
          url: `/api/v1/tenant/applications/${to.applicationId}/release-uploads`,
          headers: operator(to),
          payload: { fileName: 'A.exe', size: 1, sha512: hashOf('a'), version: '99.0.0', platform: 'windows', arch: 'x64' },
        });
      // An operator with no access to the Application is turned away, and uses up none of its operators' allowance.
      const stranger = (await enforced.inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-in',
        payload: { email: 'op-up-rate-other@example.com', password: 'pw-one-two-three' },
      })).json().data as { accessToken: string };
      for (let i = 0; i < 31; i++) {
        const turnedAway = await ask({ ...w, operator: stranger.accessToken });
        expect([404, 429]).toContain(turnedAway.statusCode);
      }
      const codes: number[] = [];
      for (let i = 0; i < 31; i++) codes.push((await ask(w)).statusCode);
      expect(codes.slice(0, 30).every((code) => code === 201)).toBe(true);
      expect(codes[30]).toBe(429);
      expect((await ask(other)).statusCode).toBe(201);
    } finally {
      await enforced.close();
    }
  });

  it('deletes the uploaded file with its release, and an upload nobody registered after a day', async () => {
    const w = await workspace('up-delete');
    const upload = await uploaded(w, 'App-1.0.0.exe', 'to be deleted');
    const created = (await register(w, release('1.0.0', upload.uploadId))).json().data as ReleaseOnTheWire;
    await settled(w, created.id);
    expect(await bucket.read(created.artifactUrl)).toBe('to be deleted');

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases/${created.id}`,
      headers: operator(w),
    });
    expect(removed.statusCode).toBe(200);
    expect(await bucket.read(created.artifactUrl)).toBeNull();
    expect((await overview(w)).storage.usedBytes).toBe(0);

    const abandoned = await uploaded(w, 'Abandoned.exe', 'never registered');
    const address = new URL(abandoned.url);
    const stored = address.origin + address.pathname;
    expect((await sweepReleaseUploads(releasesChanged)).discarded).toBe(0);
    expect(await bucket.read(stored)).toBe('never registered');
    const tomorrow = new Date(Date.now() + 25 * 60 * 60 * 1000);
    expect((await sweepReleaseUploads(releasesChanged, tomorrow)).discarded).toBe(1);
    expect(await bucket.read(stored)).toBeNull();
    expect(await prisma.releaseUpload.count({ where: { applicationId: w.applicationId } })).toBe(0);
  });

  it('checks a waiting upload on the sweep, and deletes the file of a release that is gone', async () => {
    const w = await workspace('up-sweep');
    const upload = await uploaded(w, 'App-1.0.0.exe', 'checked by the sweep');
    const created = (await register(w, release('1.0.0', upload.uploadId))).json().data as ReleaseOnTheWire;
    await settled(w, created.id);
    // As a replica that died mid-check leaves it: waiting, with a claim that has run out.
    await prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { status: 'PENDING', claimedUntil: new Date(Date.now() - 1000) } });
    await prisma.release.update({ where: { id: created.id }, data: { status: 'DRAFT' } });
    expect((await sweepReleaseUploads(releasesChanged)).checked).toBe(1);
    expect(await read(w, created.id)).toMatchObject({ status: 'PUBLISHED', upload: { status: 'VERIFIED' } });

    await prisma.release.delete({ where: { id: created.id } });
    expect((await sweepReleaseUploads(releasesChanged)).discarded).toBe(1);
    expect(await bucket.read(created.artifactUrl)).toBeNull();
  });

  it('says so when the bucket refuses, without the credentials, and tries the check again', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('up-refused');
    const upload = await uploaded(w, 'App-1.0.0.exe', 'refused then checked');
    bucket.refuse(upload.uploadId);
    try {
      const refused = await register(w, release('1.0.0', upload.uploadId));
      expect(refused.statusCode, refused.body).toBe(502);
      expect(refused.json().error).toMatchObject({ code: 'RELEASE_STORAGE_REFUSED', details: { status: 403 } });
      expect(refused.body).not.toContain(bucket.storage.secretAccessKey);
      expect(refused.body).not.toContain(bucket.storage.accessKeyId);
    } finally {
      bucket.refuse(null);
    }
    const created = (await register(w, release('1.0.0', upload.uploadId))).json().data as ReleaseOnTheWire;
    await settled(w, created.id);

    await prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { status: 'PENDING', claimedUntil: null } });
    bucket.refuse(upload.uploadId);
    try {
      expect((await sweepReleaseUploads(releasesChanged)).checked).toBe(1);
      const waiting = await read(w, created.id);
      expect(waiting.upload).toMatchObject({ status: 'PENDING' });
      expect(waiting.upload!.failure).toContain('will be tried again');
      expect(waiting.upload!.failure).not.toContain(bucket.storage.secretAccessKey);
    } finally {
      bucket.refuse(null);
    }
    await sweepReleaseUploads(releasesChanged);
    expect((await read(w, created.id)).upload).toMatchObject({ status: 'VERIFIED', failure: null });
  });
});
