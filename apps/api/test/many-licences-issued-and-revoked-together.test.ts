/**
 * Many licences are issued to one holder in one request, each key works on
 * its own, and the batch is listed and revoked as one.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

interface Shop {
  applicationId: string;
  liveKey: string;
  endUserId: string;
  operator: { authorization: string };
}

describe('a batch of licences', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function shop(slug: string): Promise<Shop> {
    const session = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => r.json().data as { accessToken: string });
    const operator = { authorization: `Bearer ${session.accessToken}` };
    const application = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers: operator, payload: { name: `App ${slug}`, slug, enableBilling: true } })
      .then((r) => r.json().data as { id: string });
    const key = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/api-keys`,
        headers: operator,
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => r.json().data as { rawKey: string });
    const reseller = await app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${key.rawKey}` },
        payload: { email: `reseller-${slug}@example.com`, password: 'pw-one-two-three' },
      })
      .then((r) => r.json().data as { endUser: { id: string } });
    return { applicationId: application.id, liveKey: key.rawKey, endUserId: reseller.endUser.id, operator };
  }

  function issueBatch(s: Shop, payload: Record<string, unknown>, headers: Record<string, string> = {}) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${s.applicationId}/licenses/batch`,
      headers: { ...s.operator, ...headers },
      payload: { endUserId: s.endUserId, ...payload },
    });
  }

  function verify(s: Shop, key: string, machineFingerprint: string) {
    return app
      .inject({
        method: 'POST',
        url: '/api/v1/licenses/verify',
        headers: { authorization: `Bearer ${s.liveKey}` },
        payload: { key, machineFingerprint },
      })
      .then((r) => r.json().data as { ok: boolean; reason?: string });
  }

  it('issues the asked number of distinct working keys under one batch id', async () => {
    const s = await shop('batch-issue');
    const res = await issueBatch(s, { kind: 'PERPETUAL', count: 25, label: 'Acme reseller' });
    expect(res.statusCode).toBe(201);
    const data = res.json().data as {
      batchId: string;
      label: string;
      licenses: { license: { id: string; batchId: string; batchLabel: string }; rawKey: string }[];
    };
    expect(data.licenses).toHaveLength(25);
    expect(new Set(data.licenses.map((l) => l.rawKey)).size).toBe(25);
    expect(data.licenses.every((l) => l.license.batchId === data.batchId && l.license.batchLabel === 'Acme reseller')).toBe(true);
    expect(JSON.stringify(data)).not.toContain('keyHash');

    expect((await verify(s, data.licenses[0]!.rawKey, 'machine-a')).ok).toBe(true);
    expect((await verify(s, data.licenses[24]!.rawKey, 'machine-b')).ok).toBe(true);

    const listed = await app
      .inject({
        method: 'GET',
        url: `/api/v1/tenant/applications/${s.applicationId}/licenses?batchId=${data.batchId}&limit=100`,
        headers: s.operator,
      })
      .then((r) => r.json().data as { items: { id: string }[]; page: { total: number } });
    expect(listed.page.total).toBe(25);
    expect(new Set(listed.items.map((l) => l.id))).toEqual(new Set(data.licenses.map((l) => l.license.id)));
  });

  it('finds a licence by its whole key, the start of it, or the holder, and counts the computers on it', async () => {
    const s = await shop('licence-find');
    const res = await issueBatch(s, { kind: 'SEATS', seatsAllowed: 2, count: 3, label: 'Spring order' });
    const { licenses } = res.json().data as { licenses: { license: { id: string }; rawKey: string }[] };
    const wanted = licenses[1]!;
    expect((await verify(s, wanted.rawKey, 'machine-a')).ok).toBe(true);

    const find = (search: string) =>
      app
        .inject({
          method: 'GET',
          url: `/api/v1/tenant/applications/${s.applicationId}/licenses?search=${encodeURIComponent(search)}`,
          headers: s.operator,
        })
        .then((r) => r.json().data as { items: { id: string; computersInUse: number; holderEmail: string }[]; page: { total: number } });

    const byKey = await find(wanted.rawKey);
    expect(byKey.items.map((l) => l.id)).toEqual([wanted.license.id]);
    expect(byKey.items[0]).toMatchObject({ computersInUse: 1, holderEmail: 'reseller-licence-find@example.com' });
    expect((await find(wanted.rawKey.slice(0, 13))).items.map((l) => l.id)).toEqual([wanted.license.id]);
    const byHolder = await find('RESELLER-licence');
    expect(byHolder.page.total).toBe(3);
    expect(byHolder.items.filter((l) => l.computersInUse === 0)).toHaveLength(2);
    expect((await find('spring')).page.total).toBe(3);
    expect((await find('nobody@example.com')).page.total).toBe(0);
  });

  it('gives every licence of a SEATS batch its own seat allowance', async () => {
    const s = await shop('batch-seats');
    const res = await issueBatch(s, { kind: 'SEATS', count: 2, seatsAllowed: 1 });
    const [first, second] = (res.json().data as { licenses: { rawKey: string }[] }).licenses;
    expect((await verify(s, first!.rawKey, 'machine-a')).ok).toBe(true);
    expect((await verify(s, first!.rawKey, 'machine-b')).ok).toBe(false);
    expect((await verify(s, second!.rawKey, 'machine-b')).ok).toBe(true);
  });

  it('revokes the whole batch and leaves other licences alone', async () => {
    const s = await shop('batch-revoke');
    const batch = (await issueBatch(s, { kind: 'PERPETUAL', count: 3 })).json().data as {
      batchId: string;
      licenses: { rawKey: string }[];
    };
    const other = (await issueBatch(s, { kind: 'PERPETUAL', count: 1 })).json().data as { licenses: { rawKey: string }[] };

    const revoke = () =>
      app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${s.applicationId}/licenses/batch/${batch.batchId}/revoke`,
        headers: s.operator,
      });
    const first = await revoke();
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ batchId: batch.batchId, revoked: 3, total: 3 });
    expect((await revoke()).json().data).toEqual({ batchId: batch.batchId, revoked: 0, total: 3 });

    expect(await verify(s, batch.licenses[1]!.rawKey, 'machine-a')).toMatchObject({ ok: false, reason: 'revoked' });
    expect((await verify(s, other.licenses[0]!.rawKey, 'machine-a')).ok).toBe(true);
  });

  it('does not issue a second set when the same request is retried', async () => {
    const s = await shop('batch-retry');
    const headers = { 'idempotency-key': 'order-1001' };
    const first = (await issueBatch(s, { kind: 'PERPETUAL', count: 4 }, headers)).json().data as { batchId: string };
    const again = (await issueBatch(s, { kind: 'PERPETUAL', count: 4 }, headers)).json().data as { batchId: string };
    expect(again.batchId).toBe(first.batchId);
    const total = await app
      .inject({ method: 'GET', url: `/api/v1/tenant/applications/${s.applicationId}/licenses`, headers: s.operator })
      .then((r) => (r.json().data as { page: { total: number } }).page.total);
    expect(total).toBe(4);
  });

  it('refuses a count outside 1 to 500, a holder of another product, and an unknown batch', async () => {
    const s = await shop('batch-refuse');
    const elsewhere = await shop('batch-refuse-other');
    expect((await issueBatch(s, { kind: 'PERPETUAL', count: 0 })).statusCode).toBe(400);
    expect((await issueBatch(s, { kind: 'PERPETUAL', count: 501 })).statusCode).toBe(400);
    expect((await issueBatch(s, { kind: 'TIMED', count: 2 })).json().error.code).toBe('LICENSE_EXPIRES_AT_REQUIRED');
    const foreign = await issueBatch(s, { kind: 'PERPETUAL', count: 2, endUserId: elsewhere.endUserId });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('END_USER_NOT_FOUND');

    const batch = (await issueBatch(s, { kind: 'PERPETUAL', count: 1 })).json().data as { batchId: string };
    const crossed = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${elsewhere.applicationId}/licenses/batch/${batch.batchId}/revoke`,
      headers: elsewhere.operator,
    });
    expect(crossed.statusCode).toBe(404);
    expect(crossed.json().error.code).toBe('LICENSE_BATCH_NOT_FOUND');
  });
});

describe('a fulfilment script with an API token', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('creates the customer, issues a licence and a batch, and revokes one, without an operator password', async () => {
    const session = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: 'op-script@example.com', password: 'pw-one-two-three', workspaceName: 'WS script' },
      })
      .then((r) => r.json().data as { accessToken: string });
    const owner = { authorization: `Bearer ${session.accessToken}` };
    const application = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers: owner, payload: { name: 'Script', slug: 'script-app', enableBilling: true } })
      .then((r) => r.json().data as { id: string });
    const mint = (scopes: string[]) =>
      app
        .inject({ method: 'POST', url: '/api/v1/tenant/auth/api-tokens', headers: owner, payload: { name: scopes.join('+'), scopes } })
        .then((r) => ({ authorization: `Bearer ${(r.json().data as { rawToken: string }).rawToken}` }));
    const writer = await mint(['applications:write']);
    const reader = await mint(['read']);
    const base = `/api/v1/tenant/applications/${application.id}`;

    const customer = await app.inject({ method: 'POST', url: `${base}/end-users`, headers: writer, payload: { email: 'buyer@example.com' } });
    expect(customer.statusCode).toBeLessThan(300);
    const endUserId = ((customer.json().data as { endUser?: { id: string }; id?: string }).endUser?.id ?? (customer.json().data as { id: string }).id);

    const one = await app.inject({ method: 'POST', url: `${base}/licenses`, headers: writer, payload: { endUserId, kind: 'PERPETUAL' } });
    expect(one.statusCode).toBe(201);
    const batch = await app.inject({ method: 'POST', url: `${base}/licenses/batch`, headers: writer, payload: { endUserId, kind: 'PERPETUAL', count: 3 } });
    expect(batch.statusCode).toBe(201);

    const refused = await app.inject({ method: 'POST', url: `${base}/licenses`, headers: reader, payload: { endUserId, kind: 'PERPETUAL' } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('OPERATOR_SCOPE_INSUFFICIENT');
    const listed = await app.inject({ method: 'GET', url: `${base}/licenses`, headers: reader });
    expect((listed.json().data as { page: { total: number } }).page.total).toBe(4);

    const licenseId = (one.json().data as { license: { id: string } }).license.id;
    expect((await app.inject({ method: 'DELETE', url: `${base}/licenses/${licenseId}`, headers: writer })).statusCode).toBe(200);
  });
});
