/**
 * A write that names a version the document has moved past is refused, so of
 * many writers racing from the same read exactly one wins.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { dataWorld, defineCollection, documents, server } from './app-data-fixtures.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

const WRITERS = 8;

async function oneDocument(tag: string) {
  const w = await dataWorld(app, tag);
  const res = await defineCollection(app, w, { key: 'notes', ownerScope: 'application', accessPreset: 'server_only' });
  expect(res.statusCode, res.body).toBe(201);
  const made = await documents(app, 'notes').create(server(w), { data: { title: 'start' } });
  return { w, id: (made.json().data as { id: string }).id };
}

describe('document versions', () => {
  it(`lets exactly one of ${WRITERS} concurrent writers from version 1 win`, async () => {
    const { w, id } = await oneDocument(`sv${Date.now().toString(36)}`);
    const notes = documents(app, 'notes');

    const results = await Promise.all(
      Array.from({ length: WRITERS }, (_, i) => notes.replace(server(w), id, { data: { title: `writer ${i}` }, version: 1 })),
    );

    const winners = results.filter((r) => r.statusCode === 200);
    const losers = results.filter((r) => r.statusCode === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(WRITERS - 1);
    for (const loser of losers) {
      expect(loser.json().error.code).toBe('APP_DATA_VERSION_CONFLICT');
      expect(loser.json().error.details.currentVersion).toBe(2);
    }
    const stored = (await notes.get(server(w), id)).json().data;
    expect(stored.version).toBe(2);
    expect(stored.data).toEqual(winners[0]!.json().data.data);
  });

  it('refuses a stale delete and keeps the document', async () => {
    const { w, id } = await oneDocument(`sd${Date.now().toString(36)}`);
    const notes = documents(app, 'notes');
    expect((await notes.replace(server(w), id, { data: { title: 'v2' }, version: 1 })).statusCode).toBe(200);

    const stale = await notes.remove(server(w), id, '?version=1');
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('APP_DATA_VERSION_CONFLICT');
    expect((await notes.get(server(w), id)).statusCode).toBe(200);

    expect((await notes.remove(server(w), id, '?version=2')).statusCode).toBe(200);
    expect((await notes.get(server(w), id)).statusCode).toBe(404);
  });
});
