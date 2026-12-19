/**
 * The public copies of the signed manifest and changelog: written to the
 * manifest bucket on every change, removed when there is nothing public left,
 * and signed again on a schedule.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { load } from 'js-yaml';
import { buildApp } from '../src/app.js';
import { applicationsService } from '../src/modules/applications/applications.service.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import {
  MANIFEST_MIRROR_REFRESH_MINUTES,
  manifestMirrorIdle,
  mirrorReleaseManifests,
  refreshReleaseManifestMirrors,
} from '../src/modules/releases/release-manifest-mirror.js';
import { runReleaseStorageSweep } from '../src/modules/releases/release-storage-sweep.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

interface Signed {
  version: string;
  issuedAt: string;
  sig: unknown;
  versions?: Array<{ version: string; notes: string | null }>;
}

interface Overview {
  manifestMirror: null | {
    refreshMinutes: number;
    targets: Array<{
      channel: string;
      platform: string;
      manifestUrl: string;
      changelogUrl: string;
      writtenAt: string | null;
      outOfDate: boolean;
      error: string | null;
    }>;
  };
}

describe('release manifest mirror', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register, patchRelease, publicDocument } = releaseFixtures(() => app);

  beforeAll(async () => {
    bucket = await startTestBucket('mirror');
    app = await buildApp({ logger: false });
    await app.ready();
  });

  beforeEach(() => {
    __useManagedReleaseStorageForTests(bucket.storage);
    bucket.refuse(null);
  });

  afterAll(async () => {
    __useManagedReleaseStorageForTests(undefined);
    await app.close();
    await bucket.close();
  });

  const build = (version: string, over: Record<string, unknown> = {}) => ({
    platform: 'mac',
    arch: 'arm64',
    version,
    artifactUrl: `https://dl.example.com/App-${version}.zip`,
    sha512: sha512(version),
    size: 1000,
    ...over,
  });

  const stored = (w: Workspace, file: string, channel = 'latest', platform = 'mac') =>
    bucket.read(`${bucket.storage.endpoint}/${bucket.storage.manifests!.bucket}/${w.applicationId}/${channel}/${platform}/${file}`);

  /** The mirror is written behind the operator's request; this waits for what is queued and starts nothing. */
  const written = (w: Workspace) => manifestMirrorIdle(w.applicationId);

  async function mirrored(w: Workspace, file = 'latest.yml'): Promise<Signed | null> {
    await written(w);
    const body = await stored(w, file);
    return body === null ? null : (load(body) as Signed);
  }

  const overview = async (w: Workspace) =>
    (
      await app.inject({
        method: 'GET',
        url: `/api/v1/tenant/applications/${w.applicationId}/release-overview`,
        headers: { authorization: `Bearer ${w.operator}` },
      })
    ).json().data as Overview;

  const idOf = async (res: ReturnType<typeof register>) => ((await res).json().data as { id: string }).id;

  it('writes the documents the manifest route serves, and reports their public address', async () => {
    const w = await workspace('mir-write');
    await register(w, build('1.0.0', { notes: 'First.' }));
    const copy = await mirrored(w);
    expect(copy).toMatchObject({ version: '1.0.0' });

    const { issuedAt: _a, sig: _b, ...mine } = copy as Signed & Record<string, unknown>;
    const served = load((await publicDocument(w.applicationId, 'latest', 'mac', 'latest.yml')).body) as Signed & Record<string, unknown>;
    const { issuedAt: _c, sig: _d, ...theirs } = served;
    expect(mine).toEqual(theirs);
    expect((await mirrored(w, 'changelog.yml'))!.versions).toMatchObject([{ version: '1.0.0', notes: 'First.' }]);

    const { manifestMirror } = await overview(w);
    expect(manifestMirror).toMatchObject({
      refreshMinutes: MANIFEST_MIRROR_REFRESH_MINUTES,
      targets: [
        {
          channel: 'latest',
          platform: 'mac',
          manifestUrl: `https://updates.example.com/${w.applicationId}/latest/mac/latest.yml`,
          changelogUrl: `https://updates.example.com/${w.applicationId}/latest/mac/changelog.yml`,
          outOfDate: false,
          error: null,
        },
      ],
    });
    expect(manifestMirror!.targets[0]!.writtenAt).not.toBeNull();
  });

  it('follows an edit, a newer release, a withdrawal and a deletion', async () => {
    const w = await workspace('mir-follow');
    const first = await idOf(register(w, build('1.0.0', { notes: 'First.' })));
    await patchRelease(w, first, { notes: 'Edited.' });
    expect((await mirrored(w, 'changelog.yml'))!.versions).toMatchObject([{ notes: 'Edited.' }]);

    const second = await idOf(register(w, build('1.1.0')));
    expect((await mirrored(w))!.version).toBe('1.1.0');

    await patchRelease(w, second, { status: 'WITHDRAWN' });
    expect((await mirrored(w))!.version).toBe('1.0.0');

    await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/releases/${first}`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    expect(await mirrored(w)).toBeNull();
    expect(await stored(w, 'changelog.yml')).toBeNull();
    expect((await overview(w)).manifestMirror!.targets).toEqual([]);
  });

  it('never holds a draft, a withdrawn build or one that needs an entitlement', async () => {
    const w = await workspace('mir-private');
    await register(w, build('1.0.0', { status: 'DRAFT' }));
    await register(w, build('2.0.0', { entitlementKey: 'pro', notes: 'Pro only.' }));
    const withdrawn = await idOf(register(w, build('3.0.0', { channel: 'beta' })));
    await patchRelease(w, withdrawn, { status: 'WITHDRAWN' });
    expect(await mirrored(w)).toBeNull();
    expect(await stored(w, 'latest.yml', 'beta')).toBeNull();

    await register(w, build('0.9.0', { notes: 'Public.' }));
    expect((await mirrored(w))!.version).toBe('0.9.0');
    const changelog = await stored(w, 'changelog.yml');
    expect(changelog).not.toContain('Pro only.');
    expect(changelog).not.toContain('2.0.0');
    expect(changelog).not.toContain('1.0.0');
  });

  it('removes the copies when the Application is disabled or its billing is turned off, and writes them back', async () => {
    const w = await workspace('mir-off');
    await register(w, build('1.0.0'));
    expect(await mirrored(w)).not.toBeNull();

    await applicationsService.disable(w.applicationId);
    expect(await mirrored(w)).toBeNull();
    expect(await stored(w, 'changelog.yml')).toBeNull();

    await applicationsService.enable(w.applicationId);
    expect((await mirrored(w))!.version).toBe('1.0.0');

    await applicationsService.updateBillingConfig({ applicationId: w.applicationId, patch: { enabled: false } });
    expect(await mirrored(w)).toBeNull();

    await applicationsService.updateBillingConfig({ applicationId: w.applicationId, patch: { enabled: true } });
    expect((await mirrored(w))!.version).toBe('1.0.0');
  });

  it('lets the operator carry on when the bucket refuses, says the copy is out of date, and catches up later', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('mir-refused');
    await register(w, build('1.0.0'));
    await written(w);

    bucket.refuse(bucket.storage.manifests!.bucket);
    const created = await register(w, build('1.1.0'));
    expect(created.statusCode, created.body).toBe(201);
    await written(w);
    expect(load((await stored(w, 'latest.yml')) ?? '')).toBeUndefined();
    bucket.refuse(null);
    expect((load((await stored(w, 'latest.yml'))!) as Signed).version).toBe('1.0.0');

    const [target] = (await overview(w)).manifestMirror!.targets;
    expect(target).toMatchObject({ outOfDate: true });
    expect(target!.error).toContain('HTTP 403');
    expect(target!.error).not.toContain(bucket.storage.secretAccessKey);

    expect(await refreshReleaseManifestMirrors()).toBe(1);
    expect((load((await stored(w, 'latest.yml'))!) as Signed).version).toBe('1.1.0');
    expect((await overview(w)).manifestMirror!.targets[0]).toMatchObject({ outOfDate: false, error: null });
  });

  it('signs a copy again once it is older than the refresh interval, and not before', async () => {
    const w = await workspace('mir-refresh');
    await register(w, build('1.0.0'));
    const first = (await mirrored(w))!.issuedAt;

    await new Promise((r) => setTimeout(r, 5));
    const early = new Date(Date.now() + (MANIFEST_MIRROR_REFRESH_MINUTES - 1) * 60_000);
    expect(await refreshReleaseManifestMirrors(early)).toBe(0);
    expect((load((await stored(w, 'latest.yml'))!) as Signed).issuedAt).toBe(first);

    const due = new Date(Date.now() + (MANIFEST_MIRROR_REFRESH_MINUTES + 1) * 60_000);
    expect(await refreshReleaseManifestMirrors(due)).toBe(1);
    const again = load((await stored(w, 'latest.yml'))!) as Signed;
    expect(Date.parse(again.issuedAt)).toBeGreaterThan(Date.parse(first));
    expect(again.version).toBe('1.0.0');
  });

  it('writes a copy that is missing for a published release', async () => {
    const w = await workspace('mir-missing');
    __useManagedReleaseStorageForTests({ ...bucket.storage, manifests: null });
    await register(w, build('1.0.0'));
    await written(w);
    expect((await overview(w)).manifestMirror).toBeNull();
    expect(await stored(w, 'latest.yml')).toBeNull();

    // The manifest bucket is configured after the release was published.
    __useManagedReleaseStorageForTests(bucket.storage);
    expect(await refreshReleaseManifestMirrors()).toBe(1);
    expect((load((await stored(w, 'latest.yml'))!) as Signed).version).toBe('1.0.0');
  });

  it('does no work for an Application that is disabled or has billing off, pass after pass', async ({ skip }) => {
    if (bucket.real) skip();
    const disabled = await workspace('mir-idle-disabled');
    const unbilled = await workspace('mir-idle-unbilled');
    for (const w of [disabled, unbilled]) {
      await register(w, build('1.0.0'));
      await written(w);
    }
    await applicationsService.disable(disabled.applicationId);
    await applicationsService.updateBillingConfig({ applicationId: unbilled.applicationId, patch: { enabled: false } });
    for (const w of [disabled, unbilled]) expect(await mirrored(w)).toBeNull();

    const before = bucket.requests.length;
    for (let pass = 0; pass < 3; pass++) expect(await refreshReleaseManifestMirrors()).toBe(0);
    // Nor when something else asks for it: there is no copy, so there is nothing to remove.
    await mirrorReleaseManifests(disabled.applicationId);
    expect(bucket.requests.length).toBe(before);
  });

  it('removes on the next pass a copy that was written for an Application that no longer serves releases', async () => {
    const w = await workspace('mir-late-write');
    await register(w, build('1.0.0'));
    await written(w);
    const document = (await stored(w, 'latest.yml'))!;
    await applicationsService.disable(w.applicationId);
    expect(await mirrored(w)).toBeNull();

    // As another replica leaves it when its write lands after the removal: the file, and a row that says it is fresh.
    const address = `${bucket.storage.endpoint}/${bucket.storage.manifests!.bucket}/${w.applicationId}/latest/mac/latest.yml`;
    await bucket.write(address, document);
    await prisma.releaseManifestMirror.create({ data: { applicationId: w.applicationId, channel: 'latest', platform: 'mac', writtenAt: new Date() } });

    expect(await refreshReleaseManifestMirrors()).toBe(1);
    expect(await stored(w, 'latest.yml')).toBeNull();
    expect(await prisma.releaseManifestMirror.count({ where: { applicationId: w.applicationId } })).toBe(0);
  });

  it('writes nothing that outlasts an Application disabled while its copy was being written', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('mir-mid-write');
    await register(w, build('1.0.0'));
    await written(w);

    const letGo = bucket.hold(`${w.applicationId}/latest/mac/latest.yml`, 'PUT');
    const writing = mirrorReleaseManifests(w.applicationId);
    try {
      for (let i = 0; i < 100 && !bucket.requests.slice(-1)[0]?.startsWith('PUT '); i++) await new Promise((r) => setTimeout(r, 20));
      // Straight to the row, as a replica that knows nothing of this one's write would leave it.
      await prisma.application.update({ where: { id: w.applicationId }, data: { disabledAt: new Date() } });
    } finally {
      letGo();
    }
    await writing;
    expect(await stored(w, 'latest.yml')).toBeNull();
    expect(await stored(w, 'changelog.yml')).toBeNull();
    expect(await prisma.releaseManifestMirror.count({ where: { applicationId: w.applicationId } })).toBe(0);
  });

  it('stops starting work when the time for one pass is up', async () => {
    const w = await workspace('mir-budget');
    await register(w, build('1.0.0'));
    await written(w);
    const due = new Date(Date.now() + (MANIFEST_MIRROR_REFRESH_MINUTES + 1) * 60_000);
    expect(await refreshReleaseManifestMirrors(due, Date.now() - 1)).toBe(0);
    expect(await refreshReleaseManifestMirrors(due)).toBe(1);
  });

  it('signs the copies again while an upload check is still waiting on its bucket', async ({ skip }) => {
    if (bucket.real) skip();
    const w = await workspace('mir-beside-uploads');
    await register(w, build('1.0.0'));
    await written(w);
    const first = (await mirrored(w))!.issuedAt;
    const base = `${bucket.storage.endpoint}/${bucket.storage.bucket}/${w.applicationId}`;
    await prisma.releaseUpload.create({
      data: {
        id: 'slow-upload',
        applicationId: w.applicationId,
        storage: 'MANAGED',
        uploadUrl: `${base}/incoming/slow-upload/App.exe`,
        objectUrl: `${base}/files/slow-upload/App.exe`,
        fileName: 'App.exe',
        size: 4,
        sha512: sha512('slow'),
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const letGo = bucket.hold('slow-upload', 'HEAD');
    const due = new Date(Date.now() + (MANIFEST_MIRROR_REFRESH_MINUTES + 1) * 60_000);
    const pass = runReleaseStorageSweep(null, due);
    try {
      let again = first;
      for (let i = 0; i < 100 && again === first; i++) {
        await new Promise((r) => setTimeout(r, 30));
        again = (load((await stored(w, 'latest.yml'))!) as Signed).issuedAt;
      }
      expect(Date.parse(again)).toBeGreaterThan(Date.parse(first));
    } finally {
      letGo();
    }
    expect(await pass).toMatchObject({ mirrors: { status: 'ran', result: 1 }, uploads: { status: 'ran', result: { checked: 1 } } });
  });
});
