/**
 * Sign in with Apple: a client secret signed per request, a form_post answer,
 * and an id_token checked against Apple's published keys. Nothing here reaches
 * Apple: `fetch` is a stub that plays its token and keys endpoints.
 */

import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const SERVICES_ID = 'com.example.signin';
const TEAM_ID = 'TEAM123456';
const KEY_ID = 'KEY1234567';
const REDIRECT = 'https://app.example/oauth/callback';
const APPLE = 'https://appleid.apple.com';
const RELAY = 'abc123@privaterelay.appleid.com';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

const seller = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8 = seller.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const apple = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;
const errorCode = (res: Res): string => (res.json().error as { code: string }).code;

let claims: Record<string, unknown>;
let signedBy: KeyObject;
let kid: string;
let tokenBodies: URLSearchParams[];
let keyFetches: number;

const now = (): number => Math.floor(Date.now() / 1000);

async function playApple(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url === `${APPLE}/auth/keys`) {
    keyFetches += 1;
    return Response.json({ keys: [{ ...apple.publicKey.export({ format: 'jwk' }), kid: 'apple-1', alg: 'RS256', use: 'sig' }] });
  }
  if (url === `${APPLE}/auth/token`) {
    tokenBodies.push(new URLSearchParams(String(init?.body)));
    return Response.json({ access_token: 'at', id_token: jwt.sign(claims, signedBy, { algorithm: 'RS256', keyid: kid }) });
  }
  throw new Error(`unexpected request to ${url}`);
}

