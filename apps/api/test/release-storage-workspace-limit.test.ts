/**
 * Managed release storage is limited three ways: the largest file, what one
 * Application may hold, and what its whole workspace may hold. The workspace
 * limit is `Tenant.limits.maxReleaseStorageBytes`; without one, only the
 * deployment's ceilings apply.
 */

import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, type Workspace } from './release-fixtures.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const ADMIN = { authorization: `Bearer ${process.env.SUPER_ADMIN_KEY!}` };
const hashOf = (body: string) => createHash('sha512').update(body).digest('base64');
const RACERS = 8;

interface Upload {
  uploadId: string;
  url: string;
  headers: Record<string, string>;
}

interface StorageOnTheWire {
  usedBytes: number;
  maxApplicationBytes: number | null;
  applicationLimitBytes: number | null;
  applicationLimitSource: string | null;
  ownLimitBytes: number | null;
  workspaceLimitBytes: number | null;
  workspaceRemainingBytes: number | null;
  remainingBytes: number | null;
  binding: string | null;
}

describe('release storage limits of a workspace and its Applications', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;
  const { workspace, register } = releaseFixtures(() => app);

  beforeAll(async () => {
    bucket = await startTestBucket('workspace-limit', { maxFileBytes: 2000, maxApplicationBytes: 50_000 });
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

  const as = (token: string) => ({ authorization: `Bearer ${token}` });
  const at = (applicationId: string, path: string) => `/api/v1/tenant/applications/${applicationId}/${path}`;
  let versions = 0;

  /** A workspace with two Applications, and the workspace's id for the super-admin routes. */
  async function twoApplications(slug: string): Promise<{ w: Workspace; second: string; tenantId: string }> {
    const w = await workspace(slug);
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: as(w.operator),
      payload: { name: `Second ${slug}`, slug: `${slug}-second` },
    });
    expect(second.statusCode, second.body).toBe(201);
    const me = await app.inject({ method: 'GET', url: '/api/v1/tenant/auth/me', headers: as(w.operator) });
    return { w, second: (second.json().data as { id: string }).id, tenantId: (me.json().data as { activeTenantId: string }).activeTenantId };
  }

  async function setWorkspaceLimit(tenantId: string, maxReleaseStorageBytes: number | null): Promise<void> {
    const res = await app.inject({ method: 'PUT', url: `/api/v1/admin/tenants/${tenantId}/limits`, headers: ADMIN, payload: { maxReleaseStorageBytes } });
    expect(res.statusCode, res.body).toBe(200);
  }

  const setApplicationLimit = (token: string, applicationId: string, maxBytes: unknown) =>
    app.inject({ method: 'PUT', url: at(applicationId, 'release-storage-limit'), headers: as(token), payload: { maxBytes } });

  const issue = (token: string, applicationId: string, body: string) =>
    app.inject({
      method: 'POST',
      url: at(applicationId, 'release-uploads'),
      headers: as(token),
      payload: { fileName: 'App.exe', size: Buffer.byteLength(body), sha512: hashOf(body), version: `1.0.${versions++}`, platform: 'windows', arch: 'x64' },
    });

  async function uploaded(token: string, applicationId: string, body: string): Promise<Upload> {
    const res = await issue(token, applicationId, body);
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().data as Upload;
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body })).ok).toBe(true);
    return upload;
  }

  async function storageOf(token: string, applicationId: string): Promise<StorageOnTheWire> {
    const res = await app.inject({ method: 'GET', url: at(applicationId, 'release-overview'), headers: as(token) });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { storage: StorageOnTheWire }).storage;
  }

  async function workspaceLimits(token: string): Promise<{ limits: { maxReleaseStorageBytes?: number | null }; usage: { releaseStorageBytes: number } }> {
    const res = await app.inject({ method: 'GET', url: '/api/v1/tenant/workspace/limits', headers: as(token) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as { limits: { maxReleaseStorageBytes?: number | null }; usage: { releaseStorageBytes: number } };
  }

  const codes = (answers: LightMyRequestResponse[]) => answers.map((res) => (res.json() as { error: { code: string } }).error.code);

  it('holds the workspace limit against eight uploads asked at once across two Applications', async () => {
    const { w, second, tenantId } = await twoApplications('ws-race');
    await setWorkspaceLimit(tenantId, 3000);
    // Both Applications' paths are warm before the race, so their first requests overlap.
    for (const id of [w.applicationId, second]) expect((await issue(w.operator, id, 'q'.repeat(2001))).statusCode).toBe(413);

    const answers = await Promise.all(
      Array.from({ length: RACERS }, (_, i) => issue(w.operator, i % 2 === 0 ? w.applicationId : second, 'q'.repeat(2000))),
    );

    // 3000 bytes hold one file of 2000. The first request of each Application runs at the same moment,
    // so a limit counted per Application would let both in.
    expect(answers.filter((res) => res.statusCode === 201)).toHaveLength(1);
    const refused = answers.filter((res) => res.statusCode !== 201);
    expect(refused.map((res) => res.statusCode)).toEqual(Array(RACERS - 1).fill(409));
    expect(codes(refused)).toEqual(Array(RACERS - 1).fill('RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED'));
    const error = (refused[0]!.json() as { error: { fix: string; details: Record<string, unknown> } }).error;
    expect(error.details).toMatchObject({ binding: 'WORKSPACE', usedBytes: 4000, limitBytes: 3000 });
    expect(error.fix).toContain('in any Application of this workspace');
    expect(error.fix).toContain('PUT /api/v1/admin/tenants/:id/limits');
    expect(error.fix).toContain('buy more storage');
    expect((await workspaceLimits(w.operator)).usage.releaseStorageBytes).toBe(2000);
  });

  it('binds each Application only by the deployment ceiling when the workspace has no limit', async () => {
    const { w, second } = await twoApplications('ws-none');
    __useManagedReleaseStorageForTests({ ...bucket.storage, maxApplicationBytes: 5000 });

    const answers = await Promise.all(
      Array.from({ length: RACERS }, (_, i) => issue(w.operator, i % 2 === 0 ? w.applicationId : second, 'q'.repeat(2000))),
    );

    // Two files in each Application: nothing sums them.
    expect(answers.filter((res) => res.statusCode === 201)).toHaveLength(4);
    const refused = answers.filter((res) => res.statusCode !== 201);
    expect(codes(refused)).toEqual(Array(RACERS - 4).fill('RELEASE_STORAGE_QUOTA_EXCEEDED'));
    const error = (refused[0]!.json() as { error: { fix: string; details: Record<string, unknown> } }).error;
    expect(error.details).toMatchObject({ binding: 'APPLICATION', limitSource: 'DEPLOYMENT', limitBytes: 5000 });
    expect(error.fix).toContain("The limit is the deployment's RELEASE_STORAGE_MAX_APPLICATION_BYTES, which only the deployment owner can raise.");
    expect(await storageOf(w.operator, w.applicationId)).toMatchObject({
      usedBytes: 4000,
      applicationLimitBytes: 5000,
      applicationLimitSource: 'DEPLOYMENT',
      ownLimitBytes: null,
      workspaceLimitBytes: null,
      workspaceRemainingBytes: null,
      remainingBytes: 1000,
      binding: 'APPLICATION',
    });
  });

  it("refuses at an Application's own limit, and the refusal's remedy works", async () => {
    const { w, second } = await twoApplications('ws-share');
    expect((await setApplicationLimit(w.operator, w.applicationId, 3000)).json().data).toEqual({ maxBytes: 3000 });

    expect((await issue(w.operator, w.applicationId, 'a'.repeat(2000))).statusCode).toBe(201);
    const over = await issue(w.operator, w.applicationId, 'a'.repeat(2000));
    expect(over.statusCode, over.body).toBe(409);
    const error = (over.json() as { error: { code: string; fix: string; details: Record<string, unknown> } }).error;
    expect(error.code).toBe('RELEASE_STORAGE_QUOTA_EXCEEDED');
    expect(error.details).toMatchObject({ binding: 'APPLICATION', limitSource: 'APPLICATION', usedBytes: 4000, limitBytes: 3000 });
    expect(error.fix).toContain('PUT /api/v1/tenant/applications/{id}/release-storage-limit');
    expect(error.fix).toContain('of 50000 bytes');
    expect(error.fix).toContain('then upload again');
    // The other Application is not held to this one's limit.
    expect((await issue(w.operator, second, 'b'.repeat(2000))).statusCode).toBe(201);
    expect((await issue(w.operator, second, 'b'.repeat(2000))).statusCode).toBe(201);

    expect((await setApplicationLimit(w.operator, w.applicationId, 4000)).statusCode).toBe(200);
    expect((await issue(w.operator, w.applicationId, 'a'.repeat(2000))).statusCode).toBe(201);
    // A limit above the deployment's ceiling does not raise it.
    expect((await setApplicationLimit(w.operator, w.applicationId, 90_000)).statusCode).toBe(200);
    expect(await storageOf(w.operator, w.applicationId)).toMatchObject({ applicationLimitBytes: 50_000, applicationLimitSource: 'DEPLOYMENT', ownLimitBytes: 90_000 });
    expect((await setApplicationLimit(w.operator, w.applicationId, null)).json().data).toEqual({ maxBytes: null });
    expect((await storageOf(w.operator, w.applicationId)).ownLimitBytes).toBeNull();
  });

  it('deletes nothing when a limit comes down below what is held, and refuses uploads and registrations until there is room', async () => {
    const { w, second, tenantId } = await twoApplications('ws-lowered');
    const kept = await uploaded(w.operator, w.applicationId, 'k'.repeat(600));
    const created = await register(w, { platform: 'windows', arch: 'x64', version: '9.0.0', uploadId: kept.uploadId, status: 'DRAFT' });
    expect(created.statusCode, created.body).toBe(201);
    const waiting = await uploaded(w.operator, second, 'w'.repeat(600));

    await setWorkspaceLimit(tenantId, 1000);
    expect((await workspaceLimits(w.operator)).usage.releaseStorageBytes).toBe(1200);
    const releases = await app.inject({ method: 'GET', url: at(w.applicationId, 'releases'), headers: as(w.operator) });
    expect((releases.json().data as { items: unknown[] }).items).toHaveLength(1);
    expect(await storageOf(w.operator, second)).toMatchObject({ usedBytes: 600, workspaceLimitBytes: 1000, workspaceRemainingBytes: 0, remainingBytes: 0, binding: 'WORKSPACE' });

    const more = await issue(w.operator, second, 'x');
    expect(more.statusCode, more.body).toBe(409);
    expect(codes([more])).toEqual(['RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED']);
    const second$ = { ...w, applicationId: second };
    const registration = await register(second$, { platform: 'windows', arch: 'x64', version: '9.0.0', uploadId: waiting.uploadId, status: 'DRAFT' });
    expect(registration.statusCode, registration.body).toBe(409);
    expect((registration.json() as { error: { code: string; message: string } }).error).toMatchObject({
      code: 'RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED',
      message: expect.stringContaining('holds 1200 bytes') as string,
      fix: expect.stringContaining('then register this release again') as string,
    });

    // The remedy the refusal names: delete a release, here in the other Application.
    const releaseId = (created.json().data as { id: string }).id;
    expect((await app.inject({ method: 'DELETE', url: at(w.applicationId, `releases/${releaseId}`), headers: as(w.operator) })).statusCode).toBe(200);
    expect((await workspaceLimits(w.operator)).usage.releaseStorageBytes).toBe(600);
    const again = await register(second$, { platform: 'windows', arch: 'x64', version: '9.0.0', uploadId: waiting.uploadId, status: 'DRAFT' });
    expect(again.statusCode, again.body).toBe(201);
    expect((await issue(w.operator, w.applicationId, 'y'.repeat(400))).statusCode).toBe(201);
    expect(codes([await issue(w.operator, w.applicationId, 'z')])).toEqual(['RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED']);
  });

  it('refuses with the limit the overview names as binding when both limits are short', async () => {
    const { w, tenantId } = await twoApplications('ws-binding');
    expect((await setApplicationLimit(w.operator, w.applicationId, 3000)).statusCode).toBe(200);
    await setWorkspaceLimit(tenantId, 2500);
    expect((await issue(w.operator, w.applicationId, 'b'.repeat(2000))).statusCode).toBe(201);

    expect(await storageOf(w.operator, w.applicationId)).toMatchObject({ remainingBytes: 500, binding: 'WORKSPACE' });
    const over = await issue(w.operator, w.applicationId, 'b'.repeat(1500));
    expect(over.statusCode, over.body).toBe(409);
    expect((over.json() as { error: { details: unknown } }).error.details).toMatchObject({ binding: 'WORKSPACE', usedBytes: 3500, limitBytes: 2500 });
  });

  it('does not tell anyone to delete releases when the limit is zero or nothing is held', async () => {
    const { w, second, tenantId } = await twoApplications('ws-zero');
    await setWorkspaceLimit(tenantId, 0);
    const byWorkspace = (await issue(w.operator, w.applicationId, 'z')).json() as { error: { code: string; fix: string } };
    expect(byWorkspace.error.code).toBe('RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED');
    expect(byWorkspace.error.fix).not.toContain('Delete releases');
    expect(byWorkspace.error.fix).toMatch(/^Raise the workspace limit/);
    expect(byWorkspace.error.fix).toContain("replaces all of the workspace's limits");

    await setWorkspaceLimit(tenantId, null);
    expect((await setApplicationLimit(w.operator, second, 0)).statusCode).toBe(200);
    const byApplication = (await issue(w.operator, second, 'z')).json() as { error: { code: string; fix: string } };
    expect(byApplication.error.code).toBe('RELEASE_STORAGE_QUOTA_EXCEEDED');
    expect(byApplication.error.fix).toMatch(/^Raise this Application's limit/);
    expect(byApplication.error.fix).not.toContain('Delete releases');
  });

  it("refuses to register an upload over the Application's own limit, and says registering again is enough", async () => {
    const { w } = await twoApplications('ws-app-register');
    const waiting = await uploaded(w.operator, w.applicationId, 'r'.repeat(600));
    expect((await setApplicationLimit(w.operator, w.applicationId, 500)).statusCode).toBe(200);

    const registration = await register(w, { platform: 'windows', arch: 'x64', version: '9.1.0', uploadId: waiting.uploadId, status: 'DRAFT' });
    expect(registration.statusCode, registration.body).toBe(409);
    const error = (registration.json() as { error: { code: string; message: string; fix: string; details: unknown } }).error;
    expect(error).toMatchObject({ code: 'RELEASE_STORAGE_QUOTA_EXCEEDED', details: { binding: 'APPLICATION', limitSource: 'APPLICATION', usedBytes: 600 } });
    expect(error.message).toContain('holds 600 bytes');
    expect(error.fix).toContain('then register this release again');
    expect(error.fix).not.toContain('upload again');
    expect(error.fix).toContain('the deployment owner checks the bucket');
    expect(error.fix).toContain("Or raise this Application's limit");
  });

  it("starts an upload to an Application's own bucket while the workspace's managed storage is full", async () => {
    const { w, tenantId } = await twoApplications('ws-own-bucket');
    await setWorkspaceLimit(tenantId, 0);
    const own = await app.inject({
      method: 'PUT',
      url: at(w.applicationId, 'release-storage'),
      headers: as(w.operator),
      payload: { host: bucket.host, region: 'auto', accessKeyId: 'AKIAOWNBUCKETKEY', secretAccessKey: 'own-bucket-secret' },
    });
    expect(own.statusCode, own.body).toBe(200);
    const res = await issue(w.operator, w.applicationId, 'o'.repeat(100));
    expect(res.statusCode, res.body).toBe(201);
    expect((await workspaceLimits(w.operator)).usage.releaseStorageBytes).toBe(0);
  });

  it('counts files being checked, verified, not yet registered and waiting to be deleted', async () => {
    const { w, second, tenantId } = await twoApplications('ws-states');
    await setWorkspaceLimit(tenantId, 10_000);
    for (const [i, status] of (['ISSUED', 'PENDING', 'VERIFIED', 'DISCARDING'] as const).entries()) {
      const res = await issue(w.operator, i % 2 === 0 ? w.applicationId : second, 's'.repeat(100 * (i + 1)));
      expect(res.statusCode, res.body).toBe(201);
      await prisma.releaseUpload.update({ where: { id: (res.json().data as Upload).uploadId }, data: { status } });
    }

    expect((await workspaceLimits(w.operator)).usage.releaseStorageBytes).toBe(1000);
    expect(await storageOf(w.operator, w.applicationId)).toMatchObject({ usedBytes: 400, workspaceRemainingBytes: 9000, binding: 'WORKSPACE' });
    expect(await storageOf(w.operator, second)).toMatchObject({ usedBytes: 600, remainingBytes: 9000 });
    expect((await workspaceLimits(w.operator)).limits.maxReleaseStorageBytes).toBe(10_000);
  });

  it("lets only a workspace owner or admin set an Application's limit, and keeps it out of the Application itself", async () => {
    const { w } = await twoApplications('ws-roles');
    const outsider = await workspace('ws-roles-outsider');
    const invitation = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/workspace/invitations',
      headers: as(w.operator),
      payload: { email: 'op-ws-roles-outsider@example.com', role: 'MEMBER' },
    });
    expect(invitation.statusCode, invitation.body).toBe(201);
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/invitations/accept',
      headers: as(outsider.operator),
      payload: { token: (invitation.json().data as { token: string }).token },
    });
    const member = (accepted.json().data as { accessToken: string }).accessToken;
    const members = await app.inject({ method: 'GET', url: '/api/v1/tenant/workspace/members', headers: as(w.operator) });
    const { membershipId } = (members.json().data as { items: Array<{ membershipId: string; email: string }> }).items.find(
      (row) => row.email === 'op-ws-roles-outsider@example.com',
    )!;
    const grant = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/workspace/members/${membershipId}/grants`,
      headers: as(w.operator),
      payload: { applicationId: w.applicationId, role: 'APP_ADMIN' },
    });
    expect(grant.statusCode, grant.body).toBeLessThan(300);

    // An Application admin may upload, and may not change how the workspace's storage is divided.
    expect((await issue(member, w.applicationId, 'm')).statusCode).toBe(201);
    const byMember = await setApplicationLimit(member, w.applicationId, 1);
    expect(byMember.statusCode, byMember.body).toBe(403);
    expect(codes([byMember])).toEqual(['TENANT_ROLE_INSUFFICIENT']);
    expect((await setApplicationLimit(outsider.operator, w.applicationId, 1)).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: at(w.applicationId, 'release-storage-limit'), payload: { maxBytes: 1 } })).statusCode).toBe(401);
    for (const bad of [-1, 1.5, 'much', undefined]) expect((await setApplicationLimit(w.operator, w.applicationId, bad)).statusCode).toBe(400);
    expect((await storageOf(w.operator, w.applicationId)).ownLimitBytes).toBeNull();

    expect((await setApplicationLimit(w.operator, w.applicationId, 123_456)).statusCode).toBe(200);
    for (const url of [`/api/v1/tenant/applications/${w.applicationId}`, '/api/v1/tenant/applications/', '/api/v1/me']) {
      const res = await app.inject({ method: 'GET', url, headers: as(url.endsWith('/me') ? w.secretKey : w.operator) });
      expect(res.statusCode, `${url} ${res.body}`).toBe(200);
      expect(res.body).not.toContain('123456');
      expect(res.body).not.toContain('releaseStorageLimit');
    }
  });
});
