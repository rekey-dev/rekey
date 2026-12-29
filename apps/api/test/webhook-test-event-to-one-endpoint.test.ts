/**
 * An operator sends a test event to one endpoint: it goes to that endpoint
 * only, whatever it subscribes to, and a switched-off endpoint refuses it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

async function product(slug: string): Promise<{ base: string; headers: { authorization: string }; applicationId: string }> {
  const session = await app
    .inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    })
    .then((r) => r.json().data as { accessToken: string });
  const headers = { authorization: `Bearer ${session.accessToken}` };
  const application = await app
    .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers, payload: { name: `App ${slug}`, slug } })
    .then((r) => r.json().data as { id: string });
  return { base: `/api/v1/tenant/applications/${application.id}/webhooks`, headers, applicationId: application.id };
}

async function endpoint(p: { base: string; headers: { authorization: string } }, events: string[]): Promise<string> {
  const res = await app.inject({ method: 'POST', url: p.base, headers: p.headers, payload: { url: 'https://hooks.example.com/rekey', events } });
  expect(res.statusCode).toBe(201);
  return (res.json().data as { id: string }).id;
}

describe('a test event', () => {
  it('goes to the one endpoint asked for, even one subscribed to something else', async () => {
    const p = await product('wte-one');
    const target = await endpoint(p, ['user.created']);
    const other = await endpoint(p, ['*']);

    const res = await app.inject({ method: 'POST', url: `${p.base}/${target}/test`, headers: p.headers });
    expect(res.statusCode).toBe(200);
    const { deliveryId } = res.json().data as { deliveryId: string };

    const rows = await prisma.webhookDelivery.findMany({ where: { applicationId: p.applicationId } });
    expect(rows.map((r) => ({ id: r.id, endpointId: r.endpointId, type: r.eventType }))).toEqual([
      { id: deliveryId, endpointId: target, type: 'webhook.test' },
    ]);
    expect(rows[0]!.payload).toMatchObject({ type: 'webhook.test', eventId: rows[0]!.eventId, applicationId: p.applicationId });
    expect(rows.some((r) => r.endpointId === other)).toBe(false);
  });

  it('is refused for a switched-off endpoint and for another product’s endpoint', async () => {
    const p = await product('wte-off');
    const mine = await endpoint(p, ['*']);
    await prisma.webhookEndpoint.update({ where: { id: mine }, data: { enabled: false } });
    const off = await app.inject({ method: 'POST', url: `${p.base}/${mine}/test`, headers: p.headers });
    expect(off.statusCode).toBe(409);
    expect(off.json().error.code).toBe('WEBHOOK_ENDPOINT_DISABLED');

    const stranger = await product('wte-other');
    const theirs = await endpoint(stranger, ['*']);
    const crossed = await app.inject({ method: 'POST', url: `${p.base}/${theirs}/test`, headers: p.headers });
    expect(crossed.statusCode).toBe(404);
    expect(await prisma.webhookDelivery.count()).toBe(0);
  });
});
