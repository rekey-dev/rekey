/**
 * Uploads under requests that overlap: one upload makes one release, the
 * storage limit holds against parallel requests, a release moved back to a
 * draft while its file is read stays a draft, and a burst of registrations
 * does not start a burst of file reads.
 */

import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { releasesChanged } from '../src/modules/releases/release-manifest-mirror.js';
import { MAX_REQUEST_CHECKS, sweepReleaseUploads } from '../src/modules/releases/release-uploads.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const hashOf = (body: string) => createHash('sha512').update(body).digest('base64');
const RACERS = 8;

interface Upload {
  uploadId: string;
  url: string;
  headers: Record<string, string>;
}

interface ReleaseOnTheWire {
  id: string;
  status: string;
  upload: { status: string; publishWhenVerified: boolean } | null;
}

describe('release uploads under overlapping requests', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register, patchRelease, publicDocument } = releaseFixtures(() => app);

  beforeAll(async () => {
    bucket = await startTestBucket('concurrency', { maxFileBytes: 2000, maxApplicationBytes: 5000 });
    __useManagedReleaseStorageForTests(bucket.storage);
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterEach(() => {
    __useManagedReleaseStorageForTests(bucket.storage);
  });

  afterAll(async () => {
    __useManagedReleaseStorageForTests(undefined);
    await app.close();
    await bucket.close();
  });

  const operator = (w: Workspace) => ({ authorization: `Bearer ${w.operator}` });
  const at = (w: Workspace, path: string) => `/api/v1/tenant/applications/${w.applicationId}/${path}`;

  const issue = (w: Workspace, body: string, version = '99.0.0') =>
    app.inject({
      method: 'POST',
      url: at(w, 'release-uploads'),
      headers: operator(w),
      payload: { fileName: 'App.exe', size: Buffer.byteLength(body), sha512: hashOf(body), version, platform: 'windows', arch: 'x64' },
    });

  async function uploaded(w: Workspace, body: string): Promise<Upload> {
    const res = await issue(w, body);
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().data as Upload;
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body })).ok).toBe(true);
    return upload;
  }

  const release = (version: string, uploadId: string) => ({ platform: 'windows', arch: 'x64', version, uploadId });

  async function read(w: Workspace, releaseId: string): Promise<ReleaseOnTheWire> {
    return (await app.inject({ method: 'GET', url: at(w, `releases/${releaseId}`), headers: operator(w) })).json().data as ReleaseOnTheWire;
  }

  async function until(what: string, holds: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (await holds()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`never happened: ${what}`);
  }

  it('makes one release from one upload, however many requests name it at once', async () => {
    const w = await workspace('race-bind');
    const upload = await uploaded(w, 'named by eight requests');
    // Different versions, so only the upload itself can tell the requests apart.
    const answers = await Promise.all(Array.from({ length: RACERS }, (_, i) => register(w, release(`1.0.${i}`, upload.uploadId))));

    expect(answers.filter((res) => res.statusCode === 201)).toHaveLength(1);
    const lost = answers.filter((res) => res.statusCode !== 201);
    expect(lost.map((res) => res.json().error.code)).toEqual(Array(RACERS - 1).fill('RELEASE_UPLOAD_NOT_FOUND'));
    expect(await prisma.release.count({ where: { applicationId: w.applicationId } })).toBe(1);
  });

  it('holds the storage limit against requests that ask at the same moment', async () => {
    const w = await workspace('race-quota');
    const answers = await Promise.all(Array.from({ length: RACERS }, () => issue(w, 'q'.repeat(2000))));

    // 5000 bytes hold two files of 2000.
    expect(answers.filter((res) => res.statusCode === 201)).toHaveLength(2);
    const refused = answers.filter((res) => res.statusCode !== 201);
    expect(refused.map((res) => res.json().error.code)).toEqual(Array(RACERS - 2).fill('RELEASE_STORAGE_QUOTA_EXCEEDED'));
    expect(refused[0]!.json().error.fix).toContain('frees itself a day after');
    expect(await prisma.releaseUpload.count({ where: { applicationId: w.applicationId } })).toBe(2);
  });

  it('refuses an upload for a release that already exists, before any bytes move', async () => {
    const w = await workspace('race-duplicate');
    const first = await uploaded(w, 'the first build');
    expect((await register(w, release('99.0.0', first.uploadId))).statusCode).toBe(201);

    const again = await issue(w, 'the same release again');
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.code).toBe('RELEASE_EXISTS');
    expect(await prisma.releaseUpload.count({ where: { applicationId: w.applicationId } })).toBe(1);
    // Another format of the same version is another release.
    const msi = await app.inject({
      method: 'POST',
      url: at(w, 'release-uploads'),
      headers: operator(w),
      payload: { fileName: 'App.msi', size: 3, sha512: hashOf('msi'), version: '99.0.0', platform: 'windows', arch: 'x64' },
    });
    expect(msi.statusCode, msi.body).toBe(201);
  });

  it('leaves a release a draft when it was moved back to one while its file was being read', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('race-draft');
    const upload = await uploaded(w, 'withdrawn mid-check');
    const letGo = bucket.hold(upload.uploadId);
    let id: string;
    try {
      const created = await register(w, release('1.0.0', upload.uploadId));
      expect(created.statusCode, created.body).toBe(201);
      id = (created.json().data as ReleaseOnTheWire).id;
      // The check has started and read the upload row: it is now waiting on the file.
      await until('the file is being read', async () => bucket.requests.some((line) => line.startsWith('GET ') && line.includes(upload.uploadId)));
      expect((await read(w, id)).upload).toMatchObject({ status: 'PENDING', publishWhenVerified: true });

      const back = await patchRelease(w, id, { status: 'DRAFT' });
      expect(back.statusCode, back.body).toBe(200);
    } finally {
      letGo();
    }
    await until('the check finished', async () => (await read(w, id)).upload?.status === 'VERIFIED');
    expect(await read(w, id)).toMatchObject({ status: 'DRAFT', upload: { publishWhenVerified: false } });
    expect((await publicDocument(w.applicationId, 'latest', 'windows', 'latest.yml')).statusCode).toBe(404);
  });

  it('reads no more than two files at once for requests, and leaves the rest to the sweep', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('race-checks');
    __useManagedReleaseStorageForTests({ ...bucket.storage, maxApplicationBytes: 50_000 });
    const uploads: Upload[] = [];
    for (let i = 0; i < MAX_REQUEST_CHECKS + 2; i++) uploads.push(await uploaded(w, `build number ${i}`));

    const letGo = bucket.hold(`/${w.applicationId}/files/`);
    const reads = () => bucket.requests.filter((line) => line.startsWith(`GET /${bucket.storage.bucket}/${w.applicationId}/files/`)).length;
    try {
      for (const [i, upload] of uploads.entries()) expect((await register(w, release(`1.0.${i}`, upload.uploadId))).statusCode).toBe(201);
      await until('two files are being read', async () => reads() === MAX_REQUEST_CHECKS);
      await new Promise((r) => setTimeout(r, 300));
      expect(reads()).toBe(MAX_REQUEST_CHECKS);
      expect(await prisma.releaseUpload.count({ where: { applicationId: w.applicationId, status: 'PENDING', claimedUntil: null } })).toBe(2);
    } finally {
      letGo();
    }
    await until('the two finished', async () => (await prisma.releaseUpload.count({ where: { applicationId: w.applicationId, status: 'VERIFIED' } })) === 2);
    expect((await sweepReleaseUploads(releasesChanged)).checked).toBe(2);
    expect(await prisma.release.count({ where: { applicationId: w.applicationId, status: 'PUBLISHED' } })).toBe(uploads.length);
  });
});
