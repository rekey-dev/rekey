/**
 * An endpoint that gave up on deliveries is reported: a count on the endpoint
 * list the panel's Overview reads, and one email per endpoint per day to the
 * workspace owners.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { emailService } from '../src/modules/email/email.service.js';
import { alertFailingWebhookEndpoints } from '../src/modules/webhooks/failing-endpoint-alerts.js';
import type { SendOutcome } from '../src/lib/email-transport.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const HOUR = 60 * 60 * 1000;
const SENT: SendOutcome = { kind: 'sent', messageId: 'm', via: 'default_resend' };

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

let sent: ReturnType<typeof stubDispatch>;
function stubDispatch() {
  return vi.spyOn(emailService, 'dispatchSystem').mockResolvedValue(SENT);
}
beforeEach(() => {
  sent = stubDispatch();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function product(slug: string) {
  const session = await app
    .inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `owner-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    })
    .then((r) => r.json().data as { accessToken: string });
  const headers = { authorization: `Bearer ${session.accessToken}` };
  const { id } = await app
    .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers, payload: { name: `Shop ${slug}`, slug } })
    .then((r) => r.json().data as { id: string });
  sent.mockClear();
  return { id, headers };
}

async function endpoint(applicationId: string, enabled = true): Promise<string> {
  const row = await prisma.webhookEndpoint.create({
    data: { applicationId, url: 'https://hooks.example.com/in?token=hush', events: ['*'], secret: 's', enabled },
  });
  return row.id;
}

async function delivery(
  applicationId: string,
  endpointId: string,
  options: { status?: 'FAILED' | 'PENDING'; hoursAgo?: number; eventType?: string } = {},
): Promise<void> {
  const row = await prisma.webhookDelivery.create({
    data: {
      applicationId,
      endpointId,
      eventId: Math.random().toString(36),
      eventType: options.eventType ?? 'user.created',
      payload: {},
      status: options.status ?? 'FAILED',
      attempts: 6,
      responseStatus: 503,
    },
  });
  await prisma.$executeRaw`UPDATE webhook_deliveries SET updated_at = ${new Date(Date.now() - (options.hoursAgo ?? 1) * HOUR)} WHERE id = ${row.id}`;
}

const sweep = () => alertFailingWebhookEndpoints(null, app.log);

describe('the endpoint list', () => {
  it('counts deliveries given up on in the last 24 hours, and nothing else', async () => {
    const p = await product('fwe-list');
    const failing = await endpoint(p.id);
    const healthy = await endpoint(p.id);
    await delivery(p.id, failing);
    await delivery(p.id, failing, { hoursAgo: 23 });
    await delivery(p.id, failing, { hoursAgo: 25 });
    await delivery(p.id, failing, { status: 'PENDING' });
    await delivery(p.id, failing, { eventType: 'webhook.test' });

    const res = await app.inject({ url: `/api/v1/tenant/applications/${p.id}/webhooks`, headers: p.headers });
    const items = res.json().data.items as Array<{ id: string; failedLast24h: number }>;
    expect(Object.fromEntries(items.map((e) => [e.id, e.failedLast24h]))).toEqual({ [failing]: 2, [healthy]: 0 });
  });
});

describe('the email to the owners', () => {
  it('goes out once a day per endpoint, without the query of its URL', async () => {
    const p = await product('fwe-mail');
    const first = await endpoint(p.id);
    const second = await endpoint(p.id);
    await delivery(p.id, first);
    await delivery(p.id, first);
    await delivery(p.id, second);

    expect(await sweep()).toBe(2);
    expect(await sweep()).toBe(0);

    const toFirst = sent.mock.calls.map(([a]) => a).filter((a) => a.variables.failedCount === '2');
    expect(sent).toHaveBeenCalledTimes(2);
    expect(toFirst).toEqual([
      expect.objectContaining({
        eventKey: 'webhook_endpoint_failing',
        to: 'owner-fwe-mail@example.com',
        variables: expect.objectContaining({
          productName: 'Shop fwe-mail',
          endpointUrl: 'https://hooks.example.com/in',
          lastAnswer: 'HTTP 503',
        }),
      }),
    ]);
  });

  it('is not sent for an endpoint switched off, a product switched off, or old failures', async () => {
    const p = await product('fwe-quiet');
    await delivery(p.id, await endpoint(p.id, false));
    await delivery(p.id, await endpoint(p.id), { hoursAgo: 30 });
    const off = await product('fwe-off');
    await delivery(off.id, await endpoint(off.id));
    await prisma.application.update({ where: { id: off.id }, data: { disabledAt: new Date() } });

    expect(await sweep()).toBe(0);
    expect(sent).not.toHaveBeenCalled();
  });

  it('is tried again an hour later when the mail provider refused it', async () => {
    const p = await product('fwe-refused');
    await delivery(p.id, await endpoint(p.id));
    sent.mockResolvedValueOnce({ kind: 'error', message: 'refused' });

    expect(await sweep()).toBe(0);
    expect(await sweep()).toBe(0);
    expect(sent).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({ now: Date.now() + HOUR + 1000, toFake: ['Date'] });
    expect(await sweep()).toBe(1);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('claims the day in Redis, and sends nothing while Redis is unreachable', async () => {
    const p = await product('fwe-redis');
    const id = await endpoint(p.id);
    await delivery(p.id, id);
    const keys = new Set<string>();
    const redis = {
      set: vi.fn(async (key: string) => (keys.has(key) ? null : (keys.add(key), 'OK'))),
      expire: vi.fn(async () => 1),
    };
    const down = { set: vi.fn().mockRejectedValue(new Error('down')), expire: vi.fn() };

    await expect(alertFailingWebhookEndpoints(down as never, app.log)).rejects.toThrow('down');
    expect(sent).not.toHaveBeenCalled();
    expect(await alertFailingWebhookEndpoints(redis as never, app.log)).toBe(1);
    expect(await alertFailingWebhookEndpoints(redis as never, app.log)).toBe(0);
    expect(redis.set).toHaveBeenCalledWith(`webhook:failing-alert:${id}`, '1', 'EX', 86_400, 'NX');
  });
});