describe('Sign in with Apple', () => {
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
  });

  beforeEach(async () => {
    claims = { iss: APPLE, aud: SERVICES_ID, exp: now() + 600, sub: '000123.abc', email: RELAY, email_verified: 'true' };
    signedBy = apple.privateKey;
    kid = 'apple-1';
    tokenBodies = [];
    keyFetches = 0;
    const slug = `apl-${Math.random().toString(36).slice(2, 8)}`;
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
    vi.stubGlobal('fetch', vi.fn(playApple));
  });

  const configure = (extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${appId}/oauth-config/apple`,
      headers: operator,
      payload: { clientId: SERVICES_ID, clientSecret: P8, teamId: TEAM_ID, keyId: KEY_ID, redirectUri: REDIRECT, ...extra },
    });
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/v1/auth/${path}`, headers: { authorization: `Bearer ${liveKey}` }, payload });
  const callback = (extra: Record<string, unknown> = {}) => post('oauth/apple/callback', { code: 'c', ...extra });
  const users = () => prisma.endUser.findMany({ where: { applicationId: appId } });

  it('asks Apple to post the code back and for the email address only', async () => {
    expect((await configure()).statusCode).toBe(200);
    const res = await post('oauth/apple/start', { state: 'st', codeChallenge: CHALLENGE });
    const url = new URL((res.json().data as { authorizationUrl: string }).authorizationUrl);
    expect(url.origin + url.pathname).toBe(`${APPLE}/auth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: SERVICES_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      response_mode: 'form_post',
      scope: 'email',
      state: 'st',
      nonce: CHALLENGE,
    });
  });

  it('signs the client secret with the stored key, and signs a private-relay address in as verified', async () => {
    await configure();
    const res = await callback();
    expect(res.statusCode, res.body).toBe(200);
    const secret = jwt.verify(tokenBodies[0]!.get('client_secret')!, seller.publicKey, {
      algorithms: ['ES256'],
      issuer: TEAM_ID,
      audience: APPLE,
      subject: SERVICES_ID,
      complete: true,
    });
    expect(secret.header.kid).toBe(KEY_ID);
    expect(tokenBodies[0]!.toString()).not.toContain('PRIVATE');
    expect(await users()).toMatchObject([{ email: RELAY, emailVerified: true, createdVia: 'oauth:apple' }]);
    expect(await prisma.oAuthIdentity.findMany()).toMatchObject([{ provider: 'apple', providerAccountId: '000123.abc' }]);
  });

  it('recognises a returning customer by subject, when Apple no longer sends the address', async () => {
    await configure();
    await callback();
    delete claims['email'];
    delete claims['email_verified'];
    expect((await callback()).statusCode).toBe(200);
    expect(await users()).toHaveLength(1);
    expect(keyFetches).toBe(1);
  });

  it.each([
    ['another audience', () => void (claims['aud'] = 'com.other.app')],
    ['another issuer', () => void (claims['iss'] = 'https://evil.example')],
    ['an expired token', () => void (claims['exp'] = now() - 3600)],
    ['a token with no expiry', () => void delete claims['exp']],
    ['a token with no subject', () => void delete claims['sub']],
    ['a signature by another key under a published key id', () => void (signedBy = stranger.privateKey)],
    ['a key id Apple does not publish', () => void (kid = 'unknown')],
  ])('refuses %s', async (_name, spoil) => {
    await configure();
    spoil();
    const res = await callback();
    expect(res.statusCode).toBe(502);
    expect(errorCode(res)).toBe('OAUTH_ID_TOKEN_INVALID');
    expect(await users()).toHaveLength(0);
  });

  it('ties the code to the verifier through the nonce, and does not skip the check when it is left out', async () => {
    await configure();
    claims['nonce'] = CHALLENGE;
    expect(errorCode(await callback({ codeVerifier: 'x'.repeat(43) }))).toBe('OAUTH_CODE_VERIFIER_MISMATCH');
    expect(errorCode(await callback())).toBe('OAUTH_CODE_VERIFIER_MISMATCH');
    expect((await callback({ codeVerifier: VERIFIER })).statusCode).toBe(200);
  });

  describe('an account that already holds the address', () => {
    beforeEach(async () => {
      await configure();
      await prisma.endUser.create({ data: { applicationId: appId, email: 'person@example.com', emailVerified: true } });
      claims['email'] = 'person@example.com';
    });

    it('is linked when Apple verified the address', async () => {
      claims['email_verified'] = true;
      expect((await callback()).statusCode).toBe(200);
      expect(await users()).toHaveLength(1);
      expect(await prisma.oAuthIdentity.count()).toBe(1);
    });

    it.each([['false'], [false], [undefined]])('is not linked when email_verified is %j', async (value) => {
      claims['email_verified'] = value;
      if (value === undefined) delete claims['email_verified'];
      const res = await callback();
      expect(res.statusCode).toBe(401);
      expect(errorCode(res)).toBe('OAUTH_EMAIL_NOT_VERIFIED');
      expect(await prisma.oAuthIdentity.count()).toBe(0);
    });
  });

  it('says so when Apple refuses the code', async () => {
    await configure();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 })));
    expect(errorCode(await callback())).toBe('OAUTH_TOKEN_EXCHANGE_FAILED');
  });

  it('refuses settings that could never sign anyone in, and never returns the key', async () => {
    const otherKind = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    const otherCurve = generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    for (const extra of [{ clientSecret: 'not a key' }, { clientSecret: otherKind }, { clientSecret: otherCurve }, { teamId: undefined }, { keyId: undefined }]) {
      const res = await configure(extra);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorCode(res)).toBe('OAUTH_APPLE_CONFIG_INVALID');
    }
    expect((await configure()).body).not.toContain('PRIVATE');
    const stored = await prisma.application.findUniqueOrThrow({ where: { id: appId } });
    expect(JSON.stringify(stored.oauthConfig)).not.toContain('PRIVATE');
    expect(stored.oauthCredentialsCiphertext).not.toContain('PRIVATE');
  });

  it('keeps the stored key on an edit, and asks for it again when the team or key id changes', async () => {
    await configure();
    expect((await configure({ clientSecret: undefined })).statusCode).toBe(200);
    for (const extra of [{ teamId: 'OTHER12345' }, { keyId: 'OTHER12345' }]) {
      expect(errorCode(await configure({ clientSecret: undefined, ...extra }))).toBe('OAUTH_CLIENT_SECRET_REQUIRED');
    }
  });
});
