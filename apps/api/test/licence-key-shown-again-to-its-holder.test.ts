/**
 * GET /users/me/licenses/:licenseId/key: a holder who lost their key reads it
 * back. The key keeps working and every computer stays activated.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { licensesService } from '../src/modules/licenses/licenses.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser, orgApp, type OrgApp } from './organization-fixtures.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

async function bought(o: OrgApp, holderId: string): Promise<{ id: string; key: string }> {
  const application = await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } });
  const holder = await prisma.endUser.findUniqueOrThrow({ where: { id: holderId } });
  const issued = await licensesService.issue({ application, endUser: holder, kind: 'SEATS', seatsAllowed: 2 });
  return { id: issued.license.id, key: issued.rawKey };
}

const verify = (o: OrgApp, key: string, machineFingerprint: string) =>
  app
    .inject({
      method: 'POST',
      url: '/api/v1/licenses/verify',
      headers: { authorization: `Bearer ${o.key}` },
      payload: { key, machineFingerprint },
    })
    .then((r) => r.json().data as { ok: boolean; reason?: string });

const readKey = (o: OrgApp, user: { access: string }, licenseId: string) =>
  app.inject({ method: 'GET', url: `/api/v1/users/me/licenses/${licenseId}/key`, headers: as(o, user) });
const replaceKey = (o: OrgApp, user: { access: string }, licenseId: string) =>
  app.inject({ method: 'POST', url: `/api/v1/users/me/licenses/${licenseId}/key`, headers: as(o, user) });

describe('GET /users/me/licenses/:licenseId/key', () => {
  it('returns the same key, and the computer activated with it keeps its seat', async () => {
    const o = await orgApp(app, `show-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const license = await bought(o, buyer.id);
    expect((await verify(o, license.key, 'fp-studio-0123456789')).ok).toBe(true);

    const res = await readKey(o, buyer, license.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const data = res.json().data as { key: string; activationsReset: number; license: Record<string, unknown> };
    expect(data.key).toBe(license.key);
    expect(data.activationsReset).toBe(0);
    expect(data.license).not.toHaveProperty('keyHash');

    expect(await prisma.licenseActivation.count({ where: { licenseId: license.id, releasedAt: null } })).toBe(1);
    expect((await verify(o, license.key, 'fp-studio-0123456789')).ok).toBe(true);
  });

  it('follows the key when it is replaced, and never stores it readable', async () => {
    const o = await orgApp(app, `show-r-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const license = await bought(o, buyer.id);
    const replaced = (await replaceKey(o, buyer, license.id)).json().data as { key: string };
    expect(replaced.key).not.toBe(license.key);
    expect(((await readKey(o, buyer, license.id)).json().data as { key: string }).key).toBe(replaced.key);

    const copy = await prisma.licenseKeyCopy.findUniqueOrThrow({ where: { licenseId: license.id } });
    expect(copy.ciphertext).not.toContain(replaced.key);
    const listed = await app.inject({ method: 'GET', url: '/api/v1/users/me/licenses/', headers: as(o, buyer) });
    expect(listed.body).not.toContain(replaced.key);
    expect(listed.body).not.toContain('ciphertext');
  });

  it("answers 404 for someone else's licence", async () => {
    const o = await orgApp(app, `show-o-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const stranger = await endUser(app, o, 'stranger@example.com');
    const license = await bought(o, buyer.id);
    const res = await readKey(o, stranger, license.id);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(license.key);
  });

  it('says to replace the key when no copy was kept, and refuses a revoked licence', async () => {
    const o = await orgApp(app, `show-n-${Date.now().toString(36)}`, { billing: true });
    const buyer = await endUser(app, o, 'buyer@example.com');
    const old = await bought(o, buyer.id);
    await prisma.licenseKeyCopy.delete({ where: { licenseId: old.id } });
    const missing = await readKey(o, buyer, old.id);
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error.code).toBe('LICENSE_KEY_NOT_STORED');

    const revoked = await bought(o, buyer.id);
    await licensesService.revoke(o.applicationId, revoked.id);
    expect((await readKey(o, buyer, revoked.id)).json().error.code).toBe('LICENSE_REVOKED');
  });
});
