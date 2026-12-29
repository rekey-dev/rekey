/** `createRekeyAuthHandler()` with the real `AstroCookies` and the real node client against a stubbed API. */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Answer = { status: number; body: unknown };
const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
const answers = new Map<string, Answer>();
vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
  const { pathname } = new URL(input);
  calls.push({ path: pathname, body: init.body ? JSON.parse(String(init.body)) : {} });
  const answer = answers.get(pathname) ?? { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: 'x' } } };
  return Response.json(answer.body, { status: answer.status });
});
const succeed = (path: string, data: unknown) => answers.set(path, { status: 200, body: { success: true, data } });
const fail = (path: string, status: number, code: string) =>
  answers.set(path, { status, body: { success: false, error: { code, message: code } } });

const astroRoot = dirname(createRequire(import.meta.url).resolve('astro/package.json'));
interface RealAstroCookies {
  get(name: string): { value: string } | undefined;
  set(name: string, value: string, opts?: Record<string, unknown>): void;
  delete(name: string, opts?: Record<string, unknown>): void;
  headers(): Iterable<string>;
}
const { AstroCookies } = (await import(join(astroRoot, 'dist/core/cookies/index.js'))) as {
  AstroCookies: new (request: Request) => RealAstroCookies;
};
const { createRekeyAuthHandler, rekeyMiddleware, MFA_CHALLENGE_COOKIE } = await import('../src/index.js');

const config = { secretKey: 'rp_test_route', apiUrl: 'https://api.example.test' };
const { GET, POST } = createRekeyAuthHandler({
  ...config,
  afterSignIn: '/dashboard',
  errorPath: '/login',
  mfaPath: '/login/code',
});
const USER = { id: 'u1', email: 'a@b.c' };
const SESSION = {
  mfaRequired: false,
  endUser: USER,
  accessToken: 'access-secret',
  accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
  refreshToken: 'refresh-secret',
};

function visit(path: string, init: { method?: string; cookie?: string; headers?: Record<string, string> } = {}) {
  const request = new Request(`https://app.example/api/auth${path}`, {
    method: init.method ?? 'GET',
    headers: {
      host: 'app.example',
      ...(init.cookie && { cookie: init.cookie }),
      ...(init.method === 'POST' && { 'sec-fetch-site': 'same-origin' }),
      ...init.headers,
    },
  });
  return { request, cookies: new AstroCookies(request), locals: {} as Record<string, unknown>, clientAddress: '203.0.113.7' };
}
const setCookie = (cookies: RealAstroCookies, name: string) =>
  [...cookies.headers()].find((line) => line.startsWith(`${name}=`)) ?? '';

beforeEach(() => {
  calls.length = 0;
  answers.clear();
});

describe('provider sign-in', () => {
  async function start(query = '') {
    succeed('/api/v1/auth/oauth/google/start', { authorizationUrl: 'https://provider.example/authorize' });
    const visitor = visit(`/oauth/google${query}`);
    const res = await GET(visitor);
    const line = setCookie(visitor.cookies, 'rekey_oauth_state');
    const state = String(calls[0]!.body.state);
    calls.length = 0;
    return { res, line, state, cookie: line.split(';')[0]! };
  }

  it('round-trips the state cookie and starts the session', async () => {
    const { res, line, state, cookie } = await start('?returnTo=%2Freports');
    expect(res.headers.get('location')).toBe('https://provider.example/authorize');
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/Secure/i);
    expect(line).toMatch(/SameSite=Lax/i);

    succeed('/api/v1/auth/oauth/google/callback', SESSION);
    const back = visit(`/callback/google?code=c1&state=${state}`, { cookie });
    const landed = await GET(back);
    expect(landed.headers.get('location')).toBe('/reports');
    expect(calls[0]!.body.codeVerifier).toMatch(/^[\w-]{43}$/);
    for (const name of ['rekey_access', 'rekey_refresh']) {
      expect(setCookie(back.cookies, name)).toMatch(/-secret;.*HttpOnly.*Secure.*SameSite=Lax/i);
    }
  });

  it('refuses a wrong or missing state', async () => {
    const { cookie } = await start();
    for (const visitor of [visit('/callback/google?code=c1&state=x', { cookie }), visit('/callback/google?code=c1&state=x')]) {
      expect((await GET(visitor)).headers.get('location')).toBe('/login?error=OAUTH_STATE_MISMATCH');
    }
    expect(calls).toEqual([]);
  });
});

