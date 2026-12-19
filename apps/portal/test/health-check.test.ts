/**
 * The portal's health path answers on any host.
 *
 * A platform checks health on a host it picks. Every other path on a host
 * that is not the portal's own is looked up as an Application's custom domain
 * and gets a 404 when it is not one, which fails the check and the deploy.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import { GET } from '@/app/healthz/route';

const lookups: string[] = [];
vi.stubGlobal('fetch', async (input: string) => {
  lookups.push(input);
  return new Response('{"success":false}', { status: 404 });
});

const saved = { ...process.env };
afterAll(() => {
  process.env = saved;
  vi.unstubAllGlobals();
});

beforeEach(() => {
  process.env.PORTAL_BASE_URL = 'https://portal.example';
  process.env.REKEY_URL = 'http://api.internal:3030';
  lookups.length = 0;
});

const on = (host: string, path: string): NextRequest =>
  new NextRequest(`http://${host}${path}`, { headers: { host } });

describe('portal health check', () => {
  it('is let through on a host the portal does not know, without asking the API', async () => {
    const res = await middleware(on('portal-internal.example:10000', '/healthz'));

    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(lookups).toEqual([]);
  });

  it('answers 200', async () => {
    const res = GET();

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('leaves every other path on that host a 404', async () => {
    const res = await middleware(on('portal-internal.example:10000', '/'));

    expect(res.status).toBe(404);
  });
});
