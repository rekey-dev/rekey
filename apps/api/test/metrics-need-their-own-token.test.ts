/**
 * GET /metrics is off until METRICS_TOKEN is set, takes only that token, and
 * reports counts without naming anything.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { env } from '../src/config/env.js';

const TOKEN = 'm'.repeat(40);

describe('GET /metrics', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  afterEach(() => {
    delete (env as { METRICS_TOKEN?: string }).METRICS_TOKEN;
  });

  const get = (authorization?: string) =>
    app.inject({ method: 'GET', url: '/metrics', ...(authorization && { headers: { authorization } }) });

  it('is not found while no token is set, even with the super-admin key', async () => {
    expect((await get()).statusCode).toBe(404);
    expect((await get(`Bearer ${process.env.SUPER_ADMIN_KEY}`)).statusCode).toBe(404);
  });

  it('refuses a missing token, a wrong one and the super-admin key', async () => {
    (env as { METRICS_TOKEN?: string }).METRICS_TOKEN = TOKEN;
    expect((await get()).statusCode).toBe(401);
    expect((await get(`Bearer ${'x'.repeat(40)}`)).statusCode).toBe(401);
    expect((await get(`Bearer ${process.env.SUPER_ADMIN_KEY}`)).statusCode).toBe(401);
    expect((await get(TOKEN)).statusCode).toBe(401);
  });

  it('answers gauges in Prometheus text format', async () => {
    (env as { METRICS_TOKEN?: string }).METRICS_TOKEN = TOKEN;
    const res = await get(`Bearer ${TOKEN}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['cache-control']).toBe('no-store');
    const values = new Map(
      res.body
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => [line.replace(/\{.*\}/, '').split(' ')[0]!, Number(line.split(' ').pop())] as const),
    );
    expect(values.get('rekey_database_up')).toBe(1);
    expect(values.get('rekey_billing_outbox_failing')).toBe(0);
    expect(values.get('rekey_webhook_deliveries_failed_24h')).toBe(0);
    expect(values.get('rekey_emails_failed_24h')).toBe(0);
    expect(values.get('rekey_unapplied_payments_open')).toBe(0);
    expect(res.body).toMatch(/^rekey_build_info\{version="[^"]+",commit="[^"]*"\} 1$/m);
    expect(res.body).toContain('# TYPE rekey_redis_up gauge');
  });
});
