/**
 * Export and erasure of one person who holds everything 3.0 added: a licence
 * imported from Lemon Squeezy with an activation, the import row naming their
 * address, and app data documents of their own beside their team's.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashLicenseKey, importedLicenseKeyPrefix } from '../src/lib/license-keys.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { orgApp } from './organization-fixtures.js';
import { defineCollection, documents, mintKey, server } from './app-data-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const IMPORTED_KEY = '6f2b1c9e-4d8a-4f3b-9a71-2c5e8d0b7a14';

describe('erasing a licence holder who keeps app data', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function holder(tag: string) {
    const w = await orgApp(app, tag, { billing: true });
    const on = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.applicationId}/app-data`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    expect((await defineCollection(app, w, { key: 'notes', ownerScope: 'user', accessPreset: 'private' })).statusCode).toBe(201);
    expect(
      (await defineCollection(app, w, { key: 'team_notes', ownerScope: 'organization', accessPreset: 'organization' })).statusCode,
    ).toBe(201);
    const asServer = server({ dataKey: await mintKey(app, w, ['data:write']) });
    const own = await documents(app, 'notes').create(asServer, { ownerId: w.owner.id, data: { title: 'my home address' } });
    expect(own.statusCode, own.body).toBe(201);
    const team = await documents(app, 'team_notes').create(asServer, { ownerId: w.organizationId, data: { title: 'team plan' } });
    expect(team.statusCode, team.body).toBe(201);

    const run = await prisma.lemonSqueezyImportRun.create({
      data: { applicationId: w.applicationId, status: 'applied', startedBy: 'test' },
    });
    const license = await prisma.license.create({
      data: {
        applicationId: w.applicationId,
        endUserId: w.owner.id,
        kind: 'PERPETUAL',
        keyHash: hashLicenseKey(IMPORTED_KEY),
        keyPrefix: importedLicenseKeyPrefix(IMPORTED_KEY),
        metadata: { importRunId: run.id, lemonSqueezy: { licenseKeyId: 7, customerName: 'Ada Buyer' } },
      },
    });
    await prisma.licenseActivation.create({
      data: { applicationId: w.applicationId, licenseId: license.id, machineFingerprint: 'ls-instance-1', label: "Ada's laptop" },
    });
    await prisma.lemonSqueezyImportItem.create({
      data: {
        runId: run.id,
        applicationId: w.applicationId,
        externalId: '7',
        keyHash: hashLicenseKey(IMPORTED_KEY),
        keyPrefix: importedLicenseKeyPrefix(IMPORTED_KEY),
        email: w.owner.email,
        outcome: 'create',
        endUserId: w.owner.id,
        licenseId: license.id,
      },
    });
    return { w, licenseId: license.id, ownId: own.json().data.id as string, teamId: team.json().data.id as string };
  }

  it("exports the person's own documents and not their team's", async () => {
    const { w, ownId } = await holder('erase-export');
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/end-users/${w.owner.id}/export`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const doc = res.json() as { appDataDocuments: Array<Record<string, unknown>>; licenses: Array<{ metadata: unknown }> };
    expect(doc.appDataDocuments).toEqual([
      expect.objectContaining({ id: ownId, collection: 'notes', data: { title: 'my home address' }, version: 1 }),
    ]);
    expect(doc.licenses[0]!.metadata).toMatchObject({ lemonSqueezy: { customerName: 'Ada Buyer' } });
  });

  it("says when the export stopped at the document cap, and never adds another person's documents", async () => {
    const { w } = await holder('erase-export-cap');
    const notes = await prisma.appDataCollection.findFirstOrThrow({ where: { applicationId: w.applicationId, key: 'notes' } });
    const someoneElse = await prisma.endUser.create({
      data: { applicationId: w.applicationId, email: 'someone-else@example.com', emailVerified: true, role: 'user' },
    });
    await prisma.appDataDocument.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({
        applicationId: w.applicationId,
        collectionId: notes.id,
        endUserId: w.owner.id,
        data: { title: `note ${i}` },
      })),
    });
    // Newest, so the cap cannot be what keeps it out.
    await prisma.appDataDocument.create({
      data: { applicationId: w.applicationId, collectionId: notes.id, endUserId: someoneElse.id, data: { title: 'not theirs' } },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/end-users/${w.owner.id}/export`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const doc = res.json() as { appDataDocuments: Array<{ data: unknown }>; notes: string[] };
    expect(doc.appDataDocuments).toHaveLength(1000);
    expect(res.body).not.toContain('not theirs');
    expect(doc.notes.some((n) => n.startsWith('appDataDocuments hit the 1000-document cap'))).toBe(true);
  });

  it('leaves no name, address, machine label or document of theirs, and keeps the licence row and the team document', async () => {
    const { w, licenseId, teamId } = await holder('erase-all');
    const erased = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/end-users/${w.owner.id}?erasure=true`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
    });
    expect(erased.statusCode, erased.body).toBe(200);

    expect(await prisma.appDataDocument.findMany({ where: { applicationId: w.applicationId }, select: { id: true } })).toEqual([
      { id: teamId },
    ]);
    const license = await prisma.license.findUniqueOrThrow({ where: { id: licenseId }, include: { activations: true } });
    expect(license.metadata).toEqual({});
    expect(license.activations).toHaveLength(1);
    expect(license.activations[0]).toMatchObject({ label: null, machineFingerprint: `erased:${license.activations[0]!.id}` });
    expect(license.activations[0]!.releasedAt).not.toBeNull();
    expect(await prisma.lemonSqueezyImportItem.findMany({ where: { applicationId: w.applicationId }, select: { email: true } })).toEqual([
      { email: null },
    ]);

    const validate = await app.inject({
      method: 'POST',
      url: `/api/v1/lemon-squeezy/app-erase-all/v1/licenses/validate`,
      payload: { license_key: IMPORTED_KEY },
    });
    expect(validate.statusCode, validate.body).toBe(200);
    expect(validate.json().meta).toMatchObject({ customer_email: '', customer_name: '' });
    expect(validate.body).not.toContain(w.owner.email);
    expect(validate.body).not.toContain('Ada');
  });
});
