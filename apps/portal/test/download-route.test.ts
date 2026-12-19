/**
 * A download button on home goes through the portal, which asks the API where
 * the installer is and follows only an http(s) answer.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/config', () => ({ getPortalConfig: async () => ({ slug: 'acme', publishableKey: 'rp_pub_x' }) }));
vi.mock('@/lib/env', () => ({ rekeyApiUrl: () => 'https://api.example' }));
vi.mock('@/lib/client-ip', () => ({ API_TIMEOUT_MS: 1000, publishableKeyCallHeaders: async () => ({}) }));

const { GET } = await import('@/app/(portal)/[slug]/download/[token]/[fileName]/route');

function follow(apiResponse: Response, fileName = 'App Setup.exe') {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(apiResponse);
  return {
    fetchMock,
    res: GET(new Request('https://portal.example/acme/download/t/x'), {
      params: Promise.resolve({ slug: 'acme', token: 'tok.en', fileName }),
    }),
  };
}

describe('download route', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks the API with the publishable key and sends the browser where it answers', async () => {
    const { fetchMock, res } = follow(new Response(null, { status: 302, headers: { location: 'https://dl.example.com/App%20Setup.exe' } }));
    const out = await res;
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe('https://dl.example.com/App%20Setup.exe');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example/api/v1/releases/download/tok.en/App%20Setup.exe');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer rp_pub_x');
  });

  it('goes back home on a refusal or a location that is not http(s)', async () => {
    expect((await follow(new Response('{}', { status: 404 })).res).headers.get('location')).toBe('/acme?error=download_unavailable');
    expect(
      (await follow(new Response(null, { status: 302, headers: { location: 'javascript:alert(1)' } })).res).headers.get('location'),
    ).toBe('/acme?error=download_unavailable');
  });
});
