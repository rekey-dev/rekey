import { describe, expect, it } from 'vitest';
import { PAGE_CACHE_CONTROL, isPageRequest, protectPage } from '../src/page-response.js';

const req = (headers: Record<string, string>, method = 'GET') => ({ method, headers: new Headers(headers) });
const res = (headers: Record<string, string> = {}) => ({ headers: new Headers(headers) });

describe('a page no proxy may rewrite', () => {
  it('is a navigation, by Sec-Fetch-Dest or, without it, by Accept', () => {
    expect(isPageRequest('GET', new Headers({ 'sec-fetch-dest': 'document' }))).toBe(true);
    expect(isPageRequest('GET', new Headers({ accept: 'text/html,application/xhtml+xml' }))).toBe(true);
    // What a script, an image, a fetch, a form post and React's payload request send.
    expect(isPageRequest('GET', new Headers({ 'sec-fetch-dest': 'script', accept: '*/*' }))).toBe(false);
    expect(isPageRequest('GET', new Headers({ 'sec-fetch-dest': 'empty', accept: 'text/html' }))).toBe(false);
    expect(isPageRequest('GET', new Headers({ rsc: '1', 'sec-fetch-dest': 'document' }))).toBe(false);
    expect(isPageRequest('POST', new Headers({ 'sec-fetch-dest': 'document' }))).toBe(false);
    expect(isPageRequest('GET', new Headers())).toBe(false);
  });

  it('carries no-transform and may not be stored', () => {
    const out = protectPage(req({ 'sec-fetch-dest': 'document' }), res());
    expect(out.headers.get('cache-control')).toBe(PAGE_CACHE_CONTROL);
    expect(PAGE_CACHE_CONTROL.split(', ')).toEqual(expect.arrayContaining(['no-transform', 'no-store', 'private']));
  });

  it('keeps no-store on a response that had it, and leaves anything that is not a page alone', () => {
    const page = protectPage(req({ 'sec-fetch-dest': 'document' }), res({ 'Cache-Control': 'no-store' }));
    expect(page.headers.get('cache-control')).toBe(PAGE_CACHE_CONTROL);
    expect(protectPage(req({ 'sec-fetch-dest': 'image' }), res({ 'Cache-Control': 'public, max-age=60' })).headers.get('cache-control')).toBe('public, max-age=60');
  });
});
