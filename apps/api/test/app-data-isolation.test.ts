/**
 * App data across Applications and identities: a token, key or collection key
 * from one Application reaches nothing in another; query parameters cannot
 * widen an end-user's reach; a banned end-user is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser } from './organization-fixtures.js';
import { browser, dataWorld, defineCollection, documents, server, type DataWorld } from './app-data-fixtures.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

let n = 0;
const tag = () => `iso${++n}${Math.random().toString(36).slice(2, 6)}`;
const notes = () => documents(app, 'notes');

async function world(key: string, body: Record<string, unknown>): Promise<DataWorld> {
  const w = await dataWorld(app, tag());
  const res = await defineCollection(app, w, { key, ...body });
  expect(res.statusCode, res.body).toBe(201);
  return w;
}

describe('between Applications', () => {
  it('serves nothing of one Application to the keys and tokens of another', async () => {
    const x = await world('notes', { ownerScope: 'user', accessPreset: 'public_read' });
    const y = await world('other', { ownerScope: 'user', accessPreset: 'public_read' });
    const doc = (await notes().create(browser(x, x.owner), { data: { title: 'x only' } })).json().data as { id: string };

    const unknownKey = await notes().list(server(y));
    expect(unknownKey.statusCode).toBe(404);
    expect(unknownKey.json().error.code).toBe('APP_DATA_COLLECTION_NOT_FOUND');

    for (const headers of [browser(y, x.owner), as({ key: y.dataKey }, x.owner)]) {
      const res = await notes().get(headers, doc.id);
      expect(res.statusCode, res.body).toBe(401);
    }

    const yDoc = await documents(app, 'other').get(server(y), doc.id);
    expect(yDoc.statusCode).toBe(404);
  });
});

describe('within an Application', () => {
  it('ignores an ownerId in the query and never lists another owner', async () => {
    const w = await world('notes', { ownerScope: 'user', accessPreset: 'private' });
    const other = await endUser(app, w, `other-${tag()}@example.com`);
    await notes().create(browser(w, w.owner), { data: { title: 'mine' } });

    const res = await notes().list(browser(w, other), `?ownerId=${w.owner.id}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.items).toEqual([]);
  });

  it('refuses a banned end-user', async () => {
    const w = await world('notes', { ownerScope: 'user', accessPreset: 'public_read' });
    const banned = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.applicationId}/end-users/${w.owner.id}/ban`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
      payload: { reason: 'abuse' },
    });
    expect(banned.statusCode, banned.body).toBe(200);
    const res = await notes().list(browser(w, w.owner));
    expect(res.statusCode).toBeGreaterThanOrEqual(401);
    expect(res.statusCode).toBeLessThan(404);
  });
});

describe('collection deletion', () => {
  it('refuses to delete a collection while a document is being created in it, and keeps the document', async () => {
    const w = await world('notes', { ownerScope: 'application', accessPreset: 'server_only' });
    const collection = await prisma.appDataCollection.findFirstOrThrow({ where: { applicationId: w.applicationId } });
    let release!: () => void;
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => (inserted = resolve));
    let docId = '';
    const creating = prisma.$transaction(
      async (tx) => {
        const doc = await tx.appDataDocument.create({
          data: { applicationId: w.applicationId, collectionId: collection.id, data: { title: 'in flight' } },
        });
        docId = doc.id;
        inserted();
        await new Promise<void>((resolve) => (release = resolve));
      },
      { timeout: 10_000 },
    );
    await insertedSignal;

    const deleting = app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/app-data/collections/notes`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await creating;

    const deleted = await deleting;
    expect(deleted.statusCode, deleted.body).toBe(409);
    expect(deleted.json().error.code).toBe('APP_DATA_COLLECTION_NOT_EMPTY');
    expect((await notes().get(server(w), docId)).statusCode).toBe(200);
  });
});
