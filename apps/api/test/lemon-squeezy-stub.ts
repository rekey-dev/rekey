/**
 * Lemon Squeezy's API, stubbed from responses recorded from its documentation
 * (test/fixtures/lemon-squeezy), so no test ever calls it.
 */

import { readFileSync } from 'node:fs';
import { vi } from 'vitest';

export function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`./fixtures/lemon-squeezy/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;
}

export const LS_API_KEY = 'ls-test-api-key';
export const ACTIVE_KEY = '38b1460a-5104-4067-a91d-77b872934d51';
export const ACTIVE_INSTANCE = 'f90ec370-fd83-46a5-8bbd-44a241e78665';
export const DISABLED_KEY = 'c3a7e1d0-2b4f-4c6e-9a8d-5f1e2d3c4b5a';
export const EXPIRED_KEY = 'd4b8f2e1-3c5a-4d7f-8b9e-6a2f3e4d5c6b';

export const RECORDED = {
  '/v1/license-keys#1': fixture('license-keys-page-1'),
  '/v1/license-keys#2': fixture('license-keys-page-2'),
  '/v1/license-key-instances#1': fixture('license-key-instances'),
};

type Pages = Record<string, Record<string, unknown>>;

/** Every outbound request, so a test can assert what was sent and where. `pages` may be swapped mid-test. */
export const lemonSqueezyStub: { requests: Array<{ url: string; authorization: string | null }>; pages: Pages } = {
  requests: [],
  pages: {},
};

export function serveRecordedLemonSqueezy(pages: Pages): void {
  lemonSqueezyStub.pages = pages;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    lemonSqueezyStub.requests.push({ url, authorization: headers.get('authorization') });
    const u = new URL(url);
    const page = u.searchParams.get('page[number]') ?? '1';
    const body = lemonSqueezyStub.pages[`${u.pathname}#${page}`];
    return body
      ? new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/vnd.api+json' } })
      : new Response('{"errors":[{"status":"404"}]}', { status: 404 });
  });
}
