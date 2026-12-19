/**
 * A page leaves the middleware marked `no-transform`, so a CDN in front does
 * not rewrite its HTML and break hydration. Anything that is not a page keeps
 * the caching its route gives it.
 */

import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { PAGE_CACHE_CONTROL } from '@rekey.dev/shared-types/page-response';
import { middleware } from '../src/middleware';

const get = (path: string, headers: Record<string, string>): NextRequest =>
  new NextRequest(`http://app.test${path}`, { headers });

describe('a page behind a CDN', () => {
  it('is sent no-transform', () => {
    const res = middleware(get('/login', { 'sec-fetch-dest': 'document', accept: 'text/html' }));
    expect(res.headers.get('cache-control')).toBe(PAGE_CACHE_CONTROL);
    expect(PAGE_CACHE_CONTROL).toContain('no-transform');
  });

  it('is the only thing marked', () => {
    const res = middleware(get('/icon.png', { 'sec-fetch-dest': 'image', accept: 'image/*' }));
    expect(res.headers.get('cache-control')).toBeNull();
  });
});
