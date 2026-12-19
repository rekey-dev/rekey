/**
 * `/<slug>/session/handoff`, where the panel posts a sign-in code: every code
 * that arrives is spent before anything is answered, and only the cookie the
 * request's mode calls for is read.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const publicPost = vi.fn();
let secure = true;

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  publicPost: (path: string, body: unknown) => publicPost(path, body),
  writeSessionCookies: async () => undefined,
}));
vi.mock('@/lib/cookie-secure', () => ({ cookieSecure: async () => secure }));

const { GET, POST } = await import('@/app/[slug]/session/handoff/route');
const { handoffCookieValue, newHandoffState } = await import('@/lib/handoff');
const { SupportApiError } = await import('@/lib/api');

const ctx = { params: Promise.resolve({ slug: 'acme' }) };
const URL_BASE = 'https://support.example.com/acme/session/handoff';

function post(code: string, cookie?: string): NextRequest {
  const body = new URLSearchParams({ code });
  return new NextRequest(URL_BASE, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie !== undefined && { cookie }) },
  });
}

describe('the portal side of a panel sign-in', () => {
  const code = newHandoffState();
  const state = newHandoffState();

  beforeEach(() => {
    publicPost.mockReset();
    secure = true;
  });

  it('spends a posted code with this browser’s state and goes where the sign-in was headed', async () => {
    publicPost.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    const res = await POST(post(code, `__Host-rk_support_handoff=${handoffCookieValue('acme', state, '/acme/customers/eu_1')}`), ctx);
    expect(publicPost).toHaveBeenCalledWith('/api/v1/tenant/auth/support-handoff', { code, slug: 'acme', state });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/acme/customers/eu_1');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    // The state is cleared the way a __Host- cookie can be: Secure, Path=/.
    expect(res.headers.get('set-cookie')).toMatch(/__Host-rk_support_handoff=;.*Path=\/.*Secure/i);
  });

  it('spends a posted code even without the state, and refuses', async () => {
    publicPost.mockRejectedValue(new SupportApiError({ statusCode: 401, code: 'SUPPORT_HANDOFF_INVALID', message: 'spent' }));
    // Over HTTPS the plain-named cookie a sibling host could plant is not read.
    for (const cookie of [undefined, `rk_support_handoff=${handoffCookieValue('acme', state, null)}`]) {
      publicPost.mockClear();
      const res = await POST(post(code, cookie), ctx);
      expect(publicPost).toHaveBeenCalledTimes(1);
      const sent = publicPost.mock.calls[0]![1] as { code: string; state: string };
      expect(sent.code).toBe(code);
      expect(sent.state).not.toBe(state);
      expect(res.headers.get('location')).toBe('/acme/login?error=handoff_state');
    }
  });

  it('reads the plain-named cookie on plain-HTTP development only', async () => {
    secure = false;
    publicPost.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    const res = await POST(post(code, `rk_support_handoff=${handoffCookieValue('acme', state, null)}`), ctx);
    expect(publicPost).toHaveBeenCalledWith('/api/v1/tenant/auth/support-handoff', { code, slug: 'acme', state });
    expect(res.headers.get('location')).toBe('/acme');
  });

  it('spends a code that arrives in a URL, and refuses it', async () => {
    publicPost.mockRejectedValue(new SupportApiError({ statusCode: 401, code: 'SUPPORT_HANDOFF_INVALID', message: 'spent' }));
    const res = await GET(
      new NextRequest(`${URL_BASE}?code=${code}`, {
        headers: { cookie: `__Host-rk_support_handoff=${handoffCookieValue('acme', state, null)}` },
      }),
      ctx,
    );
    expect(publicPost).toHaveBeenCalledTimes(1);
    expect((publicPost.mock.calls[0]![1] as { state: string }).state).not.toBe(state);
    expect(res.headers.get('location')).toBe('/acme/login?error=SUPPORT_HANDOFF_INVALID');
  });

  it('shows why when the panel could not issue a code, and nothing it does not know', async () => {
    const known = await GET(new NextRequest(`${URL_BASE}?error=SUPPORT_PORTAL_NO_LEVEL`), ctx);
    expect(known.headers.get('location')).toBe('/acme/login?error=SUPPORT_PORTAL_NO_LEVEL');
    const unknown = await GET(new NextRequest(`${URL_BASE}?error=%3Cscript%3E`), ctx);
    expect(unknown.headers.get('location')).toBe('/acme/login?error=failed');
    expect(publicPost).not.toHaveBeenCalled();
  });
});
