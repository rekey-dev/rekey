/** `createRekeyAuthHandler()`, driven with the real `@rekey.dev/node` client against a stubbed API. */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

interface Written {
  value: string;
  httpOnly?: boolean;
  sameSite?: string;
  secure?: boolean;
  maxAge?: number;
}

const sent = new Map<string, string>();
const written = new Map<string, Written>();
const jar = {
  get: (name: string) => {
    const value = written.has(name) ? written.get(name)!.value : sent.get(name);
    return value === undefined ? undefined : { name, value };
  },
  set: (name: string, value: string, options: Omit<Written, 'value'> = {}) =>
    void written.set(name, { value, ...options }),
  delete: (name: string) => void written.set(name, { value: '', maxAge: 0 }),
};
let host = 'app.example';
vi.mock('next/headers', () => ({
  cookies: async () => jar,
  headers: async () => new Headers({ host }),
}));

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
  answers.set(path, { status, body: { success: false, error: { code, message: `raw text about ${code}` } } });

const { createRekeyAuthHandler, MFA_CHALLENGE_COOKIE } = await import('../src/server.js');
const { rekeyMiddleware } = await import('../src/middleware.js');

const USER = { id: 'u1', email: 'a@b.c' };
const SESSION = {
  mfaRequired: false,
  endUser: USER,
  accessToken: 'access-secret',
  accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
  refreshToken: 'refresh-secret',
};
const CHALLENGE = { mfaRequired: true, endUser: USER, mfaChallengeToken: 'challenge-secret' };

const handler = createRekeyAuthHandler({
  afterSignIn: '/dashboard',
  afterVerify: '/verified',
  errorPath: '/login',
  mfaPath: '/login/code',
});

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return handler.GET(new Request(`https://app.example/api/auth${path}`, { headers: { host, ...headers } }));
}
function post(path: string, headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }): Promise<Response> {
  return handler.POST(new Request(`https://app.example/api/auth${path}`, { method: 'POST', headers: { host, ...headers } }));
}
const location = (res: Response) => res.headers.get('location') ?? '';

let seq = 0;
beforeEach(() => {
  sent.clear();
  written.clear();
  calls.length = 0;
  answers.clear();
  host = 'app.example';
  process.env.REKEY_URL = 'https://api.example.test';
  process.env.REKEY_SECRET = 'rp_test_x';
  delete process.env.REKEY_COOKIE_SECURE;
});

/** Move what the last response wrote into the browser. */
function nextRequest(): void {
  for (const [name, { value }] of written) {
    if (value === '') sent.delete(name);
    else sent.set(name, value);
  }
  written.clear();
  calls.length = 0;
}

async function startedSignIn(query = ''): Promise<string> {
  succeed('/api/v1/auth/oauth/google/start', { authorizationUrl: 'https://provider.example/authorize' });
  await get(`/oauth/google${query}`);
  const { state } = calls[0]!.body;
  nextRequest();
  return String(state);
}

