/**
 * More than one redirect URI per sign-in provider: a website and a desktop app
 * on one Application. The default stays the default, any listed address may be
 * named, and an address on the user's own computer needs PKCE.
 */

import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __resetForTests as resetDiscovery } from '../src/modules/oauth/providers/oidc.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const WEBSITE = 'https://app.example/oauth/callback';
const DESKTOP = 'http://127.0.0.1:47613/oauth/callback';
const ISSUER = 'https://issuer.example';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const PROVIDERS = ['google', 'github', 'microsoft', 'discord', 'gitlab', 'slack', 'oidc'] as const;

type Provider = (typeof PROVIDERS)[number];
type Res = Awaited<ReturnType<FastifyInstance['inject']>>;
const errorCode = (res: Res): string => (res.json().error as { code: string }).code;

/** Bodies the providers' token endpoints received, and the nonce the id_token carries back. */
let tokenBodies: string[] = [];
let returnedNonce: string | undefined;
let issuerPkce = true;

function idToken(): string {
  const claims = {
    iss: ISSUER,
    aud: 'client-id',
    exp: Math.floor(Date.now() / 1000) + 600,
    sub: 'subject-1',
    email: 'person@example.com',
    email_verified: true,
    ...(returnedNonce !== undefined && { nonce: returnedNonce }),
  };
  return `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
}

function answer(url: string, init?: RequestInit): unknown {
  if (url.includes('.well-known')) {
    return {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      ...(issuerPkce && { code_challenge_methods_supported: ['S256'] }),
    };
  }
  if (init?.method === 'POST') {
    tokenBodies.push(String(init.body));
    return { access_token: 'at', id_token: idToken() };
  }
  if (url.endsWith('/user/emails')) return [{ email: 'person@example.com', primary: true, verified: true }];
  return { id: 7, email: 'person@example.com', verified: true };
}

describe('additional OAuth redirect URIs', () => {
  let app: FastifyInstance;
  let appId: string;
  let liveKey: string;
  let operator: Record<string, string>;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDiscovery();
  });

  beforeEach(async () => {
    tokenBodies = [];
    returnedNonce = undefined;
    issuerPkce = true;
    const slug = `oar-${Math.random().toString(36).slice(2, 8)}`;
    const token = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    operator = { authorization: `Bearer ${token}` };
    appId = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers: operator, payload: { name: slug, slug } })
      .then((r) => (r.json().data as { id: string }).id);
    liveKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${appId}/api-keys`,
        headers: operator,
        payload: { name: 'k', mode: 'live', scopes: ['*'] },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) =>
        new Response(JSON.stringify(answer(String(url), init)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
  });

  const configure = (provider: Provider, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${appId}/oauth-config/${provider}`,
      headers: operator,
      payload: {
        clientId: 'client-id',
        clientSecret: 'secret',
        redirectUri: WEBSITE,
        ...(provider === 'oidc' && { issuerUrl: ISSUER }),
        ...extra,
      },
    });
  const post = (path: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/auth/oauth/${path}`,
      headers: { authorization: `Bearer ${liveKey}`, ...headers },
      payload,
    });
  const stored = async (provider: Provider) =>
    ((await prisma.application.findUniqueOrThrow({ where: { id: appId } })).oauthConfig as Record<
      string,
      { additionalRedirectUris?: string[] }
    >)[provider]!.additionalRedirectUris;

  describe.each(PROVIDERS)('%s', (provider) => {
    it('signs in from the website by default and from the desktop app with PKCE', async () => {
      expect((await configure(provider, { additionalRedirectUris: [DESKTOP] })).statusCode).toBe(200);

      const web = await post(`${provider}/start`, { state: 's' });
      const webUrl = new URL((web.json().data as { authorizationUrl: string }).authorizationUrl);
      expect(webUrl.searchParams.get('redirect_uri')).toBe(WEBSITE);
      expect(webUrl.searchParams.has('code_challenge')).toBe(false);
      expect((await post(`${provider}/callback`, { code: 'c' })).statusCode).toBe(200);
      expect(decodeURIComponent(tokenBodies[0]!)).toContain(WEBSITE);
      expect(tokenBodies[0]).not.toContain('code_verifier');

      const desktop = await post(`${provider}/start`, { state: 's', redirectUri: DESKTOP, codeChallenge: CHALLENGE });
      expect(desktop.statusCode).toBe(200);
      const url = new URL((desktop.json().data as { authorizationUrl: string }).authorizationUrl);
      expect(url.searchParams.get('redirect_uri')).toBe(DESKTOP);
      expect(url.searchParams.get('code_challenge')).toBe(CHALLENGE);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      returnedNonce = url.searchParams.get('nonce') ?? undefined;
      const done = await post(`${provider}/callback`, { code: 'c', redirectUri: DESKTOP, codeVerifier: VERIFIER });
      expect(done.statusCode).toBe(200);
      expect(decodeURIComponent(tokenBodies[1]!)).toContain(DESKTOP);
      expect(tokenBodies[1]).toContain(VERIFIER);
    });

    it('refuses an address that is not listed, before the provider is asked', async () => {
      await configure(provider, { additionalRedirectUris: [DESKTOP] });
      for (const redirectUri of ['https://evil.example/cb', `${DESKTOP}/`, 'http://127.0.0.1:47614/oauth/callback']) {
        for (const res of [
          await post(`${provider}/start`, { state: 's', redirectUri, codeChallenge: CHALLENGE }),
          await post(`${provider}/callback`, { code: 'c', redirectUri, codeVerifier: VERIFIER }),
        ]) {
          expect(res.statusCode).toBe(400);
          expect(errorCode(res)).toBe('OAUTH_REDIRECT_URI_NOT_ALLOWED');
          expect((res.json().error as { fix: string }).fix).toContain('Additional redirect URIs');
        }
      }
      expect(tokenBodies).toEqual([]);
    });

    it('stores only https addresses and http ones on this computer', async () => {
      for (const uri of [
        'http://app.example/cb',
        'http://127.0.0.1.evil.example/cb',
        'http://localhost@evil.example/cb',
        'https://user:pw@app.example/cb',
        'https://app.example/cb#frag',
        'myapp://callback',
        'javascript:alert(1)',
      ]) {
        const res = await configure(provider, { additionalRedirectUris: [uri] });
        expect(res.statusCode, uri).toBe(400);
        expect(errorCode(res)).toBe('VALIDATION_ERROR');
      }
      const ok = ['https://beta.example/cb', DESKTOP, 'http://[::1]:47613/cb', 'http://localhost:47613/cb'];
      expect((await configure(provider, { additionalRedirectUris: ok })).json().data.additionalRedirectUris).toEqual(ok);
    });
  });

  it('keeps the list when a save leaves it out, and clears it with an empty one', async () => {
    await configure('google', { additionalRedirectUris: [DESKTOP] });
    expect((await configure('google')).json().data.additionalRedirectUris).toEqual([DESKTOP]);
    expect(await stored('google')).toEqual([DESKTOP]);
    await configure('google', { additionalRedirectUris: [] });
    expect(await stored('google')).toBeUndefined();
  });

  it('needs PKCE on both steps for an address on this computer, and not for an https one', async () => {
    await configure('google', { additionalRedirectUris: [DESKTOP, 'https://beta.example/cb'] });
    expect(errorCode(await post('google/start', { state: 's', redirectUri: DESKTOP }))).toBe('OAUTH_PKCE_REQUIRED');
    expect(errorCode(await post('google/callback', { code: 'c', redirectUri: DESKTOP }))).toBe('OAUTH_PKCE_REQUIRED');
    expect(tokenBodies).toEqual([]);
    expect((await post('google/start', { state: 's', redirectUri: 'https://beta.example/cb' })).statusCode).toBe(200);
    expect((await post('google/callback', { code: 'c', redirectUri: 'https://beta.example/cb' })).statusCode).toBe(200);
  });

  it('refuses to start with PKCE at an issuer that does not support it', async () => {
    issuerPkce = false;
    await configure('oidc', { additionalRedirectUris: [DESKTOP] });
    const res = await post('oidc/start', { state: 's', redirectUri: DESKTOP, codeChallenge: CHALLENGE });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe('OAUTH_PKCE_UNSUPPORTED');
  });

  it('refuses a Slack code started by another app on the same computer', async () => {
    await configure('slack', { additionalRedirectUris: [DESKTOP] });
    returnedNonce = CHALLENGE;
    const res = await post('slack/callback', { code: 'c', redirectUri: DESKTOP, codeVerifier: 'x'.repeat(43) });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe('OAUTH_CODE_VERIFIER_MISMATCH');
    expect(await prisma.endUser.count({ where: { applicationId: appId } })).toBe(0);
  });

  it('refuses a Slack code started with PKCE when the verifier is left out', async () => {
    await configure('slack');
    returnedNonce = CHALLENGE;
    expect(errorCode(await post('slack/callback', { code: 'c' }))).toBe('OAUTH_CODE_VERIFIER_MISMATCH');
  });

  it('says the provider refused the code, for a wrong verifier', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 })));
    for (const provider of ['google', 'github', 'discord'] as const) {
      await configure(provider, { additionalRedirectUris: [DESKTOP] });
      const res = await post(`${provider}/callback`, { code: 'c', redirectUri: DESKTOP, codeVerifier: 'x'.repeat(43) });
      expect(res.statusCode, provider).toBe(502);
      expect(errorCode(res)).toBe('OAUTH_TOKEN_EXCHANGE_FAILED');
    }
  });

  it('keeps the stored client secret on an edit that leaves it out', async () => {
    await configure('google', { clientSecret: 'first-secret' });
    const edited = await configure('google', { clientSecret: undefined, additionalRedirectUris: [WEBSITE] });
    expect(edited.statusCode, edited.body).toBe(200);
    expect((await post('google/callback', { code: 'c' })).statusCode).toBe(200);
    expect(tokenBodies.at(-1)).toContain('first-secret');
  });

  it('asks for the client secret on a first setup, and when the client or the issuer changes', async () => {
    const first = await configure('google', { clientSecret: undefined });
    expect(first.statusCode).toBe(400);
    expect(errorCode(first)).toBe('OAUTH_CLIENT_SECRET_REQUIRED');

    await configure('google');
    await configure('oidc');
    for (const [provider, change] of [
      ['google', { clientId: 'another-client' }],
      ['oidc', { issuerUrl: 'https://another.example' }],
    ] as const) {
      const before = await prisma.application.findUniqueOrThrow({ where: { id: appId } });
      const res = await configure(provider, { ...change, clientSecret: undefined });
      expect(errorCode(res), provider).toBe('OAUTH_CLIENT_SECRET_REQUIRED');
      expect((await prisma.application.findUniqueOrThrow({ where: { id: appId } })).oauthConfig).toEqual(before.oauthConfig);
      expect((await configure(provider, change)).statusCode).toBe(200);
    }
  });

  it('links a provider from the desktop app under the same rules', async () => {
    await configure('google', { additionalRedirectUris: [DESKTOP] });
    const session = await app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email: 'linker@example.com', password: 'pw-one-two-three', emailVerified: true },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    const user = { 'x-rekey-user-token': session };

    expect(errorCode(await post('google/link/start', { state: 's', redirectUri: DESKTOP }, user))).toBe(
      'OAUTH_PKCE_REQUIRED',
    );
    expect(
      errorCode(await post('google/link/start', { state: 's', redirectUri: 'https://evil.example/cb' }, user)),
    ).toBe('OAUTH_REDIRECT_URI_NOT_ALLOWED');
    const started = await post('google/link/start', { state: 's', redirectUri: DESKTOP, codeChallenge: CHALLENGE }, user);
    expect((started.json().data as { authorizationUrl: string }).authorizationUrl).toContain(CHALLENGE);
    expect(errorCode(await post('google/link/complete', { code: 'c', redirectUri: DESKTOP }, user))).toBe(
      'OAUTH_PKCE_REQUIRED',
    );
    const linked = await post('google/link/complete', { code: 'c', redirectUri: DESKTOP, codeVerifier: VERIFIER }, user);
    expect(linked.statusCode).toBe(200);
    expect(decodeURIComponent(tokenBodies[0]!)).toContain(DESKTOP);
  });
});
