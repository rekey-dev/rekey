/**
 * POST /users/me/licenses/:licenseId/key: a customer gets a new key for a
 * licence of theirs, shown once. A licence a purchase provisions is stored
 * hash-only and its first key reaches nobody, so this is the only way its
 * buyer ever holds a key. The previous key and its machines stop working.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { licensesService } from '../src/modules/licenses/licenses.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser, member, orgApp, type OrgApp } from './organization-fixtures.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

/** A licence as checkout provisions it: issued in code, its raw key dropped. */
async function provisioned(o: OrgApp, holderId: string, organizationId?: string): Promise<{ id: string; firstKey: string }> {
  const application = await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } });
  const holder = await prisma.endUser.findUniqueOrThrow({ where: { id: holderId } });
  const issued = await licensesService.issue({
    application,
    endUser: holder,
    kind: 'SEATS',
    seatsAllowed: 2,
    ...(organizationId !== undefined && { organizationId }),
  });
  return { id: issued.license.id, firstKey: issued.rawKey };
}

const verify = (o: OrgApp, key: string, machineFingerprint = 'fp-studio-0123456789') =>
  app
    .inject({
      method: 'POST',
      url: '/api/v1/licenses/verify',
      headers: { authorization: `Bearer ${o.key}` },
      payload: { key, machineFingerprint },
    })
    .then((r) => r.json().data as { ok: boolean; reason?: string });

const newKey = (o: OrgApp, user: { access: string }, licenseId: string) =>
  app.inject({ method: 'POST', url: `/api/v1/users/me/licenses/${licenseId}/key`, headers: as(o, user) });

describe('POST /users/me/licenses/:licenseId/key', () => {
  it('hands the holder a working key once, and ends the previous key and its machines', async () => {
    const o = await orgApp(app, `key-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const license = await provisioned(o, buyer.id);
    expect((await verify(o, license.firstKey)).ok).toBe(true);

    const res = await newKey(o, buyer, license.id);
    expect(res.statusCode, res.body).toBe(200);
    const data = res.json().data as { license: Record<string, unknown>; key: string; activationsReset: number };
    expect(data.activationsReset).toBe(1);
    expect(data.license).toMatchObject({ id: license.id, keyPrefix: data.key.slice(0, String(data.license.keyPrefix).length) });
    expect(data.license).not.toHaveProperty('metadata');
    expect(data.license).not.toHaveProperty('keyHash');

    expect((await verify(o, data.key)).ok).toBe(true);
    expect(await verify(o, license.firstKey)).toMatchObject({ ok: false, reason: 'unknown' });

    const listed = await app.inject({ method: 'GET', url: '/api/v1/users/me/licenses/', headers: as(o, buyer) });
    expect(listed.body).not.toContain(data.key);
    const [event] = await waitForSecurityEvents({ type: 'license.key_replaced_by_holder', actorId: buyer.id });
    expect(event!.metadata).toMatchObject({ licenseId: license.id, activationsReset: 1 });
    expect(JSON.stringify(event!.metadata)).not.toContain(data.key);
  });

  it("answers 404 for another customer's licence, and leaves its key alone", async () => {
    const o = await orgApp(app, `key-other-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const stranger = await endUser(app, o, 'stranger@example.com');
    const license = await provisioned(o, buyer.id);

    const res = await newKey(o, stranger, license.id);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('LICENSE_NOT_FOUND');
    expect((await verify(o, license.firstKey)).ok).toBe(true);
  });

  it('needs the OWNER or ADMIN tier for a licence pooled to an organization', async () => {
    const o = await orgApp(app, `key-org-${Date.now().toString(36)}`, { billing: true });
    const teammate = await member(app, o, 'teammate@example.com');
    const license = await provisioned(o, o.owner.id, o.organizationId);

    const refused = await newKey(o, teammate, license.id);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('ORGANIZATION_ROLE_INSUFFICIENT');
    const allowed = await newKey(o, o.owner, license.id);
    expect(allowed.statusCode, allowed.body).toBe(200);
  });

  it('gives a revoked licence no new key', async () => {
    const o = await orgApp(app, `key-revoked-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const license = await provisioned(o, buyer.id);
    await licensesService.revoke(o.applicationId, license.id);

    const res = await newKey(o, buyer, license.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('LICENSE_REVOKED');
  });
});