describe('GET /oauth/:provider', () => {
  it('sends the browser to the provider with a state and PKCE challenge this browser holds', async () => {
    succeed('/api/v1/auth/oauth/google/start', { authorizationUrl: 'https://provider.example/authorize' });
    const res = await get('/oauth/google?returnTo=%2Freports');
    expect(res.status).toBe(303);
    expect(location(res)).toBe('https://provider.example/authorize');

    const cookie = written.get('rekey_oauth_state')!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'lax', secure: true, maxAge: 600 });
    const held = JSON.parse(cookie.value) as { state: string; verifier: string; returnTo: string };
    expect(calls[0]!.body.state).toBe(held.state);
    expect(calls[0]!.body.codeChallenge).toBe(createHash('sha256').update(held.verifier).digest('base64url'));
    expect(held.state.length).toBeGreaterThanOrEqual(43);
    expect(held.returnTo).toBe('/reports');
  });

  it('drops Secure on localhost only', async () => {
    host = 'localhost:3000';
    succeed('/api/v1/auth/oauth/google/start', { authorizationUrl: 'https://provider.example/authorize' });
    await get('/oauth/google');
    expect(written.get('rekey_oauth_state')!.secure).toBe(false);
  });

  it('names this route as the redirect URI when baseUrl is set', async () => {
    succeed('/api/v1/auth/oauth/google/start', { authorizationUrl: 'https://provider.example/authorize' });
    const withBase = createRekeyAuthHandler({ baseUrl: 'https://app.example/' });
    await withBase.GET(new Request('https://app.example/api/auth/oauth/google', { headers: { host } }));
    expect(calls[0]!.body.redirectUri).toBe('https://app.example/api/auth/callback/google');
  });

  it('lands a refused start on the error page with only the code', async () => {
    fail('/api/v1/auth/oauth/google/start', 400, 'OAUTH_PROVIDER_NOT_CONFIGURED');
    expect(location(await get('/oauth/google'))).toBe('/login?error=OAUTH_PROVIDER_NOT_CONFIGURED');
    expect(written.has('rekey_oauth_state')).toBe(false);
  });

  it('starts nothing for a prefetch', async () => {
    expect((await get('/oauth/google', { 'next-router-prefetch': '1' })).status).toBe(204);
    expect(calls).toEqual([]);
  });
});

describe('GET /callback/:provider', () => {
  const CALLBACK = '/api/v1/auth/oauth/google/callback';

  it('exchanges the code with the verifier and starts the session', async () => {
    const state = await startedSignIn('?returnTo=%2Freports%3Ftab%3D2');
    const { verifier } = JSON.parse(sent.get('rekey_oauth_state')!) as { verifier: string };
    succeed(CALLBACK, SESSION);
    const res = await get(`/callback/google?code=c1&state=${state}`);

    expect(calls[0]!.body).toEqual({ code: 'c1', codeVerifier: verifier });
    expect(location(res)).toBe('/reports?tab=2');
    expect(written.get('rekey_access')).toMatchObject({ value: 'access-secret', httpOnly: true, sameSite: 'lax', secure: true });
    expect(written.get('rekey_refresh')).toMatchObject({ value: 'refresh-secret', httpOnly: true, sameSite: 'lax', secure: true });
    expect(written.get('rekey_oauth_state')).toMatchObject({ value: '', maxAge: 0 });
    res.headers.forEach((value) => expect(value).not.toContain('secret'));
  });

  it.each(['//evil.example', 'https://evil.example', '/\\evil.example', '/..//evil.example'])(
    'does not follow returnTo=%s',
    async (returnTo) => {
      const state = await startedSignIn(`?returnTo=${encodeURIComponent(returnTo)}`);
      succeed(CALLBACK, SESSION);
      expect(location(await get(`/callback/google?code=c1&state=${state}`))).toBe('/dashboard');
    },
  );

  it('checks returnTo again when it reads it back from the cookie', async () => {
    const state = await startedSignIn();
    const held = JSON.parse(sent.get('rekey_oauth_state')!) as object;
    sent.set('rekey_oauth_state', JSON.stringify({ ...held, returnTo: '//evil.example' }));
    succeed(CALLBACK, SESSION);
    expect(location(await get(`/callback/google?code=c1&state=${state}`))).toBe('/dashboard');
  });

  it('refuses another state, and spends the attempt', async () => {
    const state = await startedSignIn();
    const res = await get(`/callback/google?code=c1&state=${state.slice(0, -1)}!`);
    expect(location(res)).toBe('/login?error=OAUTH_STATE_MISMATCH');
    expect(calls).toEqual([]);
    expect(written.get('rekey_oauth_state')!.value).toBe('');
  });

  it('refuses a browser that did not start the sign-in', async () => {
    expect(location(await get('/callback/google?code=c1&state=abc'))).toBe('/login?error=OAUTH_STATE_MISMATCH');
    expect(calls).toEqual([]);
  });

  it('refuses a state started for another provider', async () => {
    const state = await startedSignIn();
    expect(location(await get(`/callback/github?code=c1&state=${state}`))).toBe('/login?error=OAUTH_STATE_MISMATCH');
  });

  it('never repeats the provider’s own error text', async () => {
    const state = await startedSignIn();
    const res = await get(`/callback/google?error=access_denied&error_description=Hello&state=${state}`);
    expect(location(res)).toBe('/login?error=OAUTH_CANCELED');
  });

  it('keeps an MFA challenge in an httpOnly cookie and asks for the code', async () => {
    const state = await startedSignIn('?returnTo=%2Freports');
    succeed(CALLBACK, CHALLENGE);
    const res = await get(`/callback/google?code=c1&state=${state}`);
    expect(location(res)).toBe('/login/code?returnTo=%2Freports');
    expect(written.get(MFA_CHALLENGE_COOKIE)).toMatchObject({
      value: 'challenge-secret',
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      maxAge: 300,
    });
    expect(written.has('rekey_access')).toBe(false);
  });
});

