/**
 * RFC 8707: an MCP access token works on the one server the user approved.
 * Rekey's hosted account tools and a server the developer runs never accept
 * each other's tokens, and nothing falls back from one to the other.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const REDIRECT = 'http://localhost:9876/cb';
const PASSWORD = 'pw-one-two-three';
const EMAIL = 'ada@example.com';
const NOTES = 'https://mcp.example.com/mcp';
const BOARD = 'https://board.example.com';
const RESOURCES = [
  {
    uri: 'HTTPS://MCP.example.com:443/mcp',
    name: 'Acme <Notes>',
    description: 'Your notes, from any assistant.',
    scopes: [
      { name: 'notes:read', description: 'Read your <notes>' },
      { name: 'notes:write', description: 'Change your notes' },
    ],
  },
  { uri: `${BOARD}/`, name: 'Acme Board' },
];

type Params = Record<string, string>;

function form(payload: Params | [string, string][]) {
  return {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(payload).toString(),
  };
}

const claimsOf = (token: string) => jwt.decode(token) as Record<string, unknown>;

describe('an MCP token bound to its server', () => {
  let app: FastifyInstance;
  let slug: string;
  let appId: string;
  let clientId: string;
  let secretKey: string;
  let operator: Params;
  let base: string;
  let hosted: string;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const setResources = (resources: unknown) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${appId}/mcp-resources`,
      headers: operator,
      payload: { resources },
    });

  const patchAuth = async (payload: Record<string, unknown>) => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/auth-config`,
      headers: operator,
      payload,
    });
    expect(res.statusCode, res.body).toBe(200);
  };

  beforeEach(async () => {
    slug = `res-${randomBytes(4).toString('hex')}`;
    base = `/api/v1/mcp/${slug}`;
    const signUp = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `${slug}@example.com`, password: PASSWORD, workspaceName: 'Resource Co' },
    });
    operator = { authorization: `Bearer ${signUp.json().data.accessToken}` };
    const post = async (path: string, payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications${path}`, headers: operator, payload });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json().data;
    };
    appId = (await post('', { name: 'Acme', slug })).id;
    await patchAuth({ mcpEnabled: true, oidcEnabled: true });
    secretKey = (await post(`/${appId}/api-keys`, { name: 'k', mode: 'live', scopes: ['*'] })).rawKey;
    await post(`/${appId}/end-users`, { email: EMAIL, password: PASSWORD, emailVerified: true });
    const registered = await app.inject({
      method: 'POST',
      url: `${base}/oauth/register`,
      payload: { redirect_uris: [REDIRECT], client_name: 'Claude' },
    });
    clientId = registered.json().client_id;
    const metadata = await app.inject({ method: 'GET', url: `${base}/.well-known/oauth-protected-resource` });
    hosted = metadata.json().resource;
    const saved = await setResources(RESOURCES);
    expect(saved.statusCode, saved.body).toBe(200);
  });

  const request = (over: Params = {}): Params => ({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st',
    ...over,
  });

  const page = (query: Params | [string, string][]) =>
    app.inject({ method: 'GET', url: `${base}/oauth/authorize?${new URLSearchParams(query)}` });

  const submit = (over: Params = {}) =>
    app.inject({
      method: 'POST',
      url: `${base}/oauth/authorize`,
      ...form({ ...request(over), email: EMAIL, password: PASSWORD, consent: 'allow' }),
    });

  const answer = (res: { statusCode: number; body: string; headers: Record<string, unknown> }) => {
    expect(res.statusCode, res.body.slice(0, 400)).toBe(302);
    return new URL(String(res.headers.location)).searchParams;
  };

  const redeem = (code: string, over: Params = {}) =>
    app.inject({
      method: 'POST',
      url: `${base}/oauth/token`,
      ...form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        client_id: clientId,
        ...over,
      }),
    });

  const refresh = (token: string, over: Params = {}) =>
    app.inject({
      method: 'POST',
      url: `${base}/oauth/token`,
      ...form({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId, ...over }),
    });

  async function connect(over: Params = {}): Promise<{ access_token: string; refresh_token: string; scope: string }> {
    const res = await redeem(answer(await submit(over)).get('code')!);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }

  const introspect = async (token: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `${base}/oauth/introspect`,
      headers: { authorization: `Bearer ${secretKey}` },
      payload: { token },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  const listTools = (token: string) =>
    app.inject({
      method: 'POST',
      url: base,
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

  describe('the hosted account tools', () => {
    it('are what a request naming no server gets, exactly as before', async () => {
      const tokens = await connect();
      expect(tokens.scope).toBe('mcp:account');
      expect(claimsOf(tokens.access_token).aud).toBe(hosted);
      expect((await listTools(tokens.access_token)).statusCode).toBe(200);
      const next = await refresh(tokens.refresh_token);
      expect(claimsOf(next.json().access_token).aud).toBe(hosted);
      expect(await prisma.refreshToken.count({ where: { kind: 'mcp', NOT: { resource: null } } })).toBe(0);
      expect(await prisma.oAuthAuthCode.count({ where: { NOT: { resource: null } } })).toBe(0);
    });

    it('can be named by their own address, on both requests', async () => {
      const code = answer(await submit({ resource: hosted, scope: 'mcp:account' })).get('code')!;
      const res = await redeem(code, { resource: hosted });
      expect(res.statusCode, res.body).toBe(200);
      expect(claimsOf(res.json().access_token).aud).toBe(hosted);
      expect((await refresh(res.json().refresh_token, { resource: hosted })).statusCode).toBe(200);
    });

    it('refuse a token for a server of the application, with a challenge', async () => {
      const { access_token } = await connect({ resource: NOTES });
      const res = await listTools(access_token);
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    });
  });

  describe('a listed server', () => {
    it('is the audience of the code, the token and every refreshed token', async () => {
      const code = answer(await submit({ resource: NOTES, scope: 'notes:read' })).get('code')!;
      expect(await prisma.oAuthAuthCode.findFirstOrThrow()).toMatchObject({ resource: NOTES, scope: 'notes:read' });
      const first = (await redeem(code, { resource: NOTES })).json();
      expect(claimsOf(first.access_token).aud).toBe(NOTES);
      const second = (await refresh(first.refresh_token)).json();
      expect(claimsOf(second.access_token)).toMatchObject({ aud: NOTES, scope: 'notes:read' });
      const third = (await refresh(second.refresh_token, { resource: NOTES })).json();
      expect(claimsOf(third.access_token).aud).toBe(NOTES);
      const rows = await prisma.refreshToken.findMany({ where: { kind: 'mcp' } });
      expect(rows.map((r) => r.resource)).toEqual([NOTES, NOTES, NOTES]);
    });

    it('is matched whatever the case of its host, and with or without the slash of a bare host', async () => {
      for (const resource of ['https://MCP.EXAMPLE.com:443/mcp', BOARD, `${BOARD}/`]) {
        const { access_token } = await connect({ resource });
        expect(claimsOf(access_token).aud).toBe(resource.startsWith(BOARD) ? BOARD : NOTES);
      }
    });

    it('is named by introspection, with the scope and the subject', async () => {
      const own = await introspect((await connect({ resource: NOTES, scope: 'notes:read' })).access_token);
      const user = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId } });
      expect(own).toMatchObject({ active: true, aud: NOTES, scope: 'notes:read', sub: user.id });
      expect(own.exp).toBeGreaterThan(Date.now() / 1000);
      expect((await introspect((await connect()).access_token)).aud).toBe(hosted);
      expect((await introspect((await connect({ scope: 'openid' })).access_token)).aud).toBe(hosted);
    });

    it('ends its tokens when it is removed, and resumes them when listed again', async () => {
      const { access_token, refresh_token } = await connect({ resource: NOTES });
      await setResources([RESOURCES[1]]);
      expect(await introspect(access_token)).toEqual({ active: false });
      const refused = await refresh(refresh_token);
      expect([refused.statusCode, refused.json().error]).toEqual([400, 'invalid_grant']);
      await setResources(RESOURCES);
      expect((await introspect(access_token)).active).toBe(true);
      expect((await refresh(refresh_token)).statusCode).toBe(200);
    });

    it('is refused while MCP is off for the application', async () => {
      const { access_token } = await connect({ resource: NOTES });
      await patchAuth({ mcpEnabled: false });
      expect(answer(await page(request({ resource: NOTES, scope: 'openid' }))).get('error')).toBe('invalid_target');
      expect(await introspect(access_token)).toEqual({ active: false });
    });
  });

  describe('a server that is not listed', () => {
    it.each([
      ['unknown', 'https://evil.example.com/mcp'],
      ['a listed one with a trailing slash', `${NOTES}/`],
      ['a listed one with a fragment', `${NOTES}#x`],
      ['a listed one with credentials', 'https://a:b@mcp.example.com/mcp'],
      ['a listed one over http', 'http://mcp.example.com/mcp'],
      ['a relative address', '/mcp'],
      ['empty', ''],
    ])('is refused as invalid_target when it is %s', async (_label, resource) => {
      for (const res of [await page(request({ resource })), await submit({ resource })]) {
        const params = answer(res);
        expect([params.get('error'), params.get('state'), params.get('code')]).toEqual(['invalid_target', 'st', null]);
      }
    });

    it('is refused as invalid_target when two are named', async () => {
      const twice: [string, string][] = [...Object.entries(request({ resource: NOTES })), ['resource', BOARD]];
      expect(answer(await page(twice)).get('error')).toBe('invalid_target');
    });
  });

  it('refuses a token request naming another server, without spending the code or the refresh token', async () => {
    const code = answer(await submit({ resource: NOTES })).get('code')!;
    for (const resource of [BOARD, hosted, 'nonsense']) {
      const res = await redeem(code, { resource });
      expect([res.statusCode, res.json().error]).toEqual([400, 'invalid_target']);
    }
    const tokens = (await redeem(code)).json();
    const res = await refresh(tokens.refresh_token, { resource: BOARD });
    expect([res.statusCode, res.json().error]).toEqual([400, 'invalid_target']);
    expect((await refresh(tokens.refresh_token)).statusCode).toBe(200);
    const plain = await connect();
    expect((await refresh(plain.refresh_token, { resource: NOTES })).json().error).toBe('invalid_target');
  });

  describe('scopes', () => {
    it('are the ones the server lists, plus the identity ones the application offers', async () => {
      const scope = 'openid notes:write mcp:account boards:read';
      expect((await connect({ resource: NOTES, scope })).scope).toBe('openid notes:write');
      expect((await connect({ resource: NOTES })).scope).toBe('notes:read notes:write');
      expect(claimsOf((await connect({ resource: BOARD })).access_token)).toMatchObject({ aud: BOARD });
    });

    it('never include mcp:account, nor another server’s', async () => {
      for (const over of [
        { resource: NOTES, scope: 'mcp:account' },
        { resource: BOARD, scope: 'notes:read' },
        { scope: 'notes:read' },
      ]) {
        expect(answer(await page(request(over))).get('error')).toBe('invalid_scope');
        expect(answer(await submit(over)).get('error')).toBe('invalid_scope');
      }
    });
  });

  describe('the consent page', () => {
    it('names the server and its host, escaped, and says nothing of reading the account', async () => {
      const html = (await page(request({ resource: NOTES, scope: 'notes:read' }))).body;
      expect(html).toContain('Acme &lt;Notes&gt; (<strong>mcp.example.com</strong>) as you');
      expect(html).toContain('<li>Read your &lt;notes&gt;</li>');
      expect(html).toContain('Your notes, from any assistant.');
      expect(html).toContain('can do is decided by Acme.');
      expect(html).toContain(`name="resource" value="${NOTES}"`);
      expect(html).not.toContain('Change your notes');
      expect(html).not.toMatch(/not change them|your Acme account/);
    });

    it('keeps its words for the hosted account tools', async () => {
      const html = (await page(request())).body;
      expect(html).toContain('It can read them but not change them.');
      expect(html).toContain('wants to use your Acme account');
      expect(html).not.toContain('is decided by');
    });

    it('asks who to act for, and the answer holds for that server only', async () => {
      await patchAuth({ organizationsEnabled: true });
      const user = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId } });
      const org = await prisma.organization.create({
        data: {
          applicationId: appId,
          name: 'Crew',
          slug: 'crew',
          memberships: { create: { endUserId: user.id, role: 'MEMBER' } },
        },
      });
      const step = await submit({ resource: BOARD });
      const consentToken = /name="consent_token" value="([^"]+)"/.exec(step.body)![1]!;
      expect(step.body).toContain('Acme Board (<strong>board.example.com</strong>)');
      const choose = (resource?: string) =>
        app.inject({
          method: 'POST',
          url: `${base}/oauth/authorize`,
          ...form({
            ...request(resource === undefined ? {} : { resource }),
            consent_token: consentToken,
            organization: org.id,
            consent: 'allow',
          }),
        });
      for (const other of [NOTES, undefined]) {
        expect((await choose(other)).headers.location ?? '').not.toContain('code=');
      }
      const tokens = (await redeem(answer(await choose(BOARD)).get('code')!)).json();
      expect(await introspect(tokens.access_token)).toMatchObject({ active: true, aud: BOARD, oid: org.id });
    });
  });

  describe('a page of the application’s own', () => {
    const handoff = async (step: 'preview' | 'grant', over: Params) => {
      const signIn = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        headers: { authorization: `Bearer ${secretKey}` },
        payload: { email: EMAIL, password: PASSWORD },
      });
      const { response_type: _r, state: _s, ...body } = request(over);
      return app.inject({
        method: 'POST',
        url: `${base}/oauth/authorize/${step}`,
        headers: { authorization: `Bearer ${secretKey}`, 'x-rekey-user-token': signIn.json().data.accessToken },
        payload: body,
      });
    };

    it('is told which server the grant is for, and grants it', async () => {
      const preview = await handoff('preview', { resource: NOTES, scope: 'notes:read' });
      expect(preview.json()).toMatchObject({
        scope: 'notes:read',
        resource: { uri: NOTES, name: 'Acme <Notes>', scopes: RESOURCES[0]!.scopes },
      });
      expect((await handoff('preview', {})).json().resource).toBeNull();
      const granted = await handoff('grant', { resource: NOTES });
      const tokens = (await redeem(granted.json().code)).json();
      expect(claimsOf(tokens.access_token).aud).toBe(NOTES);
    });

    it('is refused a server that is not listed, in a form it can send back', async () => {
      const res = await handoff('grant', { resource: 'https://evil.example.com' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({
        code: 'INVALID_GRANT_REQUEST',
        details: { oauth_error: 'invalid_target', redirect_uri: REDIRECT },
      });
    });
  });

  it('says in its metadata that it reads the resource parameter', async () => {
    for (const path of ['oauth-authorization-server', 'openid-configuration']) {
      const res = await app.inject({ method: 'GET', url: `${base}/.well-known/${path}` });
      expect(res.json().resource_indicators_supported).toBe(true);
    }
  });
});
