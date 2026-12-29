/**
 * An access token for a developer's own MCP server is signed with the JWKS key,
 * so that server verifies it alone. A token for the hosted account tools is
 * not, and neither form passes for the other.
 */

import { createHmac } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { _clearJwksCacheForTests } from '../../../packages/sdk-node/src/index.js';
import { protectMcp, type McpProtection } from '../../../packages/sdk-node/src/mcp.js';
import { buildApp } from '../src/app.js';
import { issueMcpResourceAccessToken } from '../src/lib/jwt.js';
import { prisma } from '../src/lib/prisma.js';
import { getActiveSigningKey } from '../src/lib/signing-keys.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { form, oidcApplicationWorld, type Fixture } from './oidc-application-world.js';

operatorsConfirmTheirEmail();

const EMAIL = 'ada@example.com';
const NOTES = 'https://mcp.example.com/mcp';
const BOARD = 'https://board.example.com/mcp';

describe('an MCP access token a developer’s server can verify', () => {
  let app: FastifyInstance;
  const world = oidcApplicationWorld(() => app);
  let fx: Fixture;
  let base: string;
  let issuer: string;
  let clientId: string;
  let userId: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    _clearJwksCacheForTests();
    fx = await world.bootstrap({ mcpEnabled: true, oidcEnabled: true });
    base = `/api/v1/mcp/${fx.slug}`;
    const saved = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${fx.appId}/mcp-resources`,
      headers: { authorization: `Bearer ${fx.operatorToken}` },
      payload: {
        resources: [
          { uri: NOTES, name: 'Notes', scopes: [{ name: 'notes:read', description: 'Read your notes' }] },
          { uri: BOARD, name: 'Board' },
        ],
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    issuer = (await metadata()).issuer;
    clientId = await world.registerClient(fx);
    userId = await world.seedUser(fx, EMAIL);
  });

  const metadata = async (document = 'oauth-authorization-server') =>
    (await app.inject({ method: 'GET', url: `${base}/.well-known/${document}` })).json();

  const connect = (resource?: string, scope?: string) =>
    world.grant(fx, {
      clientId,
      email: EMAIL,
      ...(resource !== undefined && { resource }),
      ...(scope !== undefined && { scope }),
    });

  const introspect = async (token: string) =>
    (
      await app.inject({
        method: 'POST',
        url: `${base}/oauth/introspect`,
        headers: { authorization: `Bearer ${fx.liveKey}` },
        payload: { token },
      })
    ).json();

  const listTools = (token: string) =>
    app.inject({
      method: 'POST',
      url: base,
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

  const userInfo = (token: string) =>
    app.inject({ method: 'GET', url: `${base}/oauth/userinfo`, headers: { authorization: `Bearer ${token}` } });

  const viaInject = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST',
      url: pathname,
      headers: init?.headers as Record<string, string>,
      ...(init?.body != null && { payload: String(init.body) }),
    });
    return new Response(res.body, { status: res.statusCode });
  }) as typeof fetch;

  const server = (resource = NOTES, over: { verify?: 'introspect'; secretKey?: string } = {}): McpProtection =>
    protectMcp({ apiUrl: new URL(issuer).origin, applicationSlug: fx.slug, resource, fetch: viaInject, ...over });

  const accepts = (mcp: McpProtection, token: string) =>
    mcp.verify(`Bearer ${token}`).then(
      () => true,
      () => false,
    );

  async function mint(over: Partial<Parameters<typeof issueMcpResourceAccessToken>[0]> = {}) {
    return issueMcpResourceAccessToken({
      endUserId: userId,
      tokenGeneration: 1,
      issuer,
      audience: NOTES,
      clientId,
      scope: 'openid notes:read',
      key: await getActiveSigningKey(),
      ...over,
    }).token;
  }

  it('is signed with the published key and names its issuer, server, client and user', async () => {
    const { access_token } = await connect(NOTES, 'notes:read');
    const { header, payload } = jwt.decode(access_token!, { complete: true })!;
    const { jwks_uri } = await metadata();
    const { keys } = (await app.inject({ method: 'GET', url: new URL(jwks_uri).pathname })).json();
    expect(header).toMatchObject({ alg: 'RS256', typ: 'at+jwt', kid: keys[0].kid });
    expect(payload).toMatchObject({
      iss: issuer,
      aud: NOTES,
      sub: userId,
      client_id: clientId,
      scope: 'notes:read',
      jti: expect.any(String),
    });
    expect(Number((payload as jwt.JwtPayload).exp) - Number((payload as jwt.JwtPayload).iat)).toBe(3600);
    expect(await server().verify(`Bearer ${access_token}`)).toMatchObject({ userId, scopes: ['notes:read'] });
  });

  it('stays so through a refresh', async () => {
    const { refresh_token } = await connect(NOTES);
    const res = await app.inject({
      method: 'POST',
      url: `${base}/oauth/token`,
      ...form({ grant_type: 'refresh_token', refresh_token: refresh_token!, client_id: clientId }),
    });
    expect(await server().verify(`Bearer ${res.json().access_token}`)).toMatchObject({ claims: { client_id: clientId } });
  });

  it('carries the organization it acts for', async () => {
    await world.setAuthConfig(fx, { organizationsEnabled: true });
    const org = await prisma.organization.create({
      data: { applicationId: fx.appId, name: 'Crew', slug: 'crew', memberships: { create: { endUserId: userId, role: 'MEMBER' } } },
    });
    const token = await mint({ organizationId: org.id });
    expect((await server().verify(`Bearer ${token}`)).organizationId).toBe(org.id);
    expect((await introspect(token)).oid).toBe(org.id);
  });

  it('leaves the hosted account token as it was: HS256, with the claims it had', async () => {
    const { access_token } = await connect();
    const { header, payload } = jwt.decode(access_token!, { complete: true })!;
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(Object.keys(payload).sort()).toEqual(
      ['typ', 'sub', 'applicationId', 'scope', 'iat_ms', 'iat', 'exp', 'aud'].sort(),
    );
    expect((await listTools(access_token!)).statusCode).toBe(200);
    expect(await accepts(server(), access_token!)).toBe(false);
  });

  it('is refused by the hosted endpoint, even when signed for its address', async () => {
    const { access_token } = await connect(NOTES);
    for (const token of [access_token!, await mint({ audience: issuer, scope: 'mcp:account' })]) {
      expect((await listTools(token)).statusCode).toBe(401);
    }
    expect(await introspect(await mint({ audience: issuer, scope: 'mcp:account' }))).toEqual({ active: false });
  });

  it('is described by introspection with its client and issuer, and a hosted one with its issuer', async () => {
    const { access_token } = await connect(NOTES, 'openid notes:read');
    expect(await introspect(access_token!)).toMatchObject({ active: true, client_id: clientId, iss: issuer, aud: NOTES });
    expect((await userInfo(access_token!)).json().sub).toBe(userId);
    const hosted = await introspect((await connect()).access_token!);
    expect(hosted).toMatchObject({ active: true, iss: issuer, aud: issuer });
    expect(hosted).not.toHaveProperty('client_id');
  });

  it('is refused when forged, expired, or meant for someone else', async () => {
    const key = await getActiveSigningKey();
    const good = await mint();
    expect(await accepts(server(), good)).toBe(true);
    expect((await introspect(good)).active).toBe(true);
    const [, body] = good.split('.');
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${b64({ alg: 'none', typ: 'at+jwt', kid: key.kid })}.${body}`;
    const confused = `${b64({ alg: 'HS256', typ: 'at+jwt', kid: key.kid })}.${body}`;
    const refused = {
      'alg none': `${unsigned}.`,
      'HS256 keyed with the public key': `${confused}.${createHmac('sha256', key.publicPem).update(confused).digest('base64url')}`,
      expired: await mint({ lifetimeSeconds: -10 }),
      'another issuer': await mint({ issuer: `${issuer}-other` }),
      'an unlisted server': await mint({ audience: 'https://elsewhere.example.com/mcp' }),
    };
    for (const [label, token] of Object.entries(refused)) {
      expect(await introspect(token), label).toEqual({ active: false });
      expect((await userInfo(token)).statusCode, label).toBe(401);
      expect(await accepts(server(), token), label).toBe(false);
    }
    expect(await accepts(server(BOARD), good)).toBe(false);
  });

  it('is not a session: it is refused as a user token, and names no applicationId for an offline check to match', async () => {
    const { access_token } = await connect(NOTES);
    expect(jwt.decode(access_token!)).not.toHaveProperty('applicationId');
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me',
      headers: { authorization: `Bearer ${fx.liveKey}`, 'x-rekey-user-token': access_token! },
    });
    expect(me.statusCode).toBe(401);
  });

  it('is honoured offline until it expires, while introspection sees every revocation', async () => {
    const asking = server(NOTES, { verify: 'introspect', secretKey: fx.liveKey });
    const token = (await connect(NOTES)).access_token!;
    expect(await accepts(asking, token)).toBe(true);

    const revocations: Record<string, [() => Promise<unknown>, () => Promise<unknown>]> = {
      'every session ended': [
        () => prisma.endUser.update({ where: { id: userId }, data: { sessionsInvalidBefore: new Date(Date.now() + 1000) } }),
        () => prisma.endUser.update({ where: { id: userId }, data: { sessionsInvalidBefore: null } }),
      ],
      erased: [
        () => prisma.endUser.update({ where: { id: userId }, data: { erasedAt: new Date() } }),
        () => prisma.endUser.update({ where: { id: userId }, data: { erasedAt: null } }),
      ],
      'all customers signed out': [
        () => prisma.application.update({ where: { id: fx.appId }, data: { tokenGeneration: { increment: 1 } } }),
        () => prisma.application.update({ where: { id: fx.appId }, data: { tokenGeneration: { decrement: 1 } } }),
      ],
    };
    for (const [label, [revoke, restore]] of Object.entries(revocations)) {
      await revoke();
      expect(await accepts(asking, token), label).toBe(false);
      expect(await accepts(server(), token), label).toBe(true);
      await restore();
      expect(await accepts(asking, token), label).toBe(true);
    }
  });

  it('is announced: both discovery documents name the published keys', async () => {
    const oauth = await metadata();
    const oidc = await metadata('openid-configuration');
    expect(oauth.jwks_uri).toBe(`${new URL(issuer).origin}/.well-known/jwks.json`);
    expect(oidc.jwks_uri).toBe(oauth.jwks_uri);
    expect(oidc.id_token_signing_alg_values_supported).toEqual(['RS256']);
  });
});