describe('POST /callback/:provider', () => {
  it("turns Apple's cross-site form post into the checked GET, passing only code, state and error", async () => {
    const res = await handler.POST(
      new NextRequest('https://app.example/api/auth/callback/apple', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'cross-site' },
        body: new URLSearchParams({ code: 'c1', state: 's1', user: '{"name":"x"}' }).toString(),
      }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/api/auth/callback/apple?code=c1&state=s1');
    expect(res.headers.get('set-cookie')).toBeNull();
  });
});

describe('GET /magic-link', () => {
  it('signs in and follows returnTo', async () => {
    succeed('/api/v1/auth/magic-link/verify', SESSION);
    const res = await get('/magic-link?token=t1&returnTo=%2Freports');
    expect(calls[0]!.body).toEqual({ token: 't1' });
    expect(location(res)).toBe('/reports');
    expect(written.get('rekey_refresh')!.value).toBe('refresh-secret');
  });

  it('lands a spent link on the error page', async () => {
    fail('/api/v1/auth/magic-link/verify', 401, 'MAGIC_LINK_USED');
    expect(location(await get('/magic-link?token=t1'))).toBe('/login?error=MAGIC_LINK_USED');
    expect(written.size).toBe(0);
  });

  it('does not spend the link for a HEAD request', async () => {
    const res = await handler.GET(new Request('https://app.example/api/auth/magic-link?token=t1', { method: 'HEAD' }));
    expect(res.status).toBe(204);
    expect(calls).toEqual([]);
  });
});

describe('GET /verify-email', () => {
  it('says whether it worked', async () => {
    succeed('/api/v1/auth/verify-email', { verified: true, endUser: USER });
    expect(location(await get('/verify-email?token=t1'))).toBe('/verified?verified=true');
    fail('/api/v1/auth/verify-email', 401, 'EMAIL_VERIFICATION_TOKEN_EXPIRED');
    expect(location(await get('/verify-email?token=t2'))).toBe(
      '/verified?verified=false&error=EMAIL_VERIFICATION_TOKEN_EXPIRED',
    );
  });
});

