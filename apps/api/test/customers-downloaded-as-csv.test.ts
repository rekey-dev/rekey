/**
 * An owner downloads every customer of a product as CSV; a personal access
 * token and another workspace cannot, and the download is recorded.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';

describe('customers as CSV', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  async function world(): Promise<{ token: string; appId: string }> {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `csv-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    const token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Csv', slug: `csv-${slug}` },
    });
    return { token, appId: (ac.json().data as { id: string }).id };
  }

  async function post(w: { token: string; appId: string }, path: string, payload: Record<string, unknown>): Promise<{ id: string }> {
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${w.appId}${path}`,
      headers: { authorization: `Bearer ${w.token}` },
      payload,
    });
    if (r.statusCode !== 201) throw new Error(`${path} ${r.statusCode}: ${r.body}`);
    return r.json().data as { id: string };
  }

  const download = (w: { token: string; appId: string }, appId = w.appId) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${appId}/end-users/export.csv`,
      headers: { authorization: `Bearer ${w.token}` },
    });

  it('lists each customer with their plans and working licences, and defuses spreadsheet formulas', async () => {
    const w = await world();
    const buyer = await post(w, '/end-users', { email: 'buyer@example.com', password: 'pw-one-two-three' });
    const other = await post(w, '/end-users', { email: 'other@example.com', password: 'pw-one-two-three' });
    await prisma.endUser.update({ where: { id: other.id }, data: { role: '=SUM(1)' } });
    const plan = await post(w, '/plans', { slug: 'pro', name: 'Pro' });
    await prisma.subscription.create({
      data: { applicationId: w.appId, endUserId: buyer.id, planId: plan.id, status: 'ACTIVE', provider: 'stripe' },
    });
    await post(w, '/licenses', { endUserId: buyer.id, kind: 'PERPETUAL' });

    const res = await download(w);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('-customers.csv');
    const lines = res.body.trim().split('\r\n');
    expect(lines[0]).toBe('id,email,emailVerified,role,createdAt,banned,plans,activeLicences');
    expect(lines).toHaveLength(3);
    const buyerLine = lines.find((l) => l.includes('buyer@example.com'))!.split(',');
    expect(buyerLine[0]).toBe(buyer.id);
    expect(buyerLine.slice(-2)).toEqual(['pro', '1']);
    expect(res.body).toContain("'=SUM(1)");
    expect(res.body).not.toContain('argon2');

    const logged = await prisma.securityEvent.findFirst({ where: { applicationId: w.appId, type: 'app.customers_exported' } });
    expect((logged?.metadata as { count: number }).count).toBe(2);
  });

  it('leaves out a customer whose data was erased', async () => {
    const w = await world();
    const gone = await post(w, '/end-users', { email: 'gone@example.com', password: 'pw-one-two-three' });
    await prisma.endUser.update({ where: { id: gone.id }, data: { erasedAt: new Date() } });
    const res = await download(w);
    expect(res.body.trim().split('\r\n')).toHaveLength(1);
  });

  it('is refused for another workspace', async () => {
    const mine = await world();
    const theirs = await world();
    const res = await download(mine, theirs.appId);
    expect(res.statusCode).toBe(404);
  });
});
