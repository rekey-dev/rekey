/**
 * An Application with organizations and app data on, its keys, and helpers to
 * define collections and call the document routes as a server or an end-user.
 */

import { expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../src/lib/prisma.js';
import { orgApp, type OrgApp } from './organization-fixtures.js';
import type { InjectedResponse } from './contacts-fixtures.js';

type Headers = Record<string, string>;
type Call = Promise<InjectedResponse>;

export interface DataWorld extends OrgApp {
  publicKey: string;
  /** A secret key minted with `data:write`, which `*` does not grant. */
  dataKey: string;
}

export const NOTE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', maxLength: 200 },
    status: { type: 'string', enum: ['open', 'done'] },
    body: { type: 'string' },
  },
  required: ['title'],
  additionalProperties: false,
};

export async function dataWorld(app: FastifyInstance, tag: string): Promise<DataWorld> {
  const o = await orgApp(app, tag);
  const on = await app.inject({
    method: 'PUT',
    url: `/api/v1/tenant/applications/${o.applicationId}/app-data`,
    headers: { authorization: `Bearer ${o.operatorToken}` },
    payload: { enabled: true },
  });
  expect(on.statusCode, on.body).toBe(200);
  const row = await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId }, select: { publicKey: true } });
  return { ...o, publicKey: row.publicKey, dataKey: await mintKey(app, o, ['data:write']) };
}

export async function mintKey(app: FastifyInstance, w: OrgApp, scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/tenant/applications/${w.applicationId}/api-keys`,
    headers: { authorization: `Bearer ${w.operatorToken}` },
    payload: { name: scopes.join('+'), scopes },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json().data as { rawKey: string }).rawKey;
}

export function defineCollection(app: FastifyInstance, w: OrgApp, body: Record<string, unknown>): Call {
  return app.inject({
    method: 'POST',
    url: `/api/v1/tenant/applications/${w.applicationId}/app-data/collections`,
    headers: { authorization: `Bearer ${w.operatorToken}` },
    payload: { jsonSchema: NOTE_SCHEMA, ...body },
  }) as unknown as Call;
}

/** The Application's own server: a data-scoped secret key and no user token. */
export const server = (w: { dataKey: string }) => ({ authorization: `Bearer ${w.dataKey}` });

/** A browser: the publishable key plus the end-user's token. */
export const browser = (w: DataWorld, user: { access: string }) => ({
  authorization: `Bearer ${w.publicKey}`,
  'x-rekey-user-token': user.access,
});

/** A fresh access token for `user` with `organizationId` active. */
export async function switchTo(app: FastifyInstance, w: OrgApp, user: { access: string }, organizationId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/users/me/organizations/${organizationId}/switch`,
    headers: { authorization: `Bearer ${w.key}`, 'x-rekey-user-token': user.access },
  });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().data as { accessToken: string }).accessToken;
}

export interface DocumentCalls {
  create: (headers: Headers, payload: Record<string, unknown>) => Call;
  list: (headers: Headers, query?: string) => Call;
  get: (headers: Headers, id: string) => Call;
  replace: (headers: Headers, id: string, payload: Record<string, unknown>) => Call;
  remove: (headers: Headers, id: string, query?: string) => Call;
}

export function documents(app: FastifyInstance, collection: string): DocumentCalls {
  const url = `/api/v1/data/${collection}/documents`;
  const call = (opts: Record<string, unknown>) => app.inject(opts as never) as unknown as Call;
  return {
    create: (headers, payload) => call({ method: 'POST', url, headers, payload }),
    list: (headers, query = '') => call({ method: 'GET', url: `${url}${query}`, headers }),
    get: (headers, id) => call({ method: 'GET', url: `${url}/${id}`, headers }),
    replace: (headers, id, payload) => call({ method: 'PUT', url: `${url}/${id}`, headers, payload }),
    remove: (headers, id, query = '') => call({ method: 'DELETE', url: `${url}/${id}${query}`, headers }),
  };
}