describe('POST /refresh', () => {
  const REFRESH = '/api/v1/auth/refresh';
  beforeEach(() => sent.set('rekey_refresh', `r_${++seq}`));

  it('rotates and answers what `<RekeyProvider refreshUrl>` reads, without the refresh token', async () => {
    succeed(REFRESH, SESSION);
    const res = await post('/refresh');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ accessToken: 'access-secret', expiresAt: SESSION.accessTokenExpiresAt });
    expect(written.get('rekey_refresh')).toMatchObject({ value: 'refresh-secret', httpOnly: true });
  });

  it.each([
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
    ['a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
    ['another Origin', { origin: 'https://evil.example' }],
    ['an opaque Origin', { origin: 'null' }],
    ['neither header', {}],
  ])('refuses %s without touching the token', async (_label, headers) => {
    const res = await post('/refresh', headers as Record<string, string>);
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
    expect(written.size).toBe(0);
  });

  it('takes a matching Origin from a browser without Sec-Fetch-Site', async () => {
    succeed(REFRESH, SESSION);
    expect((await post('/refresh', { origin: 'https://app.example' })).status).toBe(200);
  });

  it('answers 401 and clears the cookies when there is no refresh cookie', async () => {
    sent.clear();
    const res = await post('/refresh');
    expect(res.status).toBe(401);
    expect(written.get('rekey_access')!.value).toBe('');
    expect(written.get('rekey_refresh')!.value).toBe('');
  });

  it('answers 401 and clears the cookies when the token is finished', async () => {
    fail(REFRESH, 401, 'REFRESH_TOKEN_REVOKED');
    expect((await post('/refresh')).status).toBe(401);
    expect(written.get('rekey_refresh')!.value).toBe('');
  });

  it.each([
    [429, 'RATE_LIMITED', 503],
    [401, 'REFRESH_TOKEN_RACED', 409],
  ])('keeps the session on %s %s and answers %s, not signed out', async (status, code, answered) => {
    fail(REFRESH, status, code);
    const res = await post('/refresh');
    expect(res.status).toBe(answered);
    expect(res.headers.get('retry-after')).not.toBeNull();
    expect(written.has('rekey_refresh')).toBe(false);
  });

  it('on GET is the route the middleware repairs a stale session through', async () => {
    succeed(REFRESH, SESSION);
    const cookie = `rekey_refresh=${sent.get('rekey_refresh')}`;
    const res = await get('/refresh?next=%2Freports', { cookie });
    expect(location(res)).toBe('/reports');
    expect(res.headers.getSetCookie().join()).toContain('rekey_refresh=refresh-secret');
  });
});

describe('POST /sign-out', () => {
  it('revokes the token and clears the cookies', async () => {
    sent.set('rekey_refresh', 'r1');
    succeed('/api/v1/auth/sign-out', { signedOut: true });
    const res = await post('/sign-out');
    expect(await res.json()).toEqual({ signedOut: true });
    expect(calls[0]!.body).toEqual({ refreshToken: 'r1' });
    expect(written.get('rekey_refresh')!.value).toBe('');
  });

  it('redirects a form, and refuses another site', async () => {
    const form = { accept: 'text/html,*/*', 'sec-fetch-site': 'same-origin' };
    expect(location(await post('/sign-out', form))).toBe('/');
    sent.set('rekey_refresh', 'r1');
    expect((await post('/sign-out', { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe('GET /session', () => {
  it('answers the user and no token', async () => {
    sent.set('rekey_access', 'access-secret');
    succeed('/api/v1/users/me/', USER);
    const body = await (await get('/session')).text();
    expect(JSON.parse(body)).toEqual({ user: USER });
    expect(body).not.toContain('secret');
  });

  it('does not call an API failure signed out', async () => {
    sent.set('rekey_access', 'access-secret');
    fail('/api/v1/users/me/', 500, 'INTERNAL_ERROR');
    expect((await get('/session')).status).toBe(503);
  });

  it('answers null when signed out', async () => {
    expect(await (await get('/session')).json()).toEqual({ user: null });
  });

  it('spends no token for a page another site opened', async () => {
    sent.set('rekey_refresh', 'r1');
    expect((await get('/session', { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe('anything else', () => {
  it('is a JSON 404, or a 405 for the wrong method', async () => {
    for (const path of ['/nope', '/x/session', '/oauth', '/oauth/google/extra']) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type')).toContain('json');
    }
    expect((await get('/sign-out')).status).toBe(405);
  });
});

describe('rekeyMiddleware({ authHandlerPath })', () => {
  const middleware = rekeyMiddleware({ authHandlerPath: '/api/auth', publicRoutes: ['/'] });
  const page = (path: string) =>
    middleware(new NextRequest(`https://app.example${path}`, { headers: { cookie: 'rekey_refresh=r1' } }));

  it('lets an emailed link through while an old session is stale', () => {
    expect(page('/api/auth/magic-link?token=t1').headers.get('location')).toBeNull();
  });

  it('repairs a stale page load through the handler', () => {
    expect(new URL(location(page('/dashboard'))).pathname).toBe('/api/auth/refresh');
  });
});
