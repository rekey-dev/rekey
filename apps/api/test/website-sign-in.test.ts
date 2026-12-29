/**
 * A website next to a desktop app on a device-bound Application.
 *
 * With `authConfig.deviceBinding = 'required'`, the server of a website the
 * operator listed signs users in without a device. It proves itself with the
 * secret key and names its site in `X-Rekey-Website`. The session holds no
 * device slot and is honoured only on the same kind of request.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import * as OTPAuth from 'otpauth';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { registerOAuthProvider } from '../src/modules/oauth/providers/index.js';
import { makeEndUser as makeEndUserFor, setDefaultDeviceLimit } from './device-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const SITE = 'https://acme.example';
const WEBSITE = { 'x-rekey-website': SITE };

type Headers = Record<string, string>;
type Session = { accessToken: string; refreshToken: string; deviceId: string | null };
type Res = Awaited<ReturnType<FastifyInstance['inject']>>;
const errorCode = (res: Res): string => (res.json().error as { code: string }).code;
const session = (res: Res): Session => res.json().data as Session;
const typ = (token: string) => (jwt.decode(token) as Record<string, unknown>).typ;

describe('website sign-in on a device-bound application', () => {
  let app: FastifyInstance;
  let operatorToken: string;
  let appId: string;
  let secretKey: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const operator = () => ({ authorization: `Bearer ${operatorToken}` });
  const secret = () => ({ authorization: `Bearer ${secretKey}` });
  const saveAuthConfig = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/auth-config`,
      headers: operator(),
      payload,
    });

  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    operatorToken = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `ws-${slug}@example.com`, password: PASSWORD, workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    appId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: operator(),
        payload: { name: 'WS', slug: `ws-${slug}`, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    secretKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${appId}/api-keys`,
        headers: operator(),
        payload: { name: 'k', mode: 'live', scopes: ['*'] },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    const saved = await saveAuthConfig({ deviceBinding: 'required', websiteOrigins: [SITE] });
    expect(saved.statusCode).toBe(200);
  });

  const makeEndUser = (email: string) => makeEndUserFor(app, operatorToken, appId, email, PASSWORD);
  const post = (path: string, payload: Record<string, unknown>, headers: Headers) =>
    app.inject({ method: 'POST', url: `/api/v1/auth/${path}`, headers, payload });
  const signIn = (email: string, headers: Headers, fingerprint?: string) =>
    post('sign-in', { email, password: PASSWORD, ...(fingerprint && { device: { fingerprint } }) }, headers);
  const fromWebsite = () => ({ ...secret(), ...WEBSITE });
  const refresh = (refreshToken: string, headers: Headers) => post('refresh', { refreshToken }, headers);
  const usersMe = (accessToken: string, headers: Headers) =>
    app.inject({ method: 'GET', url: '/api/v1/users/me', headers: { ...headers, 'x-rekey-user-token': accessToken } });
  const rowOf = (accessToken: string) =>
    prisma.refreshToken.findFirstOrThrow({
      where: { sessionId: (jwt.decode(accessToken) as { sid: string }).sid, revokedAt: null },
    });
  async function expectWebsiteSession(s: Session): Promise<void> {
    expect(typ(s.accessToken)).toBe('eu_website');
    expect(s.deviceId).toBeNull();
    const row = await rowOf(s.accessToken);
    expect(row.kind).toBe('website');
    expect(row.deviceId).toBeNull();
  }

  it('signs in at the device limit and leaves the device count unchanged', async () => {
    await setDefaultDeviceLimit(app, operatorToken, appId, 1);
    const userId = await makeEndUser('limit@example.com');
    expect((await signIn('limit@example.com', secret(), 'fp-website-laptop')).statusCode).toBe(200);

    const res = await signIn('limit@example.com', fromWebsite());
    expect(res.statusCode).toBe(200);
    await expectWebsiteSession(session(res));
    expect(await prisma.device.count({ where: { endUserId: userId } })).toBe(1);
    expect(errorCode(await signIn('limit@example.com', secret(), 'fp-website-desktop'))).toBe('DEVICE_LIMIT_REACHED');
  });

  it('refuses the publishable key, which ships in the desktop app', async () => {
    const application = await prisma.application.update({
      where: { id: appId },
      data: { corsOrigins: [SITE] },
    });
    await makeEndUser('pub@example.com');
    const res = await signIn('pub@example.com', {
      authorization: `Bearer ${application.publicKey}`,
      origin: SITE,
      ...WEBSITE,
    });
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe('WEBSITE_SIGN_IN_NOT_ALLOWED');
    expect((res.json().error as { fix: string }).fix).toContain('secret key');
  });

  it('refuses a site that is not listed, and a secret key that names none', async () => {
    await makeEndUser('list@example.com');
    for (const site of ['https://other.example', 'https://www.acme.example', 'http://acme.example', 'nonsense']) {
      const res = await signIn('list@example.com', { ...secret(), 'x-rekey-website': site });
      expect(res.statusCode, site).toBe(403);
      expect(errorCode(res)).toBe('WEBSITE_SIGN_IN_NOT_ALLOWED');
    }
    expect(errorCode(await signIn('list@example.com', secret()))).toBe('DEVICE_FINGERPRINT_REQUIRED');
  });

  it('binds the device when the request names one, whatever the header says', async () => {
    await makeEndUser('device@example.com');
    const s = session(await signIn('device@example.com', fromWebsite(), 'fp-website-ignored'));
    expect(typ(s.accessToken)).toBe('eu_access');
    expect(s.deviceId).not.toBeNull();
    expect((await rowOf(s.accessToken)).kind).toBe('session');
  });

  it('honours the session only from the website, and keeps it without a device through a refresh', async () => {
    await makeEndUser('keep@example.com');
    const s = session(await signIn('keep@example.com', fromWebsite()));

    expect((await usersMe(s.accessToken, fromWebsite())).statusCode).toBe(200);
    expect(errorCode(await usersMe(s.accessToken, secret()))).toBe('USER_TOKEN_INVALID');
    const bare = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { 'x-rekey-user-token': s.accessToken, ...WEBSITE },
    });
    expect(bare.statusCode).toBe(401);

    expect(errorCode(await refresh(s.refreshToken, secret()))).toBe('REFRESH_TOKEN_INVALID');
    const rotated = await refresh(s.refreshToken, fromWebsite());
    expect(rotated.statusCode).toBe(200);
    await expectWebsiteSession(session(rotated));
  });

  it("ends a site's sessions once the operator removes it from the list", async () => {
    await makeEndUser('gone@example.com');
    const s = session(await signIn('gone@example.com', fromWebsite()));
    await saveAuthConfig({ websiteOrigins: [] });
    expect(errorCode(await usersMe(s.accessToken, fromWebsite()))).toBe('USER_TOKEN_INVALID');
    expect(errorCode(await refresh(s.refreshToken, fromWebsite()))).toBe('REFRESH_TOKEN_INVALID');
    expect(errorCode(await signIn('gone@example.com', fromWebsite()))).toBe('WEBSITE_SIGN_IN_NOT_ALLOWED');
  });

  it('treats a spent token replayed from outside the website as reuse and ends the chain', async () => {
    await makeEndUser('replay@example.com');
    const s = session(await signIn('replay@example.com', fromWebsite()));
    const live = session(await refresh(s.refreshToken, fromWebsite()));
    expect((await refresh(s.refreshToken, secret())).statusCode).toBe(401);
    expect((await refresh(live.refreshToken, fromWebsite())).statusCode).toBe(401);
  });

  it('signs in with a provider', async () => {
    await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${appId}/oauth-config/google`,
      headers: operator(),
      payload: { clientId: 'gid', clientSecret: 'gsecret', redirectUri: `${SITE}/cb` },
    });
    registerOAuthProvider({
      name: 'google',
      buildAuthUrl: () => 'https://mock.example/start',
      exchange: async () => ({ providerAccountId: 'g-web', email: 'social@example.com', emailVerified: true }),
    });
    expect(errorCode(await post('oauth/google/callback', { code: 'c' }, secret()))).toBe('DEVICE_FINGERPRINT_REQUIRED');
    const res = await post('oauth/google/callback', { code: 'c' }, fromWebsite());
    expect(res.statusCode).toBe(200);
    await expectWebsiteSession(session(res));
  });

  it('signs in with a magic link', async () => {
    await saveAuthConfig({ methods: ['password', 'magic_link'] });
    await makeEndUser('magic@example.com');
    const link = await post('magic-link/request', { email: 'magic@example.com' }, secret());
    const { magicLinkToken } = link.json().data as { magicLinkToken: string };
    const res = await post('magic-link/verify', { token: magicLinkToken }, fromWebsite());
    expect(res.statusCode).toBe(200);
    await expectWebsiteSession(session(res));
  });

  it('judges a two-factor sign-in by the request that finishes it', async () => {
    await saveAuthConfig({ deviceBinding: 'optional' });
    await makeEndUser('mfa@example.com');
    const plain = session(await signIn('mfa@example.com', secret()));
    const user = { ...secret(), 'x-rekey-user-token': plain.accessToken };
    const setup = await post('mfa/setup', {}, user).then(
      (r) => r.json().data as { otpauthUrl: string; backupCodes: string[] },
    );
    const totp = OTPAuth.URI.parse(setup.otpauthUrl) as OTPAuth.TOTP;
    const enabled = await post('mfa/setup-confirm', { code: totp.generate() }, user);
    expect(enabled.statusCode).toBe(200);
    await saveAuthConfig({ deviceBinding: 'required' });

    const started = await signIn('mfa@example.com', fromWebsite());
    const { mfaChallengeToken } = started.json().data as { mfaChallengeToken: string };
    const body = { mfaChallengeToken, code: setup.backupCodes[0] };
    expect(errorCode(await post('mfa-verify', body, secret()))).toBe('DEVICE_FINGERPRINT_REQUIRED');
    const res = await post('mfa-verify', body, fromWebsite());
    expect(res.statusCode).toBe(200);
    await expectWebsiteSession(session(res));
  });

  it('has no effect while the device binding is optional', async () => {
    await saveAuthConfig({ deviceBinding: 'optional' });
    await makeEndUser('optional@example.com');
    const s = session(await signIn('optional@example.com', fromWebsite()));
    expect(typ(s.accessToken)).toBe('eu_access');
    expect((await usersMe(s.accessToken, secret())).statusCode).toBe(200);
  });

  it('stores bare origins, and refuses anything that is not a website address', async () => {
    const saved = await saveAuthConfig({ websiteOrigins: ['https://ACME.example/', 'http://localhost:3000'] });
    expect(saved.statusCode).toBe(200);
    const row = await prisma.application.findUniqueOrThrow({ where: { id: appId } });
    expect((row.authConfig as { websiteOrigins: string[] }).websiteOrigins).toEqual([SITE, 'http://localhost:3000']);
    for (const bad of ['http://acme.example', 'https://acme.example/app', 'acme.example', 'https://u:p@acme.example', '*']) {
      expect((await saveAuthConfig({ websiteOrigins: [bad] })).statusCode, bad).toBe(400);
    }
  });
});
