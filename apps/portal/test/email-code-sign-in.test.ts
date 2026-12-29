/**
 * What the portal's code form does with each answer the API can give. The
 * address stays in a cookie, and the page never learns whether it has an account.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Cookie = { value: string; options: Record<string, unknown> };
const jar = new Map<string, Cookie>();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const c = jar.get(name);
      return c && c.options.maxAge !== 0 ? { name, value: c.value } : undefined;
    },
    set: (name: string, value: string, options: Record<string, unknown>) => {
      jar.set(name, { value, options });
    },
  }),
  headers: async () => new Headers({ host: 'portal.example', 'x-forwarded-proto': 'https' }),
}));
vi.mock('@/lib/config', () => ({
  getPortalConfig: async () => ({ slug: 'acme', publishableKey: 'rp_pub_test', billingSubject: 'user' }),
  PortalConfigUnavailableError: class extends Error {},
}));
vi.mock('@/lib/env', () => ({ portalBaseUrl: () => 'https://portal.example', rekeyApiUrl: () => 'https://api.example' }));
vi.mock('@/lib/client-ip', () => ({
  API_TIMEOUT_MS: 1000,
  forwardedClientHeaders: async () => ({}),
  publishableKeyCallHeaders: async () => ({ 'x-rekey-caller-secret': 'portal-secret' }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const session = await import('@/lib/session');
const { requestSignInCodeAction, signInWithCodeAction } = await import('@/lib/email-code-actions');

const calls: Array<{ path: string; body: Record<string, unknown> }> = [];

function answer(status: number, body: unknown): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(body), { status });
  });
}

async function redirectOf(
  action: (slug: string, form: FormData) => Promise<void>,
  fields: Record<string, string>,
): Promise<string> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  try {
    await action('acme', form);
  } catch (err) {
    const m = /^REDIRECT (.*)$/.exec((err as Error).message);
    if (m) return m[1]!;
    throw err;
  }
  throw new Error('no redirect');
}

const holdEmail = () => jar.set(session.SIGN_IN_EMAIL, { value: 'a@example.com', options: {} });

beforeEach(() => {
  jar.clear();
  calls.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe('asking for a code', () => {
  it('goes to the code step with the address in a cookie that lasts as long as the code', async () => {
    answer(200, { success: true, data: { emailSent: true, expiresInSeconds: 600 } });
    const to = await redirectOf(requestSignInCodeAction, { email: ' a@example.com ', return: 'devices' });
    expect(to).toBe('/acme/login?step=code');
    expect(calls).toEqual([{ path: '/api/v1/auth/email-code/start', body: { email: 'a@example.com' } }]);
    expect(jar.get(session.SIGN_IN_EMAIL)).toMatchObject({ value: 'a@example.com', options: { httpOnly: true, maxAge: 600 } });
    expect(jar.get(session.SIGN_IN_RETURN)?.value).toBe('devices');
  });

  it('keeps the page to return to when a new code is requested', async () => {
    jar.set(session.SIGN_IN_RETURN, { value: 'devices', options: {} });
    answer(200, { success: true, data: { emailSent: true, expiresInSeconds: 600 } });
    expect(await redirectOf(requestSignInCodeAction, { email: 'a@example.com', again: '1' })).toBe(
      '/acme/login?step=code&code=sent',
    );
    expect(jar.get(session.SIGN_IN_RETURN)?.value).toBe('devices');
  });

  it('says when it was throttled', async () => {
    answer(429, { error: { code: 'RATE_LIMITED', retryAfterSeconds: 60 } });
    expect(await redirectOf(requestSignInCodeAction, { email: 'a@example.com' })).toBe(
      '/acme/login?link_error=RATE_LIMITED&retry=60',
    );
  });
});

describe('entering a code', () => {
  it('signs in and forgets the address', async () => {
    holdEmail();
    answer(200, { success: true, data: { mfaRequired: false, accessToken: 'at', refreshToken: 'rt' } });
    expect(await redirectOf(signInWithCodeAction, { code: '123456' })).toMatch(/^\/acme/);
    expect(calls).toEqual([
      { path: '/api/v1/auth/email-code/verify', body: { email: 'a@example.com', code: '123456' } },
    ]);
    expect(jar.get(session.ACCESS)?.value).toBe('at');
    expect(jar.get(session.SIGN_IN_EMAIL)?.value).toBe('');
  });

  it('goes on to the second factor for an account that has one', async () => {
    holdEmail();
    answer(200, { success: true, data: { mfaRequired: true, mfaChallengeToken: 'challenge' } });
    expect(await redirectOf(signInWithCodeAction, { code: '123456' })).toBe('/acme/login?step=mfa');
  });

  it.each([
    [401, 'SIGN_IN_CODE_INVALID', '/acme/login?step=code&error=SIGN_IN_CODE_INVALID'],
    [429, 'RATE_LIMITED', '/acme/login?step=code&error=RATE_LIMITED'],
    [403, 'END_USER_BANNED', '/acme/login?error=END_USER_BANNED'],
  ])('after %i %s goes to %s', async (status, code, path) => {
    holdEmail();
    answer(status, { error: { code } });
    expect(await redirectOf(signInWithCodeAction, { code: '000000' })).toBe(path);
  });

  it('asks the API nothing once the address has expired', async () => {
    answer(200, {});
    expect(await redirectOf(signInWithCodeAction, { code: '123456' })).toBe('/acme/login?step=code');
    expect(calls).toEqual([]);
  });
});
