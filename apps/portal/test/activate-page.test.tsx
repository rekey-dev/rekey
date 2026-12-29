/**
 * Typing the code a CLI or TV shows: the code survives signing in, the page
 * shows what is asking and warns about codes someone else sent, and Allow and
 * Deny answer through the API.
 */

import { renderToStaticMarkup } from 'react-dom/server';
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

const state = { signedIn: false };
vi.mock('@/lib/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config')>()),
  getPortalConfig: async () => ({
    slug: 'acme',
    name: 'Acme',
    publishableKey: 'pk_test',
    billingSubject: 'user',
    billingEnabled: true,
    branding: { displayName: 'Acme Tools' },
    auth: { password: true, magicLink: true, mfaRequired: false },
  }),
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
  notFound: () => {
    throw new Error('NOT FOUND');
  },
}));

const client = { signIn: vi.fn(), signOut: vi.fn() };
vi.mock('@/lib/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session')>()),
  portalClientFor: async () => client,
  getPortalUser: async () => (state.signedIn ? { accessToken: 'at', user: { email: 'ada@example.com' } } : null),
}));

const session = await import('@/lib/session');
const { signInAction } = await import('@/lib/actions');
const { signInReturnPage } = await import('@/lib/sign-in-return');
const { allowDeviceAction, denyDeviceAction, switchAccountForDeviceAction } = await import('@/lib/activate-actions');
const { default: ActivatePage } = await import('@/app/(portal)/[slug]/activate/page');

const CODE = 'WDJBMJHT';
const HERE = `/acme/activate?user_code=${CODE}`;

async function redirectOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    const m = /^REDIRECT (.*)$/.exec((err as Error).message);
    if (m) return m[1]!;
    throw err;
  }
  throw new Error('no redirect');
}

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const answers = (status: number, body: unknown) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(status, body));
const sentTo = (spy: ReturnType<typeof answers>) => {
  const [url, init] = spy.mock.calls[0]!;
  return { path: new URL(String(url)).pathname, body: JSON.parse(String(init!.body)), headers: init!.headers };
};

const PREVIEW = {
  user_code: 'WDJB-MJHT',
  client_id: 'cid',
  client_name: 'Desk <b>CLI</b>',
  scope: 'openid mcp:account',
  resource: null,
  account: { email: 'ada@example.com' },
  organizations: [{ id: 'org_1', name: 'Crew', role: 'MEMBER' }],
};

const page = async (sp: Record<string, string> = { user_code: CODE }): Promise<string> =>
  renderToStaticMarkup(await ActivatePage({ params: Promise.resolve({ slug: 'acme' }), searchParams: Promise.resolve(sp) }));

beforeEach(() => {
  jar.clear();
  state.signedIn = true;
  jar.set(session.ACCESS, { value: 'at', options: { maxAge: 900 } });
});
afterEach(() => vi.restoreAllMocks());

describe('the code across signing in', () => {
  it('sends a signed-out visitor to sign in, and back with the code', async () => {
    state.signedIn = false;
    expect(await redirectOf(() => page({ user_code: 'wdjb-mjht' }))).toBe(`/acme/login?return=activate%3A${CODE}`);
    expect(await redirectOf(() => page({}))).toBe('/acme/login?return=activate');
    client.signIn.mockResolvedValue({ mfaRequired: false, accessToken: 'at2', refreshToken: 'rt2' });
    const signIn = (back: string) => signInAction('acme', form({ email: 'a@x.co', password: 'pw', return: back }));
    expect(await redirectOf(() => signIn(`activate:${CODE}`))).toBe(HERE);
    expect(await redirectOf(() => signIn('activate'))).toBe('/acme/activate');
  });

  it('remembers nothing but the letters a code can hold', () => {
    for (const bad of ['activate:', 'activate:../x', `activate:${CODE}/`, `activate:${CODE}\n`, 'activate:AEIOUAEI']) {
      expect(signInReturnPage(bad)).toBeNull();
    }
  });
});