describe('emailed links', () => {
  it.each(['//evil.example', 'https://evil.example'])('a sign-in link does not follow returnTo=%s', async (returnTo) => {
    succeed('/api/v1/auth/magic-link/verify', SESSION);
    const res = await GET(visit(`/magic-link?token=t1&returnTo=${encodeURIComponent(returnTo)}`));
    expect(res.headers.get('location')).toBe('/dashboard');
  });

  it('a sign-in link for an MFA user holds the challenge in a cookie', async () => {
    succeed('/api/v1/auth/magic-link/verify', { mfaRequired: true, endUser: USER, mfaChallengeToken: 'challenge-secret' });
    const visitor = visit('/magic-link?token=t1');
    expect((await GET(visitor)).headers.get('location')).toBe('/login/code');
    expect(setCookie(visitor.cookies, MFA_CHALLENGE_COOKIE)).toMatch(/HttpOnly/i);
  });
});

describe('POST /refresh', () => {
  const REFRESH = '/api/v1/auth/refresh';

  it('rotates even while the access token is still good', async () => {
    succeed(REFRESH, SESSION);
    const visitor = visit('/refresh', { method: 'POST', cookie: 'rekey_access=a1; rekey_refresh=r1' });
    const res = await POST(visitor);
    expect(await res.json()).toEqual({ accessToken: 'access-secret', expiresAt: SESSION.accessTokenExpiresAt });
    expect(setCookie(visitor.cookies, 'rekey_refresh')).toContain('refresh-secret');
  });

  it('refuses another site, and clears the cookies without a refresh cookie', async () => {
    const foreign = visit('/refresh', {
      method: 'POST',
      cookie: 'rekey_refresh=r1',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect((await POST(foreign)).status).toBe(403);
    expect(calls).toEqual([]);

    const empty = visit('/refresh', { method: 'POST' });
    expect((await POST(empty)).status).toBe(401);
    expect(setCookie(empty.cookies, 'rekey_refresh')).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  it('hands over the token the middleware rotated a moment ago, without rotating twice', async () => {
    succeed(REFRESH, SESSION);
    succeed('/api/v1/users/me/', USER);
    const visitor = visit('/refresh', { method: 'POST', cookie: 'rekey_refresh=r1' });
    const res = await rekeyMiddleware(config)(visitor, () => POST(visitor));
    expect(await res.json()).toMatchObject({ accessToken: 'access-secret' });
    expect(calls.filter((c) => c.path === REFRESH)).toHaveLength(1);
  });

  it('keeps the session when the middleware lost a race for the token', async () => {
    fail(REFRESH, 401, 'REFRESH_TOKEN_RACED');
    const visitor = visit('/refresh', { method: 'POST', cookie: 'rekey_refresh=r1' });
    const res = await rekeyMiddleware(config)(visitor, () => POST(visitor));
    expect(res.status).toBe(409);
    expect(calls.filter((c) => c.path === REFRESH)).toHaveLength(1);
    expect(setCookie(visitor.cookies, 'rekey_refresh')).toBe('');
  });
});

describe('session and sign-out', () => {
  it('answers the user without a token, and null when signed out', async () => {
    succeed('/api/v1/users/me/', USER);
    const body = await (await GET(visit('/session', { cookie: 'rekey_access=access-secret' }))).text();
    expect(JSON.parse(body)).toEqual({ user: USER });
    expect(await (await GET(visit('/session'))).json()).toEqual({ user: null });
  });

  it('revokes the token and clears the cookies', async () => {
    succeed('/api/v1/auth/sign-out', { signedOut: true });
    const visitor = visit('/sign-out', { method: 'POST', cookie: 'rekey_refresh=r1' });
    expect((await POST(visitor)).status).toBe(200);
    expect(calls[0]!.body).toEqual({ refreshToken: 'r1' });
    expect(setCookie(visitor.cookies, 'rekey_refresh')).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

it('answers an unknown path with a JSON 404', async () => {
  expect((await GET(visit('/nope'))).status).toBe(404);
});
