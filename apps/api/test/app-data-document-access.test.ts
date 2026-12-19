/**
 * App data document access: what each caller reaches under each access preset,
 * owners taken from the token, the off switch, key scopes, validation, list
 * filters, and end-user erasure. Every assertion is on the wire.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser, member } from './organization-fixtures.js';
import {
  browser,
  dataWorld,
  defineCollection,
  documents,
  mintKey,
  server,
  switchTo,
  type DataWorld,
} from './app-data-fixtures.js';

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
const tag = () => `ad${++n}${Math.random().toString(36).slice(2, 6)}`;

async function withCollection(body: Record<string, unknown>): Promise<DataWorld> {
  const w = await dataWorld(app, tag());
  const res = await defineCollection(app, w, { key: 'notes', ...body });
  expect(res.statusCode, res.body).toBe(201);
  return w;
}

const notes = () => documents(app, 'notes');

describe('private preset', () => {
  it('lets an end-user reach only the documents it owns, with the owner taken from its token', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'private' });
    const other = await endUser(app, w, `other-${tag()}@example.com`);

    const created = await notes().create(browser(w, w.owner), { data: { title: 'mine' } });
    expect(created.statusCode, created.body).toBe(201);
    const doc = created.json().data as { id: string; ownerId: string; version: number };
    expect(doc.ownerId).toBe(w.owner.id);
    expect(doc.version).toBe(1);

    expect((await notes().get(browser(w, w.owner), doc.id)).statusCode).toBe(200);
    const ownList = await notes().list(browser(w, w.owner));
    expect(ownList.json().data.items.map((d: { id: string }) => d.id)).toEqual([doc.id]);

    const get = await notes().get(browser(w, other), doc.id);
    expect(get.statusCode).toBe(404);
    expect(get.json().error.code).toBe('APP_DATA_DOCUMENT_NOT_FOUND');
    const list = await notes().list(browser(w, other));
    expect(list.statusCode).toBe(200);
    expect(list.json().data.items).toEqual([]);
    const put = await notes().replace(browser(w, other), doc.id, { data: { title: 'stolen' }, version: 1 });
    expect(put.statusCode).toBe(404);
    const del = await notes().remove(browser(w, other), doc.id);
    expect(del.statusCode).toBe(404);

    const still = await notes().get(server(w), doc.id);
    expect(still.json().data).toMatchObject({ version: 1, data: { title: 'mine' } });
  });

  it('acts as the end-user when a secret key carries a user token', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'private' });
    const other = await endUser(app, w, `other-${tag()}@example.com`);
    const doc = (await notes().create(as({ key: w.dataKey }, w.owner), { data: { title: 'mine' } })).json().data as { id: string; ownerId: string };
    expect(doc.ownerId).toBe(w.owner.id);
    expect((await notes().get(as({ key: w.dataKey }, other), doc.id)).statusCode).toBe(404);
  });

  it('refuses an ownerId from an end-user, so nobody can plant a document on someone else', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'private' });
    const other = await endUser(app, w, `other-${tag()}@example.com`);
    const res = await notes().create(browser(w, w.owner), { data: { title: 'gift' }, ownerId: other.id });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('APP_DATA_OWNER_NOT_ALLOWED');
    expect(await prisma.appDataDocument.count()).toBe(0);
  });

  it('lets the server read every document and write on behalf of a named owner', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'private' });
    const missing = await notes().create(server(w), { data: { title: 'x' } });
    expect(missing.json().error.code).toBe('APP_DATA_OWNER_REQUIRED');
    const unknown = await notes().create(server(w), { data: { title: 'x' }, ownerId: 'not-a-user' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('APP_DATA_OWNER_NOT_FOUND');

    const made = await notes().create(server(w), { data: { title: 'for owner' }, ownerId: w.owner.id });
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json().data as { id: string }).id;
    expect((await notes().get(browser(w, w.owner), id)).statusCode).toBe(200);
    expect((await notes().list(server(w))).json().data.items).toHaveLength(1);
  });
});

describe('organization preset', () => {
  it("lets members of the active organization share its documents, and nobody else", async () => {
    const w = await withCollection({ ownerScope: 'organization', accessPreset: 'organization' });
    const ownerInOrg = { access: await switchTo(app, w, w.owner, w.organizationId) };
    const teammate = await member(app, w, `mate-${tag()}@example.com`);
    const teammateInOrg = { access: await switchTo(app, w, teammate, w.organizationId) };
    const outsider = await endUser(app, w, `out-${tag()}@example.com`);

    const created = await notes().create(browser(w, ownerInOrg), { data: { title: 'team' } });
    expect(created.statusCode, created.body).toBe(201);
    const doc = created.json().data as { id: string; ownerId: string };
    expect(doc.ownerId).toBe(w.organizationId);

    const edit = await notes().replace(browser(w, teammateInOrg), doc.id, { data: { title: 'team, edited' }, version: 1 });
    expect(edit.statusCode, edit.body).toBe(200);

    const noOrg = await notes().list(browser(w, outsider));
    expect(noOrg.statusCode).toBe(403);
    expect(noOrg.json().error.code).toBe('APP_DATA_ORGANIZATION_REQUIRED');

    const ownOrg = await app.inject({
      method: 'POST',
      url: '/api/v1/users/me/organizations/',
      headers: as(w, outsider),
      payload: { name: 'Elsewhere', slug: `else-${tag()}` },
    });
    const otherOrgId = (ownOrg.json().data as { organization: { id: string } }).organization.id;
    const outsiderInOwnOrg = { access: await switchTo(app, w, outsider, otherOrgId) };
    expect((await notes().list(browser(w, outsiderInOwnOrg))).json().data.items).toEqual([]);
    expect((await notes().get(browser(w, outsiderInOwnOrg), doc.id)).statusCode).toBe(404);
    expect(
      (await notes().replace(browser(w, outsiderInOwnOrg), doc.id, { data: { title: 'x' }, version: 2 })).statusCode,
    ).toBe(404);
  });

  it('cuts off a removed member at once, even with a token minted while they belonged', async () => {
    const w = await withCollection({ ownerScope: 'organization', accessPreset: 'organization' });
    const teammate = await member(app, w, `mate-${tag()}@example.com`);
    const teammateInOrg = { access: await switchTo(app, w, teammate, w.organizationId) };
    const made = await notes().create(server(w), { data: { title: 'team' }, ownerId: w.organizationId });
    const id = (made.json().data as { id: string }).id;
    expect((await notes().get(browser(w, teammateInOrg), id)).statusCode).toBe(200);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/users/me/organizations/${w.organizationId}/members/${teammate.id}`,
      headers: as(w, w.owner),
    });
    expect(removed.statusCode, removed.body).toBe(200);

    const after = await notes().get(browser(w, teammateInOrg), id);
    expect(after.statusCode).toBe(403);
    expect(after.json().error.code).toBe('APP_DATA_ORGANIZATION_REQUIRED');
  });
});

describe('public_read preset', () => {
  it('lets every end-user read, and only the owner write', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'public_read' });
    const other = await endUser(app, w, `other-${tag()}@example.com`);
    const doc = (await notes().create(browser(w, w.owner), { data: { title: 'shared' } })).json().data as { id: string };

    expect((await notes().get(browser(w, other), doc.id)).statusCode).toBe(200);
    expect((await notes().list(browser(w, other))).json().data.items).toHaveLength(1);

    const put = await notes().replace(browser(w, other), doc.id, { data: { title: 'defaced' }, version: 1 });
    expect(put.statusCode).toBe(404);
    expect((await notes().remove(browser(w, other), doc.id)).statusCode).toBe(404);

    const own = await notes().create(browser(w, other), { data: { title: 'theirs' } });
    expect(own.json().data.ownerId).toBe(other.id);
    expect((await notes().get(server(w), doc.id)).json().data.data).toEqual({ title: 'shared' });
  });

  it('lets end-users read but never write an application-owned collection', async () => {
    const w = await withCollection({ ownerScope: 'application', accessPreset: 'public_read' });
    const made = await notes().create(server(w), { data: { title: 'announcement' } });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json().data.ownerId).toBeNull();
    const id = (made.json().data as { id: string }).id;

    expect((await notes().get(browser(w, w.owner), id)).statusCode).toBe(200);
    const write = await notes().create(browser(w, w.owner), { data: { title: 'spam' } });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.code).toBe('APP_DATA_ACCESS_DENIED');
    expect((await notes().replace(browser(w, w.owner), id, { data: { title: 'spam' }, version: 1 })).statusCode).toBe(403);
  });
});

describe('server_only preset', () => {
  it('refuses every end-user operation, even through a secret key, and serves the server', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'server_only' });
    const made = await notes().create(server(w), { data: { title: 'internal' }, ownerId: w.owner.id });
    expect(made.statusCode, made.body).toBe(201);
    const id = (made.json().data as { id: string }).id;

    for (const headers of [browser(w, w.owner), as({ key: w.dataKey }, w.owner)]) {
      const results = await Promise.all([
        notes().list(headers),
        notes().get(headers, id),
        notes().create(headers, { data: { title: 'x' } }),
        notes().replace(headers, id, { data: { title: 'x' }, version: 1 }),
        notes().remove(headers, id),
      ]);
      for (const res of results) {
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().error.code).toBe('APP_DATA_ACCESS_DENIED');
      }
    }
    expect((await notes().get(server(w), id)).json().data.version).toBe(1);
  });
});

describe('credentials', () => {
  it('answers nothing until app data is turned on', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'private' });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.applicationId}/app-data`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
      payload: { enabled: false },
    });
    const res = await notes().list(server(w));
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('APP_DATA_DISABLED');
  });

  it('refuses a publishable key without a user token', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'public_read' });
    const res = await notes().list({ authorization: `Bearer ${w.publicKey}` });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('USER_TOKEN_MISSING');
  });

  it('refuses a key holding exactly ["*"] on reads and writes, and serves a key with the data scopes named', async () => {
    const w = await withCollection({ ownerScope: 'application', accessPreset: 'server_only' });
    const keyRow = await prisma.apiKey.findFirstOrThrow({ where: { applicationId: w.applicationId, name: 'k' } });
    expect(keyRow.scopes).toEqual(['*']);
    const wildcard = { authorization: `Bearer ${w.key}` };

    const read = await notes().list(wildcard);
    expect(read.statusCode).toBe(403);
    expect(read.json().error.code).toBe('API_KEY_SCOPE_INSUFFICIENT');
    expect(read.json().error.fix).toContain('elevated');
    const write = await notes().create(wildcard, { data: { title: 'x' } });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.code).toBe('API_KEY_SCOPE_INSUFFICIENT');
    expect(await prisma.appDataDocument.count({ where: { applicationId: w.applicationId } })).toBe(0);

    const named = { authorization: `Bearer ${await mintKey(app, w, ['data:read', 'data:write'])}` };
    expect((await notes().create(named, { data: { title: 'x' } })).statusCode).toBe(201);
    expect((await notes().list(named)).json().data.items).toHaveLength(1);
  });

  it('holds a secret key to data:read and data:write', async () => {
    const w = await withCollection({ ownerScope: 'application', accessPreset: 'server_only' });
    const authOnly = { authorization: `Bearer ${await mintKey(app, w, ['auth:read'])}` };
    const readOnly = { authorization: `Bearer ${await mintKey(app, w, ['data:read'])}` };

    expect((await notes().list(authOnly)).json().error.code).toBe('API_KEY_SCOPE_INSUFFICIENT');
    expect((await notes().list(readOnly)).statusCode).toBe(200);
    const write = await notes().create(readOnly, { data: { title: 'x' } });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.code).toBe('API_KEY_SCOPE_INSUFFICIENT');
  });
});

describe('documents', () => {
  it("refuses data that does not match the collection's schema, or is over 64 KB", async () => {
    const w = await withCollection({ ownerScope: 'application', accessPreset: 'server_only' });
    const bad = await notes().create(server(w), { data: { title: 'x', status: 'lost' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('APP_DATA_DOCUMENT_INVALID');
    expect(bad.json().error.details.issues[0].path).toBe('/status');

    const big = await notes().create(server(w), { data: { title: 'x', body: 'a'.repeat(70 * 1024) } });
    expect(big.statusCode).toBe(413);
    expect(big.json().error.code).toBe('APP_DATA_DOCUMENT_TOO_LARGE');
    expect(await prisma.appDataDocument.count()).toBe(0);
  });

  it('filters a list on indexed fields only, and pages it', async () => {
    const w = await withCollection({ ownerScope: 'application', accessPreset: 'server_only', indexedFields: ['status'] });
    for (const status of ['open', 'done', 'open', 'open']) {
      await notes().create(server(w), { data: { title: status, status } });
    }
    const open = await notes().list(server(w), `?filter=${encodeURIComponent('{"status":"open"}')}&limit=2`);
    expect(open.statusCode, open.body).toBe(200);
    const first = open.json().data as { items: Array<{ data: { status: string } }>; nextCursor: string };
    expect(first.items.map((d) => d.data.status)).toEqual(['open', 'open']);
    const rest = await notes().list(
      server(w),
      `?filter=${encodeURIComponent('{"status":"open"}')}&limit=2&cursor=${first.nextCursor}`,
    );
    expect(rest.json().data.items).toHaveLength(1);
    expect(rest.json().data.nextCursor).toBeNull();

    const unindexed = await notes().list(server(w), `?filter=${encodeURIComponent('{"title":"open"}')}`);
    expect(unindexed.statusCode).toBe(400);
    expect(unindexed.json().error.code).toBe('APP_DATA_FILTER_INVALID');
  });
});

describe('end-user erasure', () => {
  it("deletes the documents the person owns and keeps their organization's", async () => {
    const w = await dataWorld(app, tag());
    expect((await defineCollection(app, w, { key: 'notes', ownerScope: 'user', accessPreset: 'private' })).statusCode).toBe(201);
    expect(
      (await defineCollection(app, w, { key: 'team', ownerScope: 'organization', accessPreset: 'organization' })).statusCode,
    ).toBe(201);
    const bystander = await endUser(app, w, `by-${tag()}@example.com`);
    await notes().create(browser(w, w.owner), { data: { title: 'personal' } });
    await notes().create(browser(w, bystander), { data: { title: 'not theirs' } });
    const team = await documents(app, 'team').create(server(w), { data: { title: 'shared' }, ownerId: w.organizationId });
    expect(team.statusCode, team.body).toBe(201);

    const erased = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${w.applicationId}/end-users/${w.owner.id}?erasure=true`,
      headers: { authorization: `Bearer ${w.operatorToken}` },
    });
    expect(erased.statusCode, erased.body).toBe(200);

    const left = (await notes().list(server(w))).json().data.items as Array<{ ownerId: string }>;
    expect(left.map((d) => d.ownerId)).toEqual([bystander.id]);
    expect((await documents(app, 'team').list(server(w))).json().data.items).toHaveLength(1);
  });
});

describe('existing end-user responses', () => {
  it('carry nothing from app data', async () => {
    const w = await withCollection({ ownerScope: 'user', accessPreset: 'private' });
    await notes().create(browser(w, w.owner), { data: { title: 'secret-note-body' } });
    for (const url of ['/api/v1/users/me/', '/api/v1/auth/me']) {
      const res = await app.inject({ method: 'GET', url, headers: as(w, w.owner) });
      expect(res.statusCode, `${url} ${res.body}`).toBe(200);
      expect(res.body).not.toContain('secret-note-body');
      expect(res.body.toLowerCase()).not.toContain('appdata');
    }
  });
});
