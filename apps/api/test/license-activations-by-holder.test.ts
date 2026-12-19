/**
 * The operator read behind a customer's "computers using a licence": every
 * machine holding a seat on any licence that one end-user holds, in one page.
 * Released seats, other customers' machines and other workspaces stay out.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { endUser, orgApp, type OrgApp } from './organization-fixtures.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

async function seatsLicense(o: OrgApp, holderId: string): Promise<{ id: string; rawKey: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/tenant/applications/${o.applicationId}/licenses`,
    headers: { authorization: `Bearer ${o.operatorToken}` },
    payload: { endUserId: holderId, kind: 'SEATS', seatsAllowed: 3 },
  });
  expect(res.statusCode, res.body).toBe(201);
  const data = res.json().data as { license: { id: string }; rawKey: string };
  return { id: data.license.id, rawKey: data.rawKey };
}

async function activate(o: OrgApp, rawKey: string, machineFingerprint: string, label: string): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/licenses/verify',
    headers: { authorization: `Bearer ${o.key}` },
    payload: { key: rawKey, machineFingerprint, label },
  });
  expect(res.json().data.ok, res.body).toBe(true);
}

function seatsOf(o: OrgApp, euid: string, token = o.operatorToken) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/tenant/applications/${o.applicationId}/end-users/${euid}/license-activations`,
    headers: { authorization: `Bearer ${token}` },
  });
}

describe("GET /tenant/applications/:id/end-users/:euid/license-activations", () => {
  it("lists the seats held on every licence of that customer, and nobody else's", async () => {
    const o = await orgApp(app, `seats-${Date.now().toString(36)}`, { billing: true });
    const noah = await endUser(app, o, 'noah@example.com');
    const other = await endUser(app, o, 'other@example.com');
    const first = await seatsLicense(o, noah.id);
    const second = await seatsLicense(o, noah.id);
    const others = await seatsLicense(o, other.id);
    await activate(o, first.rawKey, 'fp-studio-0123456789', 'Studio PC');
    await activate(o, first.rawKey, 'fp-old-01234567890', 'Old laptop');
    await activate(o, second.rawKey, 'fp-macbook-012345678', 'MacBook Air');
    await activate(o, others.rawKey, 'fp-other-0123456789', 'Not Noah');

    const before = await seatsOf(o, noah.id);
    expect(before.statusCode, before.body).toBe(200);
    expect((before.json().data.items as Array<{ label: string }>).map((a) => a.label).sort()).toEqual([
      'MacBook Air',
      'Old laptop',
      'Studio PC',
    ]);

    const old = (before.json().data.items as Array<{ id: string; label: string; licenseId: string }>).find(
      (a) => a.label === 'Old laptop',
    )!;
    expect(old.licenseId).toBe(first.id);
    const released = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${o.applicationId}/licenses/${first.id}/activations/${old.id}/release`,
      headers: { authorization: `Bearer ${o.operatorToken}` },
    });
    expect(released.statusCode).toBe(200);

    const after = await seatsOf(o, noah.id);
    const data = after.json().data as { items: Array<{ label: string; releasedAt: string | null }>; page: { total: number } };
    expect(data.page.total).toBe(2);
    expect(data.items.map((a) => a.label).sort()).toEqual(['MacBook Air', 'Studio PC']);
    expect(data.items.every((a) => a.releasedAt === null)).toBe(true);
  });

  it('answers 404 for a customer of another product, and for another workspace', async () => {
    const tag = Date.now().toString(36);
    const mine = await orgApp(app, `seats-a-${tag}`, { billing: true });
    const theirs = await orgApp(app, `seats-b-${tag}`, { billing: true });
    const stranger = await endUser(app, theirs, 'stranger@example.com');
    const holder = await endUser(app, mine, 'holder@example.com');

    const foreignCustomer = await seatsOf(mine, stranger.id);
    expect(foreignCustomer.statusCode).toBe(404);
    expect(foreignCustomer.json().error.code).toBe('END_USER_NOT_FOUND');

    const foreignOperator = await seatsOf(mine, holder.id, theirs.operatorToken);
    expect(foreignOperator.statusCode).toBe(404);
  });

  it("answers a customer of the workspace's other product exactly as one that does not exist", async () => {
    const tag = Date.now().toString(36);
    const mine = await orgApp(app, `seats-c-${tag}`, { billing: true });
    const sibling = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${mine.operatorToken}` },
      payload: { name: 'Sibling', slug: `sibling-${tag}`, enableBilling: true },
    });
    const siblingId = (sibling.json().data as { id: string }).id;
    const siblingKey = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${siblingId}/api-keys`,
      headers: { authorization: `Bearer ${mine.operatorToken}` },
      payload: { name: 'k', mode: 'live' },
    });
    const neighbour = await endUser(app, { key: (siblingKey.json().data as { rawKey: string }).rawKey }, 'neighbour@example.com');

    const crossProduct = await seatsOf(mine, neighbour.id);
    const missing = await seatsOf(mine, 'no-such-customer');
    expect(crossProduct.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    const shape = (body: string, id: string) => body.replaceAll(id, '<id>').replace(/"requestId":"[^"]*"/, '');
    expect(shape(crossProduct.body, neighbour.id)).toBe(shape(missing.body, 'no-such-customer'));
  });

  it('carries the same activation fields as the per-licence list, and no key material', async () => {
    const o = await orgApp(app, `seats-d-${Date.now().toString(36)}`, { billing: true });
    const holder = await endUser(app, o, 'fields@example.com');
    const licence = await seatsLicense(o, holder.id);
    await activate(o, licence.rawKey, 'fp-fields-0123456789', 'Desk');

    const mine = (await seatsOf(o, holder.id)).json().data.items[0] as Record<string, unknown>;
    const perLicence = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/tenant/applications/${o.applicationId}/licenses/${licence.id}/activations`,
        headers: { authorization: `Bearer ${o.operatorToken}` },
      })
    ).json().data.items[0] as Record<string, unknown>;
    expect(Object.keys(mine).sort()).toEqual(Object.keys(perLicence).sort());
    expect(JSON.stringify(mine)).not.toContain(licence.rawKey);
  });
});
