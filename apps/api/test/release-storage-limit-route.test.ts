/**
 * Who may set an Application's release storage limit, what body the route
 * takes, and which storage figures each workspace role reads back.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __useManagedReleaseStorageForTests } from '../src/modules/releases/managed-release-storage.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { bearer, operatorWorld, type OperatorWorld } from './operator-world.js';
import { startTestBucket, type TestBucket } from './release-test-bucket.js';

operatorsConfirmTheirEmail();

const ADMIN = { authorization: `Bearer ${process.env.SUPER_ADMIN_KEY!}` };

describe('the release storage limit route', () => {
  let app: FastifyInstance;
  let bucket: TestBucket;

  beforeAll(async () => {
    bucket = await startTestBucket('limit-route', { maxFileBytes: 2000, maxApplicationBytes: 50_000 });
    __useManagedReleaseStorageForTests(bucket.storage);
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    __useManagedReleaseStorageForTests(undefined);
    await app.close();
    await bucket.close();
  });

  const limitUrl = (w: OperatorWorld) => `/api/v1/tenant/applications/${w.appId}/release-storage-limit`;
  const setLimit = (w: OperatorWorld, token: string, body: unknown) =>
    w.inject({ method: 'PUT', url: limitUrl(w), headers: { ...bearer(token), 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  const storedLimit = async (w: OperatorWorld) =>
    (await prisma.releaseStorageLimit.findUnique({ where: { applicationId: w.appId } }))?.maxBytes ?? null;

  async function tenantOf(w: OperatorWorld): Promise<string> {
    return (await prisma.application.findUniqueOrThrow({ where: { id: w.appId }, select: { tenantId: true } })).tenantId;
  }

  it('refuses a value the validator would have converted, and stores nothing', async () => {
    const w = await operatorWorld(app);
    expect((await setLimit(w, w.ownerToken, { maxBytes: 123 })).statusCode).toBe(200);
    for (const maxBytes of ['', true, false, '5', '0', [5], 1.5]) {
      const res = await setLimit(w, w.ownerToken, { maxBytes });
      expect(res.statusCode, `${JSON.stringify(maxBytes)}: ${res.body}`).toBe(400);
      expect(await storedLimit(w)).toBe(123n);
    }
    expect((await setLimit(w, w.ownerToken, { maxBytes: 0 })).json().data).toEqual({ maxBytes: 0 });
    expect(await storedLimit(w)).toBe(0n);
  });

  it('lets a workspace ADMIN set it, records the change once, and refuses a personal access token', async () => {
    const w = await operatorWorld(app);
    await w.promoteToAdmin();
    const res = await setLimit(w, w.memberToken, { maxBytes: 4096 });
    expect(res.statusCode, res.body).toBe(200);
    expect(await storedLimit(w)).toBe(4096n);
    expect((await setLimit(w, w.memberToken, { maxBytes: 4096 })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    const events = await prisma.securityEvent.findMany({ where: { applicationId: w.appId, type: 'app.settings_updated' } });
    expect(events).toHaveLength(1);
    expect(events[0]!.metadata).toEqual({ releaseStorageLimitBytes: { from: null, to: 4096 } });

    // Scopes bind only a MEMBER, whom the role check already refuses, so what keeps a script out is that no token is accepted.
    const token = await w.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/api-tokens',
      headers: bearer(w.ownerToken),
      payload: { name: 'ci', scopes: ['read', 'applications:write', 'keys:mint'] },
    });
    expect(token.statusCode, token.body).toBe(201);
    const byToken = await setLimit(w, (token.json().data as { rawToken: string }).rawToken, { maxBytes: 1 });
    expect(byToken.statusCode, byToken.body).toBe(403);
    expect(byToken.json().error.code).toBe('OPERATOR_TOKEN_NOT_ACCEPTED');
    expect(await storedLimit(w)).toBe(4096n);
  });

  it("gives a MEMBER what their Application may add and which limit is in the way, never the workspace's totals", async () => {
    const w = await operatorWorld(app);
    const limits = await w.inject({
      method: 'PUT',
      url: `/api/v1/admin/tenants/${await tenantOf(w)}/limits`,
      headers: ADMIN,
      payload: { maxReleaseStorageBytes: 7000 },
    });
    expect(limits.statusCode, limits.body).toBe(200);
    const one = `/api/v1/tenant/applications/${w.appId}/release-overview`;
    const many = `/api/v1/tenant/applications/release-overviews?ids=${w.appId}`;

    for (const url of [one, many]) {
      const asOwner = await w.inject({ method: 'GET', url, headers: bearer(w.ownerToken) });
      expect(asOwner.statusCode, asOwner.body).toBe(200);
      const ownerData = asOwner.json().data as { storage?: unknown; items?: Array<{ overview: { storage: unknown } }> };
      expect(ownerData.storage ?? ownerData.items![0]!.overview.storage).toMatchObject({
        workspaceLimitBytes: 7000,
        workspaceRemainingBytes: 7000,
        remainingBytes: 7000,
        binding: 'WORKSPACE',
      });

      const asMember = await w.inject({ method: 'GET', url, headers: bearer(w.memberToken) });
      expect(asMember.statusCode, asMember.body).toBe(200);
      const memberData = asMember.json().data as { storage?: Record<string, unknown>; items?: Array<{ overview: { storage: Record<string, unknown> } }> };
      const storage = memberData.storage ?? memberData.items![0]!.overview.storage;
      expect(storage).toMatchObject({ remainingBytes: 7000, binding: 'WORKSPACE' });
      expect(storage).not.toHaveProperty('workspaceLimitBytes');
      expect(storage).not.toHaveProperty('workspaceRemainingBytes');
    }
    const limitsRoute = await w.inject({ method: 'GET', url: '/api/v1/tenant/workspace/limits', headers: bearer(w.memberToken) });
    expect(limitsRoute.statusCode).toBe(403);
  });

  it('answers several overviews in one request, each Application the caller cannot read with its refusal', async () => {
    const w = await operatorWorld(app);
    const other = await operatorWorld(app);
    const res = await w.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/release-overviews?ids=${w.appId},${other.appId}`,
      headers: bearer(w.memberToken),
    });
    expect(res.statusCode, res.body).toBe(200);
    const { items } = res.json().data as { items: Array<{ applicationId: string; overview: unknown; error: unknown }> };
    expect(items.map((item) => item.applicationId)).toEqual([w.appId, other.appId]);
    expect(items[0]!.overview).not.toBeNull();
    expect(items[1]).toEqual({ applicationId: other.appId, overview: null, error: { code: 'APPLICATION_NOT_FOUND', statusCode: 404 } });
    const tooMany = Array.from({ length: 26 }, (_, i) => `app${i}`).join(',');
    for (const ids of ['', tooMany]) {
      expect((await w.inject({ method: 'GET', url: `/api/v1/tenant/applications/release-overviews?ids=${ids}`, headers: bearer(w.ownerToken) })).statusCode).toBe(400);
    }
  });
});