describe('the page', () => {
  it('asks for a code, and again when it cannot be one, without calling the API', async () => {
    const spy = answers(200, PREVIEW);
    expect(await page({})).toContain('Enter the code on your device');
    expect(await page({ user_code: 'hello' })).toContain('That code is wrong');
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows the code, the app’s own name as a claim, what it could do, and the warning', async () => {
    const spy = answers(200, PREVIEW);
    const html = await page();
    expect(sentTo(spy)).toMatchObject({
      path: '/api/v1/mcp/acme/oauth/device/preview',
      body: { user_code: CODE },
      headers: { 'x-rekey-caller-secret': 'portal-secret', 'X-Rekey-User-Token': 'at' },
    });
    expect(html).toContain('WDJB-MJHT');
    expect(html).toContain('Desk &lt;b&gt;CLI&lt;/b&gt;');
    expect(html).toContain('Apps choose their own names and nobody checks them');
    expect(html).toContain('Know which account is yours');
    expect(html).toContain('ada@example.com');
    expect(html).toContain('Crew');
    expect(html).toContain('Continue only if you started this yourself, on your own device.');
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

  it('names the MCP server the device wants to use, and its host', async () => {
    answers(200, {
      ...PREVIEW,
      scope: '',
      resource: { uri: 'https://mcp.acme.example/mcp', name: 'Acme Notes', description: null, scopes: [] },
    });
    const html = await page();
    expect(html).toContain('Let an app on another device use Acme Notes as you?');
    expect(html).toContain('>mcp.acme.example</span>');
  });

  it.each([
    [400, 'DEVICE_USER_CODE_INVALID', 'That code is wrong'],
    [429, 'RATE_LIMITED', 'Too many attempts'],
    [404, 'DEVICE_AUTHORIZATION_DISABLED', 'Signing in with a code is not available'],
    [403, 'AUTHORIZATION_NEEDS_DEVICE_SESSION', 'This device cannot be approved here'],
    [401, 'USER_TOKEN_INVALID', 'Sign in again to continue'],
  ])('explains a %i %s', async (status, code, words) => {
    answers(status, { error: { code } });
    const html = await page();
    expect(html).toContain(words);
    expect(html).not.toContain('>Allow<');
  });
});

describe('answering', () => {
  it('Allow and Deny send the answer and say what happened', async () => {
    const allow = answers(200, { allowed: true });
    expect(await redirectOf(() => allowDeviceAction('acme', CODE, form({ organization: 'org_1' })))).toBe('/acme/activate?done=allowed');
    expect(sentTo(allow)).toMatchObject({
      path: '/api/v1/mcp/acme/oauth/device/answer',
      body: { user_code: CODE, allow: true, organization_id: 'org_1' },
    });
    vi.restoreAllMocks();
    const deny = answers(200, { allowed: false });
    expect(await redirectOf(() => denyDeviceAction('acme', CODE))).toBe('/acme/activate?done=denied');
    expect(sentTo(deny).body).toEqual({ user_code: CODE, allow: false });
    expect(await page({ done: 'allowed' })).toContain('You can go back to your device');
    expect(await page({ done: 'denied' })).toContain('Nothing was shared');
  });

  it('comes back to the page with the reason when the API refuses', async () => {
    answers(400, { error: { code: 'DEVICE_USER_CODE_INVALID' } });
    expect(await redirectOf(() => allowDeviceAction('acme', CODE, form({})))).toBe(`${HERE}&error=DEVICE_USER_CODE_INVALID`);
    expect(await redirectOf(() => denyDeviceAction('acme', '../x'))).toBe('/acme/activate');
  });

  it('"Not you?" signs out and comes back to the same code', async () => {
    jar.set(session.REFRESH, { value: 'rt', options: { maxAge: 900 } });
    client.signOut.mockResolvedValueOnce(undefined);
    expect(await redirectOf(() => switchAccountForDeviceAction('acme', CODE))).toBe(`/acme/login?return=activate%3A${CODE}`);
    expect(client.signOut).toHaveBeenCalledWith('rt');
    expect(jar.get(session.SIGN_IN_RETURN)?.value).toBe(`activate:${CODE}`);
  });
});
