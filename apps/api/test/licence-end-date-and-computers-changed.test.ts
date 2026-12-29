/**
 * An operator extends a licence, brings an expired one back, and changes how
 * many computers it covers, without changing the key.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { licensesService } from '../src/modules/licenses/licenses.service.js';

describe('changing an issued licence', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let userId: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const call = (method: 'POST' | 'PATCH' | 'DELETE', path: string, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api/v1/tenant/applications/${appId}${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload && { payload }) });

  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `le-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Le', slug: `le-${slug}`, enableBilling: true },
    });
    appId = (ac.json().data as { id: string }).id;
    userId = ((await call('POST', '/end-users', { email: 'holder@example.com', password: 'pw-one-two-three' })).json().data as { id: string }).id;
  });

  const issue = async (body: Record<string, unknown>): Promise<{ id: string; rawKey: string }> => {
    const data = (await call('POST', '/licenses', { endUserId: userId, ...body })).json().data as { license: { id: string }; rawKey: string };
    return { id: data.license.id, rawKey: data.rawKey };
  };
  const check = (rawKey: string, machine: string) => licensesService.verify({ applicationId: appId, rawKey, machineFingerprint: machine });

  it('brings an expired licence back with the same key', async () => {
    const licence = await issue({ kind: 'TIMED', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const past = await call('PATCH', `/licenses/${licence.id}`, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(past.json().data.status).toBe('EXPIRED');
    expect(await check(licence.rawKey, 'a')).toMatchObject({ ok: false, reason: 'expired' });

    const later = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const res = await call('PATCH', `/licenses/${licence.id}`, { expiresAt: later });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'ACTIVE', expiresAt: later });
    expect(res.json().data.rawKey).toBeUndefined();
    expect((await check(licence.rawKey, 'a')).ok).toBe(true);
  });

  it('adds a computer to a licence that was full', async () => {
    const licence = await issue({ kind: 'SEATS', seatsAllowed: 1 });
    expect((await check(licence.rawKey, 'a')).ok).toBe(true);
    expect(await check(licence.rawKey, 'b')).toMatchObject({ ok: false, reason: 'seats_exhausted' });

    expect((await call('PATCH', `/licenses/${licence.id}`, { seatsAllowed: 2 })).json().data.seatsAllowed).toBe(2);
    expect((await check(licence.rawKey, 'b')).ok).toBe(true);
  });

  it('refuses what does not apply, and a revoked licence', async () => {
    const perpetual = await issue({ kind: 'PERPETUAL' });
    expect((await call('PATCH', `/licenses/${perpetual.id}`, { seatsAllowed: 3 })).json().error.code).toBe('LICENSE_SEATS_NOT_APPLICABLE');
    expect((await call('PATCH', `/licenses/${perpetual.id}`, {})).statusCode).toBe(400);
    expect((await call('PATCH', `/licenses/${perpetual.id}`, { status: 'ACTIVE' })).statusCode).toBe(400);

    const timed = await issue({ kind: 'TIMED', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect((await call('PATCH', `/licenses/${timed.id}`, { expiresAt: null })).json().error.code).toBe('LICENSE_EXPIRES_AT_REQUIRED');

    await call('DELETE', `/licenses/${perpetual.id}`);
    const res = await call('PATCH', `/licenses/${perpetual.id}`, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('LICENSE_REVOKED');
  });
});
