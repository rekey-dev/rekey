/**
 * A page leaves the middleware marked `no-transform`, so a CDN in front does
 * not rewrite its HTML: that breaks hydration, and on the checkout page adds
 * a script its policy refuses. Anything that is not a page keeps the caching
 * its route gives it.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { PAGE_CACHE_CONTROL } from '@rekey.dev/shared-types/page-response';
import { middleware } from '@/middleware';

const get = (path: string, headers: Record<string, string>): NextRequest =>
  new NextRequest(`http://portal.test${path}`, { headers });
const page = { 'sec-fetch-dest': 'document', accept: 'text/html' };

describe('a page behind a CDN', () => {
  it('is sent no-transform, the checkout page included', async () => {
    for (const path of ['/acme/sign-in', '/acme/sign-in-link', '/acme/checkout/cs_test_abc']) {
      const res = await middleware(get(path, page));
      expect(res.headers.get('cache-control'), path).toBe(PAGE_CACHE_CONTROL);
    }
    expect(PAGE_CACHE_CONTROL).toContain('no-transform');
  });

  it('is the only thing marked', async () => {
    const res = await middleware(get('/icon.png', { 'sec-fetch-dest': 'image', accept: 'image/*' }));
    expect(res.headers.get('cache-control')).toBeNull();
  });

  // The header survives only because Next writes a page's Cache-Control when
  // none is set. Pinned against the installed Next.
  it('is not overwritten by Next when the page is rendered', () => {
    const require = createRequire(import.meta.url);
    const dir = path.dirname(require.resolve('next/package.json'));
    const source = readFileSync(path.join(dir, 'dist/server/send-payload.js'), 'utf8');
    expect(source).toMatch(/cacheControl && !res\.getHeader\('Cache-Control'\)/);
  });
});
