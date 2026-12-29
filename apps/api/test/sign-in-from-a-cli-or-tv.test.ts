/**
 * Device authorization (RFC 8628): a device with no browser shows a code, its
 * user types it on the page this API renders and answers there, and the
 * device's polling turns into tokens. The hosted portal's side is in
 * device-code-answered-in-the-portal.test.ts.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { decodeJwt, form, oidcApplicationWorld, PASSWORD, type Fixture } from './oidc-application-world.js';

operatorsConfirmTheirEmail();

const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const NOTES = 'https://mcp.notes.example.com/mcp';
const EMAIL = 'ada@example.com';

interface Codes {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

describe('signing in from a CLI or TV with a code', () => {
  let app: FastifyInstance;
  const world = oidcApplicationWorld(() => app);
  let fx: Fixture;
  let base: string;
  let clientId: string;
  let userId: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    fx = await world.bootstrap({ mcpEnabled: true, oidcEnabled: true, deviceAuthorizationEnabled: true });
    base = `/api/v1/mcp/${fx.slug}`;
    clientId = await world.registerClient(fx);
    userId = await world.seedUser(fx, EMAIL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  });
  afterEach(() => vi.useRealTimers());

  const wait = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

  const start = (body: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `${base}/oauth/device_authorization`, ...form({ client_id: clientId, ...body }) });
  const started = async (body: Record<string, string> = {}): Promise<Codes> => {
    const res = await start(body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Codes;
  };

  const poll = (codes: Codes, body: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `${base}/oauth/token`,
      ...form({ grant_type: GRANT, device_code: codes.device_code, client_id: clientId, ...body }),
    });
  const polled = async (codes: Codes, body: Record<string, string> = {}) => {
    const res = await poll(codes, body);
    return [res.statusCode, (res.json() as { error?: string }).error];
  };

  const submit = async (fields: Record<string, string>) => {
    const res = await app.inject({ method: 'POST', url: `${base}/oauth/device`, ...form(fields) });
    expect(res.statusCode, res.body).toBe(200);
    return res;
  };
  const proofIn = (html: string) => /name="sign_in" value="([^"]+)"/.exec(html)?.[1];
  const open = async (code: string, email = EMAIL) => {
    const res = await submit({ user_code: code, email, password: PASSWORD });
    return { html: res.body, proof: proofIn(res.body)! };
  };
  const answer = async (codes: Codes, consent: 'allow' | 'deny', extra: Record<string, string> = {}) => {
    const { proof } = await open(codes.user_code);
    return (await submit({ sign_in: proof, consent, ...extra })).body;
  };

  const listNotes = () =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${fx.appId}/mcp-resources`,
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: {
        resources: [{ uri: NOTES, name: 'Notes', scopes: [{ name: 'notes:read', description: 'Read your notes' }] }],
      },
    });

  it('goes from a code, through the page, to the tokens a browser sign-in would have given', async () => {
    const codes = await started({ scope: 'openid mcp:account' });
    expect(codes).toMatchObject({ expires_in: 600, interval: 5 });
    expect(codes.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(new URL(codes.verification_uri).pathname).toBe(`${base}/oauth/device`);
    expect(codes.verification_uri_complete).toBe(`${codes.verification_uri}?user_code=${codes.user_code}`);

    expect(await polled(codes)).toEqual([400, 'authorization_pending']);

    const page = await app.inject({ method: 'GET', url: `${base}/oauth/device?user_code=${codes.user_code}` });
    expect(page.body).toContain(`value="${codes.user_code}"`);
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['cache-control']).toBe('no-store');

    const { html, proof } = await open(codes.user_code.toLowerCase().replace('-', ' '));
    expect(html).toContain('The app calls itself &ldquo;RP&rdquo;. Apps choose their own names and nobody checks them');
    expect(html).toContain('Continue only if you started this yourself, on your own device.');
    expect(html).toContain(codes.user_code);
    expect(html).toContain('Know which account is yours');
    expect(html).toContain('Read your account details');
    expect((await submit({ sign_in: proof, consent: 'allow' })).body).toContain('Your device is signed in');

    wait(5);
    const res = await poll(codes);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const viaCode = await world.grant(fx, { clientId, email: EMAIL, scope: 'openid mcp:account' });
    const tokens = res.json() as Record<string, string>;
    expect(Object.keys(tokens).sort()).toEqual(Object.keys(viaCode).sort());
    expect(tokens.scope).toBe(viaCode.scope);
    expect(decodeJwt(tokens.id_token!)).toMatchObject({ sub: userId, aud: clientId });
    const shape = (token: string) => Object.keys(decodeJwt(token)).sort();
    expect(shape(tokens.access_token!)).toEqual(shape(viaCode.access_token!));

    const refreshed = await app.inject({
      method: 'POST',
      url: `${base}/oauth/token`,
      ...form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: clientId }),
    });
    expect(refreshed.statusCode).toBe(200);

    await vi.waitFor(async () => {
      const event = await prisma.securityEvent.findFirst({
        where: { applicationId: fx.appId, type: 'user.device_code_approved' },
      });
      expect(event).toMatchObject({ actorId: userId, metadata: { clientId, via: 'api_page' } });
    });
  });

  it('gives each device code its tokens once, even to two polls at the same moment', async () => {
    const codes = await started();
    await answer(codes, 'allow');
    const both = await Promise.all([poll(codes), poll(codes)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    wait(5);
    expect(await polled(codes)).toEqual([400, 'invalid_grant']);
  });

  it('says slow_down to a device that asks before its five seconds are up, and answers it after', async () => {
    const codes = await started();
    expect(await polled(codes)).toEqual([400, 'authorization_pending']);
    wait(2);
    expect(await polled(codes)).toEqual([400, 'slow_down']);
    await answer(codes, 'allow');
    expect(await polled(codes)).toEqual([400, 'slow_down']);
    const other = await started();
    expect(await polled(other)).toEqual([400, 'authorization_pending']);
    wait(3);
    expect(await polled(codes)).toEqual([200, undefined]);
  });

  it('says access_denied after Deny, and the user code cannot be answered again', async () => {
    const codes = await started();
    expect(await answer(codes, 'deny')).toContain('Nothing was shared');
    expect(await polled(codes)).toEqual([400, 'access_denied']);
    expect((await open(codes.user_code)).html).toContain('was already answered');
  });

  it('says expired_token after ten minutes, to an approved code too, and the user code stops working', async () => {
    const [idle, approved] = [await started(), await started()];
    await answer(approved, 'allow');
    wait(601);
    expect(await polled(idle)).toEqual([400, 'expired_token']);
    expect(await polled(approved)).toEqual([400, 'expired_token']);
    expect((await open(idle.user_code)).html).toContain('has expired');
  });

  it('issues for the MCP server the device named, checked as the authorize endpoint checks it', async () => {
    expect((await listNotes()).statusCode).toBe(200);
    const codes = await started({ resource: NOTES, scope: 'notes:read' });
    const { html, proof } = await open(codes.user_code);
    expect(html).toContain('Notes (<strong>mcp.notes.example.com</strong>)');
    expect(html).toContain('Read your notes');
    await submit({ sign_in: proof, consent: 'allow' });
    expect(await polled(codes, { resource: 'https://other.example.com/mcp' })).toEqual([400, 'invalid_target']);
    const tokens = (await poll(codes, { resource: NOTES })).json() as Record<string, string>;
    expect(decodeJwt(tokens.access_token!)).toMatchObject({ aud: NOTES, sub: userId, client_id: clientId, scope: 'notes:read' });

    expect((await start({ resource: 'https://other.example.com/mcp' })).json()).toMatchObject({ error: 'invalid_target' });
    const twice = await app.inject({
      method: 'POST',
      url: `${base}/oauth/device_authorization`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `client_id=${clientId}&resource=${encodeURIComponent(NOTES)}&resource=${encodeURIComponent(NOTES)}`,
    });
    expect(twice.json()).toMatchObject({ error: 'invalid_target' });
  });

  it('refuses an unknown client, another client’s code, and a scope nothing can grant', async () => {
    const unknown = await start({ client_id: 'nobody' });
    expect([unknown.statusCode, unknown.json().error]).toEqual([401, 'invalid_client']);
    expect((await start({ scope: 'admin' })).json()).toMatchObject({ error: 'invalid_scope' });
    const missing = await app.inject({ method: 'POST', url: `${base}/oauth/device_authorization`, ...form({ scope: 'openid' }) });
    expect([missing.statusCode, missing.json().error]).toEqual([400, 'invalid_request']);

    const codes = await started();
    await answer(codes, 'allow');
    const other = await world.registerClient(fx);
    expect(await polled(codes, { client_id: other })).toEqual([400, 'invalid_grant']);
    expect(await polled(codes, { client_id: 'nobody' })).toEqual([401, 'invalid_client']);
    expect(await polled(codes)).toEqual([200, undefined]);
  });

  it('keeps a code to the application it was issued by', async () => {
    const codes = await started();
    const mine = { base, clientId };
    const elsewhere = await world.bootstrap({ mcpEnabled: true, deviceAuthorizationEnabled: true });
    base = `/api/v1/mcp/${elsewhere.slug}`;
    clientId = await world.registerClient(elsewhere);
    await world.seedUser(elsewhere, EMAIL);
    expect((await open(codes.user_code)).html).toContain('That code is wrong');
    expect(await polled(codes)).toEqual([400, 'invalid_grant']);
    ({ base, clientId } = mine);
    expect((await open(codes.user_code)).html).toContain('Allow RP on another device?');
  });

  it('stops an account after ten wrong codes, even with a right one, and another account goes on', async () => {
    const codes = await started();
    let { html, proof } = await open('BBBB-BBBB');
    expect(html).toContain('That code is wrong');
    for (let i = 0; i < 9; i++) {
      html = (await submit({ sign_in: proof, user_code: 'BBBB-BBBB' })).body;
      expect(html).toContain('That code is wrong');
      proof = proofIn(html)!;
    }
    expect((await submit({ sign_in: proof, user_code: codes.user_code })).body).toContain('Too many wrong codes');

    await world.seedUser(fx, 'grace@example.com');
    expect((await open(codes.user_code, 'grace@example.com')).html).toContain('Allow RP on another device?');
  });

  it('stops an address after thirty wrong codes, whatever accounts it uses', async () => {
    const codes = await started();
    for (const name of ['a', 'b', 'c']) {
      await world.seedUser(fx, `${name}@example.com`);
      const { proof } = await open('BBBB-BBBB', `${name}@example.com`);
      for (let i = 0; i < 9; i++) await submit({ sign_in: proof, user_code: 'BBBB-BBBB' });
    }
    expect((await open(codes.user_code)).html).toContain('Too many wrong codes');
  });

  it('takes an answer only from someone who was shown that request', async () => {
    const codes = await started();
    expect((await submit({ user_code: codes.user_code, consent: 'allow' })).body).toContain('name="password"');
    expect((await submit({ user_code: codes.user_code, consent: 'allow', sign_in: 'forged' })).body).toContain('Your sign-in expired');

    const { proof: signedInOnly } = await open('BBBB-BBBB');
    const asked = (await submit({ sign_in: signedInOnly, user_code: codes.user_code, consent: 'allow' })).body;
    expect(asked).toContain('Allow RP on another device?');
    expect(await polled(codes)).toEqual([400, 'authorization_pending']);

    const other = await started();
    await submit({ sign_in: proofIn(asked)!, user_code: other.user_code, consent: 'allow' });
    expect(await polled(other)).toEqual([400, 'authorization_pending']);
    wait(5);
    expect(await polled(codes)).toEqual([200, undefined]);
  });

  it('keeps the proof of sign-in out of every other door', async () => {
    const codes = await started();
    const { proof } = await open(codes.user_code);
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${proof}` } });
    expect(me.statusCode).toBe(401);
    const session = (await world.signIn(fx, EMAIL)).json().data as { accessToken: string };
    expect((await submit({ sign_in: session.accessToken, consent: 'allow' })).body).toContain('Your sign-in expired');
  });

  it('ends an approval, and a page left open, when every session is ended', async () => {
    const [approved, open_] = [await started(), await started()];
    await answer(approved, 'allow');
    const { proof } = await open(open_.user_code);
    await prisma.endUser.update({ where: { id: userId }, data: { sessionsInvalidBefore: new Date() } });
    expect(await polled(approved)).toEqual([400, 'invalid_grant']);
    expect((await submit({ sign_in: proof, consent: 'allow' })).body).toContain('Your sign-in expired');
    expect(await polled(open_)).toEqual([400, 'authorization_pending']);
  });

  it('gives a banned user nothing for an approval made before the ban', async () => {
    const codes = await started();
    await answer(codes, 'allow');
    await prisma.endUser.update({ where: { id: userId }, data: { bannedAt: new Date() } });
    expect(await polled(codes)).toEqual([400, 'invalid_grant']);
  });

  it('asks which account to act for, and only offers the user’s own organizations', async () => {
    await world.setAuthConfig(fx, { organizationsEnabled: true });
    const org = await prisma.organization.create({
      data: { applicationId: fx.appId, name: 'Crew', slug: 'crew', memberships: { create: { endUserId: userId, role: 'MEMBER' } } },
    });
    const stranger = await prisma.organization.create({ data: { applicationId: fx.appId, name: 'Rivals', slug: 'rivals' } });
    const codes = await started();
    const { html, proof } = await open(codes.user_code);
    expect(html).toContain('Crew');
    expect(html).not.toContain('Rivals');
    const refused = (await submit({ sign_in: proof, consent: 'allow', organization: stranger.id })).body;
    expect(refused).toContain('You cannot act for that organization');
    await submit({ sign_in: proofIn(refused)!, consent: 'allow', organization: org.id });
    expect(decodeJwt((await poll(codes)).json().access_token as string).oid).toBe(org.id);
  });

  it('escapes what a client calls itself and what is typed', async () => {
    await prisma.oAuthClient.update({ where: { id: clientId }, data: { clientName: '<img src=x>' } });
    const codes = await started();
    expect((await open(codes.user_code)).html).not.toContain('<img src=x>');
    const res = await submit({ user_code: '"><script>', email: '"><script>', password: 'wrong' });
    expect(res.body).not.toContain('"><script>');
  });

  describe('the switch', () => {
    const discovery = async () => {
      const read = async (document: string) =>
        (await app.inject({ method: 'GET', url: `${base}/.well-known/${document}` })).json() as Record<string, unknown>;
      return [await read('oauth-authorization-server'), await read('openid-configuration')];
    };

    it('is off for a new application', async () => {
      const row = await prisma.application.findUniqueOrThrow({ where: { id: (await world.bootstrap()).appId } });
      expect((row.authConfig as Record<string, unknown>).deviceAuthorizationEnabled).toBe(false);
    });

    it('advertises the endpoint and the grant while on', async () => {
      for (const document of await discovery()) {
        expect(document.device_authorization_endpoint).toBe(`${document.issuer as string}/oauth/device_authorization`);
        expect(document.grant_types_supported).toEqual(['authorization_code', 'refresh_token', GRANT]);
      }
    });

    it('off, answers 404 and unsupported_grant_type, to codes issued before it too, and discovery says nothing', async () => {
      const codes = await started();
      await answer(codes, 'allow');
      expect((await world.setAuthConfig(fx, { deviceAuthorizationEnabled: false })).statusCode).toBe(200);
      const off = await start();
      expect([off.statusCode, off.json().error.code]).toEqual([404, 'DEVICE_AUTHORIZATION_DISABLED']);
      expect(await polled(codes)).toEqual([400, 'unsupported_grant_type']);
      expect((await app.inject({ method: 'GET', url: `${base}/oauth/device` })).statusCode).toBe(404);
      for (const document of await discovery()) {
        expect(document).not.toHaveProperty('device_authorization_endpoint');
        expect(document.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
      }
    });
  });
});
