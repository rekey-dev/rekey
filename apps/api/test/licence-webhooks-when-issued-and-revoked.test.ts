/**
 * Issuing and revoking a licence each announce themselves once, a batch
 * announces itself once for all its keys, and no payload carries a key.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

async function world(slug: string): Promise<{ applicationId: string; headers: { authorization: string }; endUserId: string }> {
  const session = await app
    .inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    })
    .then((r) => r.json().data as { accessToken: string });
  const headers = { authorization: `Bearer ${session.accessToken}` };
  const application = await app
    .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers, payload: { name: `App ${slug}`, slug, enableBilling: true } })
    .then((r) => r.json().data as { id: string });
  const endUser = await app
    .inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${application.id}/end-users`,
      headers,
      payload: { email: `buyer-${slug}@example.com` },
    })
    .then((r) => r.json().data as { id: string });
  const endpoint = await app.inject({
    method: 'POST',
    url: `/api/v1/tenant/applications/${application.id}/webhooks`,
    headers,
    payload: { url: 'https://hooks.example.com/rekey', events: ['*'] },
  });
  expect(endpoint.statusCode).toBe(201);
  return { applicationId: application.id, headers, endUserId: endUser.id };
}

async function events(applicationId: string): Promise<Array<{ type: string; data: Record<string, unknown> }>> {
  const rows = await prisma.webhookDelivery.findMany({
    where: { applicationId, eventType: { startsWith: 'license.' } },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => ({ type: r.eventType, data: (r.payload as { data: Record<string, unknown> }).data }));
}

describe('licence webhooks', () => {
  it('announces a change to a licence with the fields that changed', async () => {
    const w = await world('lwh-upd');
    const base = `/api/v1/tenant/applications/${w.applicationId}/licenses`;
    const issued = await app.inject({ method: 'POST', url: base, headers: w.headers, payload: { endUserId: w.endUserId, kind: 'SEATS', seatsAllowed: 1 } });
    const { license } = issued.json().data as { license: { id: string } };
    await app.inject({ method: 'PATCH', url: `${base}/${license.id}`, headers: w.headers, payload: { seatsAllowed: 3 } });

    const seen = await events(w.applicationId);
    expect(seen.map((e) => e.type)).toEqual(['license.issued', 'license.updated']);
    expect(seen[1]!.data).toMatchObject({ changed: ['seatsAllowed'], license: { id: license.id, seatsAllowed: 3 } });
  });

  it('announces one licence issued by hand and its revocation, without the key', async () => {
    const w = await world('lwh-one');
    const base = `/api/v1/tenant/applications/${w.applicationId}/licenses`;
    const issued = await app.inject({ method: 'POST', url: base, headers: w.headers, payload: { endUserId: w.endUserId, kind: 'PERPETUAL' } });
    expect(issued.statusCode).toBe(201);
    const { license, rawKey } = issued.json().data as { license: { id: string }; rawKey: string };

    const revoked = await app.inject({ method: 'DELETE', url: `${base}/${license.id}`, headers: w.headers });
    expect(revoked.statusCode).toBe(200);
    // Revoking twice says nothing the second time.
    await app.inject({ method: 'DELETE', url: `${base}/${license.id}`, headers: w.headers });

    const seen = await events(w.applicationId);
    expect(seen.map((e) => e.type)).toEqual(['license.issued', 'license.revoked']);
    expect(seen[0]!.data).toMatchObject({ source: 'operator', license: { id: license.id, endUserId: w.endUserId, kind: 'PERPETUAL', status: 'ACTIVE' } });
    expect(seen[1]!.data).toMatchObject({ reason: 'operator', license: { id: license.id, status: 'REVOKED' } });
    expect(JSON.stringify(seen)).not.toContain(rawKey);
  });

  it('announces a batch once, and its revocation once', async () => {
    const w = await world('lwh-batch');
    const base = `/api/v1/tenant/applications/${w.applicationId}/licenses/batch`;
    const issued = await app.inject({
      method: 'POST',
      url: base,
      headers: w.headers,
      payload: { endUserId: w.endUserId, kind: 'PERPETUAL', count: 3, label: 'Reseller order' },
    });
    expect(issued.statusCode).toBe(201);
    const { batchId, licenses } = issued.json().data as { batchId: string; licenses: Array<{ license: { id: string }; rawKey: string }> };
    await app.inject({ method: 'POST', url: `${base}/${batchId}/revoke`, headers: w.headers });
    await app.inject({ method: 'POST', url: `${base}/${batchId}/revoke`, headers: w.headers });

    const seen = await events(w.applicationId);
    expect(seen.map((e) => e.type)).toEqual(['license.batch_issued', 'license.batch_revoked']);
    expect(seen[0]!.data).toMatchObject({ batch: { id: batchId, label: 'Reseller order', count: 3 } });
    expect((seen[0]!.data.licenseIds as string[]).sort()).toEqual(licenses.map((l) => l.license.id).sort());
    expect(seen[1]!.data).toEqual({ batch: { id: batchId }, revoked: 3 });
    for (const l of licenses) expect(JSON.stringify(seen)).not.toContain(l.rawKey);
  });
});
