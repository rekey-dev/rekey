/**
 * An owner downloads a product's payments as CSV, narrowed by status and
 * dates; another workspace cannot, and the download is recorded.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';

describe('payments as CSV', () => {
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
      payload: { email: `pay-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    const token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Pay', slug: `pay-${slug}` },
    });
    return { token, appId: (ac.json().data as { id: string }).id };
  }

  const download = (w: { token: string; appId: string }, query = '', appId = w.appId) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${appId}/payments/export.csv${query}`,
      headers: { authorization: `Bearer ${w.token}` },
    });

  it('lists each payment with its buyer, narrows by status and dates, and defuses spreadsheet formulas', async () => {
    const w = await world();
    const buyer = await prisma.endUser.create({ data: { applicationId: w.appId, email: 'buyer@example.com' } });
    await prisma.payment.createMany({
      data: [
        { applicationId: w.appId, endUserId: buyer.id, amount: 4900, currency: 'usd', status: 'SUCCEEDED', provider: 'stripe', providerPaymentId: 'pi_1', description: '=HYPERLINK("x")', createdAt: new Date('2026-11-03T10:00:00Z') },
        { applicationId: w.appId, endUserId: buyer.id, amount: 4900, currency: 'usd', status: 'REFUNDED', refundedAmount: 4900, provider: 'stripe', providerPaymentId: 'pi_2', createdAt: new Date('2026-12-03T10:00:00Z') },
        { applicationId: w.appId, endUserId: null, amount: 900, currency: 'eur', status: 'FAILED', provider: 'paypal', providerPaymentId: 'pp_3', createdAt: new Date('2026-12-04T10:00:00Z') },
      ],
    });

    const all = await download(w);
    expect(all.statusCode, all.body).toBe(200);
    expect(all.headers['content-type']).toContain('text/csv');
    expect(all.headers['content-disposition']).toMatch(/-payments\.csv"$/);
    const rows = all.body.trim().split('\r\n');
    expect(rows[0]).toBe('id,createdAt,customerEmail,plan,currency,amount,refundedAmount,status,verification,provider,providerPaymentId,description,taxAmount');
    expect(rows).toHaveLength(4);
    expect(rows[1]).toContain('2026-11-03T10:00:00.000Z,buyer@example.com,,USD,4900,0,SUCCEEDED');
    expect(rows[1]).toContain(`'=HYPERLINK`);
    expect(rows[3]).toContain(',,,EUR,900,0,FAILED');

    const refunded = await download(w, '?status=REFUNDED');
    expect(refunded.body.trim().split('\r\n')).toHaveLength(2);
    expect(refunded.body).toContain('pi_2');

    const december = await download(w, '?from=2026-12-01T00:00:00.000Z&to=2026-12-31T23:59:59.999Z');
    expect(december.body.trim().split('\r\n')).toHaveLength(3);
    expect(december.body).not.toContain('pi_1');

    const events = await prisma.securityEvent.findMany({ where: { applicationId: w.appId, type: 'app.payments_exported' } });
    expect(events.map((e) => (e.metadata as { count: number }).count).sort()).toEqual([1, 2, 3]);
  });

  it("refuses another workspace's product", async () => {
    const w = await world();
    const stranger = await world();
    expect((await download(stranger, '', w.appId)).statusCode).toBe(404);
  });
});
