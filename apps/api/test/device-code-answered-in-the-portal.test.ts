/**
 * The hosted portal, or a verification page of the Application's own, answering
 * a sign-in from another device: which callers may, what they are told, and
 * what they may not do. The device's side is in sign-in-from-a-cli-or-tv.test.ts.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { decodeJwt, form, oidcApplicationWorld, PASSWORD, type Fixture } from './oidc-application-world.js';

operatorsConfirmTheirEmail();

const CALLER_SECRET = 'caller-secret-for-device-code-tests-0123';
const PORTAL = { 'x-rekey-caller-secret': CALLER_SECRET };
const EMAIL = 'ada@example.com';

describe('a device code answered in the hosted portal', () => {
  let app: FastifyInstance;
  const world = oidcApplicationWorld(() => app);
  let fx: Fixture;
  let base: string;
  let clientId: string;
  let userId: string;
  let token: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false, apiProxy: { callerSecret: CALLER_SECRET } });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    fx = await world.bootstrap({ mcpEnabled: true, oidcEnabled: true, deviceAuthorizationEnabled: true });
    await prisma.application.update({ where: { id: fx.appId }, data: { hostedPortalEnabled: true } });
    base = `/api/v1/mcp/${fx.slug}`;
    clientId = await world.registerClient(fx);
    userId = await world.seedUser(fx, EMAIL);
    token = await portalSignIn();
  });

  async function portalSignIn(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      headers: { authorization: `Bearer ${fx.publishableKey}`, ...PORTAL },
      payload: { email: EMAIL, password: PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data as { accessToken: string }).accessToken;
  }

  const start = async () =>
    (
      await app.inject({
        method: 'POST',
        url: `${base}/oauth/device_authorization`,
        ...form({ client_id: clientId, scope: 'openid mcp:account' }),
      })
    ).json() as { device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string };

  const poll = (deviceCode: string) =>
    app.inject({
      method: 'POST',
      url: `${base}/oauth/token`,
      ...form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: deviceCode,
        client_id: clientId,
      }),
    });

  const call = (
    step: 'preview' | 'answer',
    payload: Record<string, unknown>,
    over: { key?: string; caller?: boolean; token?: string | null } = {},
  ) =>
    app.inject({
      method: 'POST',
      url: `${base}/oauth/device/${step}`,
      headers: {
        authorization: `Bearer ${over.key ?? fx.publishableKey}`,
        ...(over.caller !== false && PORTAL),
        ...(over.token !== null && { 'x-rekey-user-token': over.token ?? token }),
      },
      payload,
    });
  const codeOf = (res: { json(): unknown }) => (res.json() as { error: { code: string } }).error.code;

  it('sends the user to the portal, the API page included', async () => {
    const codes = await start();
    expect(new URL(codes.verification_uri).pathname).toBe(`/${fx.slug}/activate`);
    const page = await app.inject({ method: 'GET', url: `${base}/oauth/device?user_code=${codes.user_code}` });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe(codes.verification_uri_complete);
  });

  it('is described, allowed, and collected by the device', async () => {
    const codes = await start();
    const preview = await call('preview', { user_code: codes.user_code });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.headers['cache-control']).toBe('no-store');
    expect(preview.json()).toEqual({
      user_code: codes.user_code,
      client_id: clientId,
      client_name: 'RP',
      scope: 'openid mcp:account',
      resource: null,
      account: { email: EMAIL },
      organizations: [],
    });
    const allowed = await call('answer', { user_code: codes.user_code, allow: true });
    expect(allowed.json()).toEqual({ allowed: true });
    expect(codeOf(await call('answer', { user_code: codes.user_code, allow: false }))).toBe('DEVICE_USER_CODE_INVALID');
    const tokens = await poll(codes.device_code);
    expect(tokens.statusCode, tokens.body).toBe(200);
    expect(decodeJwt(tokens.json().id_token as string).sub).toBe(userId);
  });

  it('is denied', async () => {
    const codes = await start();
    expect((await call('answer', { user_code: codes.user_code, allow: false })).json()).toEqual({ allowed: false });
    expect((await poll(codes.device_code)).json()).toMatchObject({ error: 'access_denied' });
  });

  it('can be answered from the application’s own page with a secret key', async () => {
    const codes = await start();
    const res = await call('answer', { user_code: codes.user_code, allow: true }, { key: fx.liveKey, caller: false });
    expect(res.statusCode, res.body).toBe(200);
    expect((await poll(codes.device_code)).statusCode).toBe(200);
  });

  it('is refused to a browser holding the publishable key and a user token, and without a user', async () => {
    const { user_code } = await start();
    for (const step of ['preview', 'answer'] as const) {
      const body = step === 'answer' ? { user_code, allow: true } : { user_code };
      const browser = await call(step, body, { caller: false });
      expect([browser.statusCode, codeOf(browser)]).toEqual([403, 'SESSION_HANDOFF_FORBIDDEN']);
      expect((await call(step, body, { token: null })).statusCode).toBe(401);
    }
  });

  it('is refused while an operator is impersonating the user', async () => {
    const { user_code } = await start();
    const imp = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${fx.appId}/end-users/${userId}/impersonate`,
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: { reason: 'support' },
    });
    expect(imp.statusCode, imp.body).toBeLessThan(300);
    const res = await call('answer', { user_code, allow: true }, { token: (imp.json().data as { accessToken: string }).accessToken });
    expect([res.statusCode, codeOf(res)]).toEqual([403, 'IMPERSONATION_ACTION_FORBIDDEN']);
  });

  it('is refused to a portal session on an application that binds sign-in to a device', async () => {
    const codes = await start();
    expect((await world.setAuthConfig(fx, { deviceBinding: 'required' })).statusCode).toBe(200);
    const res = await call('answer', { user_code: codes.user_code, allow: true }, { token: await portalSignIn() });
    expect([res.statusCode, codeOf(res)]).toEqual([403, 'AUTHORIZATION_NEEDS_DEVICE_SESSION']);
    expect((await poll(codes.device_code)).json()).toMatchObject({ error: 'authorization_pending' });
  });

  it('stops an account after ten wrong codes', async () => {
    const { user_code } = await start();
    for (let i = 0; i < 10; i++) {
      expect(codeOf(await call(i % 2 ? 'answer' : 'preview', { user_code: 'BBBB-BBBB', ...(i % 2 && { allow: true }) }))).toBe(
        'DEVICE_USER_CODE_INVALID',
      );
    }
    const res = await call('preview', { user_code });
    expect([res.statusCode, codeOf(res)]).toEqual([429, 'RATE_LIMITED']);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(60);
  });
});
