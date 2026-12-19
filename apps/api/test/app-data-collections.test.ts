/**
 * Operator collection definitions: the off switch, the schema rules that keep
 * an operator's JSON Schema safe to compile and run, preset and scope pairs,
 * indexed fields, the collection limit, and deleting.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { orgApp, type OrgApp } from './organization-fixtures.js';
import { NOTE_SCHEMA, dataWorld, defineCollection, documents, server } from './app-data-fixtures.js';
import { countQueries } from './query-counter.js';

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
const tag = () => `ac${++n}${Math.random().toString(36).slice(2, 6)}`;
const settings = (w: OrgApp) =>
  app.inject({
    method: 'GET',
    url: `/api/v1/tenant/applications/${w.applicationId}/app-data`,
    headers: { authorization: `Bearer ${w.operatorToken}` },
  });

function nested(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < depth; i++) node = { type: 'object', properties: { a: node } };
  return node;
}

describe('app data settings', () => {
  it('is off for a new Application', async () => {
    const w = await orgApp(app, tag());
    const res = await settings(w);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toEqual({ enabled: false, collections: [] });
  });
});

describe('collection schemas', () => {
  const refused: Array<[string, Record<string, unknown>]> = [
    ['a remote $ref', { type: 'object', properties: { a: { $ref: 'https://example.com/schema.json' } } }],
    ['a relative $ref to another document', { type: 'object', properties: { a: { $ref: 'other.json#/x' } } }],
    ['$id', { $id: 'https://example.com/s', type: 'object' }],
    ['pattern', { type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } }],
    ['patternProperties', { type: 'object', patternProperties: { '^x': { type: 'string' } } }],
    ['an unknown keyword', { type: 'object', propertees: {} }],
    ['a root that is not an object', { type: 'array' }],
    ['nesting past 32 levels', nested(20)],
    ['more than 32 KB', { type: 'object', description: 'x'.repeat(33 * 1024) }],
  ];

  for (const [what, jsonSchema] of refused) {
    it(`refuses ${what}`, async () => {
      const w = await orgApp(app, tag());
      const res = await defineCollection(app, w, { key: 'notes', ownerScope: 'user', accessPreset: 'private', jsonSchema });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe('APP_DATA_SCHEMA_INVALID');
    });
  }

  it('accepts a $ref inside the schema, and properties named like keywords', async () => {
    const w = await orgApp(app, tag());
    const res = await defineCollection(app, w, {
      key: 'notes',
      ownerScope: 'user',
      accessPreset: 'private',
      jsonSchema: {
        type: 'object',
        $defs: { name: { type: 'string', maxLength: 10 } },
        properties: {
          name: { $ref: '#/$defs/name' },
          at: { type: 'string', format: 'date-time' },
          pattern: { type: 'string' },
          patternProperties: { type: 'object' },
        },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('refuses an indexed field the schema does not declare at the root', async () => {
    const w = await orgApp(app, tag());
    const res = await defineCollection(app, w, {
      key: 'notes',
      ownerScope: 'user',
      accessPreset: 'private',
      indexedFields: ['missing'],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('APP_DATA_SCHEMA_INVALID');
  });
});

describe('schema cost', () => {
  const branchingRefs = (levels: number) => {
    const $defs: Record<string, unknown> = { [`d${levels}`]: { type: 'string' } };
    for (let i = 0; i < levels; i++) $defs[`d${i}`] = { anyOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }] };
    return { type: 'object', properties: { x: { $ref: '#/$defs/d0' } }, $defs };
  };
  const wideAnyOf = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: { anyOf: [...Array.from({ length: 800 }, (_, i) => ({ type: 'object', required: [`k${i}`] })), {}] },
      },
    },
  };
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['a $ref chain that branches at every step', branchingRefs(24), { x: 1 }],
    ['a wide anyOf applied to every array item', wideAnyOf, { items: Array.from({ length: 20_000 }, () => ({})) }],
  ];

  for (const [what, jsonSchema, data] of cases) {
    it(`stops checking a document against ${what}`, async () => {
      const w = await dataWorld(app, tag());
      const def = await defineCollection(app, w, { key: 'notes', ownerScope: 'application', accessPreset: 'server_only', jsonSchema });
      expect(def.statusCode, def.body).toBe(201);
      const started = Date.now();
      const res = await documents(app, 'notes').create(server(w), { data });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error.code).toBe('APP_DATA_VALIDATION_TIMEOUT');
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  }
});

describe('collection definitions', () => {
  it('pairs private with user ownership and organization with organization ownership', async () => {
    const w = await orgApp(app, tag());
    for (const [ownerScope, accessPreset] of [
      ['organization', 'private'],
      ['application', 'private'],
      ['user', 'organization'],
      ['application', 'organization'],
    ]) {
      const res = await defineCollection(app, w, { key: 'notes', ownerScope, accessPreset });
      expect(res.statusCode, `${ownerScope}/${accessPreset}`).toBe(400);
      expect(res.json().error.code).toBe('APP_DATA_PRESET_SCOPE_MISMATCH');
    }
  });

  it('creates, lists, changes and refuses a second collection with the same key', async () => {
    const w = await orgApp(app, tag());
    const made = await defineCollection(app, w, { key: 'notes', ownerScope: 'user', accessPreset: 'private' });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json().data).toMatchObject({ key: 'notes', ownerScope: 'user', accessPreset: 'private', jsonSchema: NOTE_SCHEMA });

    const again = await defineCollection(app, w, { key: 'notes', ownerScope: 'user', accessPreset: 'private' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('APP_DATA_COLLECTION_KEY_TAKEN');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/app-data/collections/notes`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
      payload: { accessPreset: 'public_read', indexedFields: ['status'] },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().data).toMatchObject({ accessPreset: 'public_read', indexedFields: ['status'] });

    const ownerScopeChange = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${w.applicationId}/app-data/collections/notes`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
      payload: { ownerScope: 'application' },
    });
    expect(ownerScopeChange.statusCode).toBe(400);

    expect((await settings(w)).json().data.collections.map((c: { key: string }) => c.key)).toEqual(['notes']);
  });

  it('stops at maxAppDataCollections', async () => {
    const w = await orgApp(app, tag());
    const tenantId = (await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } })).tenantId;
    await prisma.tenant.update({ where: { id: tenantId }, data: { limits: { maxAppDataCollections: 1 } } });
    expect((await defineCollection(app, w, { key: 'one', ownerScope: 'user', accessPreset: 'private' })).statusCode).toBe(201);
    const two = await defineCollection(app, w, { key: 'two', ownerScope: 'user', accessPreset: 'private' });
    expect(two.statusCode).toBe(403);
    expect(two.json().error.code).toBe('APP_DATA_COLLECTION_QUOTA_EXCEEDED');
  });

  it('stops creating documents at maxAppDataDocuments and still changes existing ones', async () => {
    const w = await dataWorld(app, tag());
    await prisma.tenant.update({
      where: { id: (await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } })).tenantId },
      data: { limits: { maxAppDataDocuments: 1 } },
    });
    await defineCollection(app, w, { key: 'notes', ownerScope: 'application', accessPreset: 'server_only' });
    const notes = documents(app, 'notes');
    const first = await notes.create(server(w), { data: { title: 'one' } });
    expect(first.statusCode).toBe(201);
    const second = await notes.create(server(w), { data: { title: 'two' } });
    expect(second.statusCode).toBe(403);
    expect(second.json().error.code).toBe('APP_DATA_DOCUMENT_QUOTA_EXCEEDED');
    const edit = await notes.replace(server(w), first.json().data.id, { data: { title: 'one, edited' }, version: 1 });
    expect(edit.statusCode).toBe(200);
  });

  it('does not recount documents on every create while the Application is far below its ceiling', async () => {
    const w = await dataWorld(app, tag());
    await prisma.tenant.update({
      where: { id: (await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } })).tenantId },
      data: { limits: { maxAppDataDocuments: 1_000_000 } },
    });
    await defineCollection(app, w, { key: 'notes', ownerScope: 'application', accessPreset: 'server_only' });
    const notes = documents(app, 'notes');
    const counts = (queries: string[]) => queries.filter((q) => /COUNT\(/i.test(q) && q.includes('"app_data_documents"'));

    const first = await countQueries(() => notes.create(server(w), { data: { title: 'one' } }));
    const second = await countQueries(() => notes.create(server(w), { data: { title: 'two' } }));
    expect(counts(first.queries), first.queries.join('\n')).toHaveLength(1);
    expect(counts(second.queries), second.queries.join('\n')).toHaveLength(0);
  });

  it('deletes a collection only once it is empty', async () => {
    const w = await dataWorld(app, tag());
    await defineCollection(app, w, { key: 'notes', ownerScope: 'application', accessPreset: 'server_only' });
    const doc = await documents(app, 'notes').create(server(w), { data: { title: 'keep me' } });
    const url = `/api/v1/tenant/applications/${w.applicationId}/app-data/collections/notes`;
    const headers = { authorization: `Bearer ${w.operatorToken}` };

    const refused = await app.inject({ method: 'DELETE', url, headers });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('APP_DATA_COLLECTION_NOT_EMPTY');

    await documents(app, 'notes').remove(server(w), doc.json().data.id);
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
    expect((await settings(w)).json().data.collections).toEqual([]);
  });
});
