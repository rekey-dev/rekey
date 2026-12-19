/**
 * What happens to an uploaded file that is not, or is no longer, behind a
 * release: abandoned uploads are deleted without one dead bucket holding the
 * rest back, every byte counts until it is really gone, and a file that can
 * never be checked fails instead of waiting for ever.
 */

import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { releasesChanged } from '../src/modules/releases/release-manifest-mirror.js';
import { __setStoreRequestTimeoutForTests } from '../src/modules/releases/release-object-store.js';
import {
  checkReleaseUpload,
  discardReleaseUpload,
  MAX_CHECK_ATTEMPTS,
  QUICK_DISCARD_ATTEMPTS,
  sweepReleaseUploads,
} from '../src/modules/releases/release-uploads.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const hashOf = (body: string) => createHash('sha512').update(body).digest('base64');
const DAY = 24 * 60 * 60 * 1000;

interface Upload {
  uploadId: string;
  url: string;
  headers: Record<string, string>;
}

interface ReleaseOnTheWire {
  id: string;
  status: string;
  artifactUrl: string;
  upload: { status: string; failure: string | null } | null;
}

describe('release upload cleanup', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register } = releaseFixtures(() => app);

  beforeAll(async () => {
    bucket = await startTestBucket('cleanup', { maxFileBytes: 2000, maxApplicationBytes: 5000 });
    __useManagedReleaseStorageForTests(bucket.storage);
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterEach(() => {
    bucket.refuse(null);
    __setStoreRequestTimeoutForTests(undefined);
  });

  afterAll(async () => {
    __useManagedReleaseStorageForTests(undefined);
    await app.close();
    await bucket.close();
  });

  const operator = (w: Workspace) => ({ authorization: `Bearer ${w.operator}` });
  const at = (w: Workspace, path: string) => `/api/v1/tenant/applications/${w.applicationId}/${path}`;
  const addressOf = (upload: Upload) => upload.url.slice(0, upload.url.indexOf('?'));

  async function uploaded(w: Workspace, body: string, headers: Record<string, string> = {}): Promise<Upload> {
    const res = await app.inject({
      method: 'POST',
      url: at(w, 'release-uploads'),
      headers: operator(w),
      payload: { fileName: 'App.exe', size: Buffer.byteLength(body), sha512: hashOf(body), version: '99.0.0', platform: 'windows', arch: 'x64' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().data as Upload;
    expect((await fetch(upload.url, { method: 'PUT', headers: { ...upload.headers, ...headers }, body })).ok).toBe(true);
    return upload;
  }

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

  /** Registered as a draft, so nothing but the test decides when it is checked again. */
  async function draft(w: Workspace, upload: Upload, version = '1.0.0'): Promise<ReleaseOnTheWire> {
    const res = await register(w, { platform: 'windows', arch: 'x64', version, uploadId: upload.uploadId, status: 'DRAFT' });
    expect(res.statusCode, res.body).toBe(201);
    return settled(w, (res.json().data as ReleaseOnTheWire).id);
  }

  const waitingAgain = (upload: Upload) =>
    prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { status: 'PENDING', claimedUntil: null, checkAttempts: 0 } });

  const usedBytes = async (w: Workspace) =>
    ((await app.inject({ method: 'GET', url: at(w, 'release-overview'), headers: operator(w) })).json().data as { storage: { usedBytes: number } }).storage
      .usedBytes;

  it('reaches every abandoned upload although a hundred others cannot be deleted, and stops trying those each minute', async ({ skip }) => {
    if (bucket.real) skip();
    const dead = await workspace('clean-dead');
    const healthy = await workspace('clean-healthy');
    const base = `${bucket.storage.endpoint}/${bucket.storage.bucket}/${dead.applicationId}`;
    const yesterday = new Date(Date.now() - DAY);
    await prisma.releaseUpload.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        id: `dead-${String(i).padStart(3, '0')}`,
        applicationId: dead.applicationId,
        storage: 'MANAGED' as const,
        uploadUrl: `${base}/incoming/dead-${i}/App.exe`,
        objectUrl: `${base}/files/dead-${i}/App.exe`,
        fileName: 'App.exe',
        size: 10,
        sha512: hashOf('dead'),
        expiresAt: yesterday,
        createdAt: new Date(yesterday.getTime() - DAY),
      })),
    });
    const mine = await uploaded(healthy, 'abandoned by a healthy application');
    await prisma.releaseUpload.update({ where: { id: mine.uploadId }, data: { expiresAt: yesterday } });
    bucket.refuse(dead.applicationId);

    // The batch is a hundred, and the hundred that fail were issued first.
    expect((await sweepReleaseUploads(releasesChanged)).discarded).toBe(0);
    expect((await sweepReleaseUploads(releasesChanged)).discarded).toBe(1);
    expect(await bucket.read(addressOf(mine))).toBeNull();
    // Still counted: the files may well be in the bucket.
    expect(await usedBytes(dead)).toBe(1000);

    // One pass more than the attempts: the pass that took the healthy upload left one of the hundred for the next.
    for (let pass = 2; pass <= QUICK_DISCARD_ATTEMPTS; pass++) await sweepReleaseUploads(releasesChanged);
    const before = bucket.requests.length;
    expect(await sweepReleaseUploads(releasesChanged)).toEqual({ checked: 0, discarded: 0 });
    expect(bucket.requests.length).toBe(before);
    const row = await prisma.releaseUpload.findUniqueOrThrow({ where: { id: 'dead-000' } });
    expect(row).toMatchObject({ status: 'DISCARDING', discardAttempts: QUICK_DISCARD_ATTEMPTS });
    expect(row.failure).toContain('could not be deleted');
    expect(row.failure).not.toContain('internal-detail-of-the-store');

    // A day later they are tried again, and go once the bucket lets them.
    bucket.refuse(null);
    expect((await sweepReleaseUploads(releasesChanged, new Date(Date.now() + DAY + 60_000))).discarded).toBe(100);
    expect(await usedBytes(dead)).toBe(0);
  });

  it('counts an upload nobody registered until its file is deleted', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('clean-counted');
    const upload = await uploaded(w, 'x'.repeat(2000));
    await prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // Past its day, and still in the bucket.
    expect(await usedBytes(w)).toBe(2000);
    const tomorrow = new Date();

    bucket.refuse(upload.uploadId);
    expect((await sweepReleaseUploads(releasesChanged, tomorrow)).discarded).toBe(0);
    expect(await usedBytes(w)).toBe(2000);

    bucket.refuse(null);
    expect((await sweepReleaseUploads(releasesChanged, tomorrow)).discarded).toBe(1);
    expect(await usedBytes(w)).toBe(0);
  });

  it('refuses to register an upload that is more than a day old', async () => {
    const w = await workspace('clean-expired');
    const upload = await uploaded(w, 'a day too late');
    await prisma.releaseUpload.update({ where: { id: upload.uploadId }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const late = await register(w, { platform: 'windows', arch: 'x64', version: '1.0.0', uploadId: upload.uploadId });
    expect(late.statusCode, late.body).toBe(404);
    expect(late.json().error).toMatchObject({ code: 'RELEASE_UPLOAD_NOT_FOUND' });
    expect(late.json().error.fix).toContain('within a day');
    expect(await prisma.release.count({ where: { applicationId: w.applicationId } })).toBe(0);
  });

  it('leaves alone an upload a release was registered with after the cleanup had picked it', async () => {
    const w = await workspace('clean-bound');
    const upload = await uploaded(w, 'registered just in time');
    const picked = await prisma.releaseUpload.findUniqueOrThrow({ where: { id: upload.uploadId } });
    const release = await draft(w, upload);

    expect(await discardReleaseUpload(picked)).toBe(false);
    expect(await bucket.read(release.artifactUrl)).toBe('registered just in time');
    expect((await read(w, release.id)).upload).toMatchObject({ status: 'VERIFIED' });
  });

  it('fails an upload whose file has gone from the bucket', async () => {
    const w = await workspace('clean-gone');
    const upload = await uploaded(w, 'here and then not');
    const release = await draft(w, upload);
    await bucket.remove(release.artifactUrl);
    await bucket.remove(addressOf(upload));
    await waitingAgain(upload);

    expect((await sweepReleaseUploads(releasesChanged)).checked).toBe(1);
    const failed = await read(w, release.id);
    expect(failed.upload).toMatchObject({ status: 'FAILED' });
    expect(failed.upload!.failure).toContain('no longer in the bucket');
  });

  it('fails an upload whose check cannot finish in five attempts, and not before', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('clean-attempts');
    const upload = await uploaded(w, 'never readable');
    const release = await draft(w, upload);
    await waitingAgain(upload);
    bucket.refuse(upload.uploadId, 500);

    for (let attempt = 1; attempt < MAX_CHECK_ATTEMPTS; attempt++) await sweepReleaseUploads(releasesChanged);
    expect((await read(w, release.id)).upload).toMatchObject({ status: 'PENDING' });
    await sweepReleaseUploads(releasesChanged);
    const failed = await read(w, release.id);
    expect(failed.upload).toMatchObject({ status: 'FAILED' });
    expect(failed.upload!.failure).toContain(`${MAX_CHECK_ATTEMPTS} attempts`);
    expect(failed.upload!.failure).toContain('HTTP 500');
    expect((await sweepReleaseUploads(releasesChanged)).checked).toBe(0);
  });

  it('gives up a store request that never answers, and a read that stops arriving', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('clean-stalled');
    const upload = await uploaded(w, 'the store hangs');
    const release = await draft(w, upload);
    __setStoreRequestTimeoutForTests(200);

    for (const method of ['HEAD', 'GET']) {
      await waitingAgain(upload);
      const letGo = bucket.hold(upload.uploadId, method);
      try {
        const started = Date.now();
        expect(await checkReleaseUpload(upload.uploadId, releasesChanged)).toBe('retry');
        expect(Date.now() - started).toBeLessThan(5000);
      } finally {
        letGo();
      }
      expect((await read(w, release.id)).upload!.failure).toContain('gave no answer');
    }
  });

  it('survives its upload being deleted in the middle of a check', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('clean-mid-check');
    const upload = await uploaded(w, 'deleted while read');
    await draft(w, upload);
    await waitingAgain(upload);

    for (const outcome of ['passes', 'cannot finish']) {
      const letGo = bucket.hold(upload.uploadId);
      const check = checkReleaseUpload(upload.uploadId, releasesChanged);
      await new Promise((r) => setTimeout(r, 100));
      const row = await prisma.releaseUpload.delete({ where: { id: upload.uploadId } });
      if (outcome === 'cannot finish') bucket.refuse(upload.uploadId, 500);
      letGo();
      await expect(check).resolves.toMatch(/skipped|retry/);
      bucket.refuse(null);
      await prisma.releaseUpload.create({ data: { ...row, status: 'PENDING', claimedUntil: null } });
    }
  });

  it('stops starting work when the time for one pass is up', async () => {
    const w = await workspace('clean-budget');
    const upload = await uploaded(w, 'waiting for a pass');
    await draft(w, upload);
    await waitingAgain(upload);
    const abandoned = await uploaded(w, 'abandoned');
    await prisma.releaseUpload.update({ where: { id: abandoned.uploadId }, data: { expiresAt: new Date(Date.now() - 1000) } });

    expect(await sweepReleaseUploads(releasesChanged, new Date(), Date.now() - 1)).toEqual({ checked: 0, discarded: 0 });
    expect(await sweepReleaseUploads(releasesChanged)).toEqual({ checked: 1, discarded: 1 });
  });

  it('keeps serving the checked file when the upload address is used again, and deletes the stray with the release', async () => {
    const w = await workspace('clean-reuse');
    const body = 'the checked bytes';
    const upload = await uploaded(w, body);
    const release = await draft(w, upload);
    expect(release.upload).toMatchObject({ status: 'VERIFIED' });
    expect(await bucket.read(addressOf(upload))).toBeNull();

    // The address is good for fifteen minutes, whatever has happened since.
    const again = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: 'other bytes here!' });
    expect(again.ok).toBe(true);
    expect(await bucket.read(release.artifactUrl)).toBe(body);

    expect((await app.inject({ method: 'DELETE', url: at(w, `releases/${release.id}`), headers: operator(w) })).statusCode).toBe(200);
    expect(await bucket.read(addressOf(upload))).toBeNull();
    expect(await bucket.read(release.artifactUrl)).toBeNull();
  });

  it('serves a managed file with none of the headers its uploader sent', async () => {
    const w = await workspace('clean-headers');
    const upload = await uploaded(w, 'plain installer bytes', { 'cache-control': 'max-age=31536000', 'content-disposition': 'inline', 'content-encoding': 'gzip' });
    const release = await draft(w, upload);
    expect(release.upload).toMatchObject({ status: 'VERIFIED', failure: null });

    const served = await bucket.head(release.artifactUrl);
    for (const name of ['cache-control', 'content-disposition', 'content-encoding']) expect(served.get(name), name).toBeNull();
  });
});
