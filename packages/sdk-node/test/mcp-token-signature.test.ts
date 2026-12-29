import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { _clearJwksCacheForTests } from '../src/index.js';
import { McpTokenError, protectMcp, type ProtectMcpOptions } from '../src/mcp.js';

const API = 'https://api.example.test';
const ISSUER = `${API}/api/v1/mcp/acme`;
const RESOURCE = 'https://mcp.example.com/mcp';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

interface SigningKey {
  privateKey: KeyObject;
  publicPem: string;
  jwk: Record<string, unknown>;
}

function signingKey(kid: string): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKey,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' },
  };
}

const current = signingKey('current');
const next = signingKey('next');

const claims = (over: Record<string, unknown> = {}) => ({
  typ: 'mcp_access',
  iss: ISSUER,
  sub: 'u1',
  aud: RESOURCE,
  client_id: 'client1',
  scope: 'notes:read',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600,
  ...over,
});

const header = (over: Record<string, unknown> = {}) => ({ alg: 'RS256', typ: 'at+jwt', kid: 'current', ...over });

function signed(payload: unknown, head: unknown = header(), key = current): string {
  const input = `${encode(head)}.${encode(payload)}`;
  return `${input}.${sign('sha256', Buffer.from(input), key.privateKey).toString('base64url')}`;
}

function protectedByKeys(published: () => SigningKey[], over: Partial<ProtectMcpOptions> = {}) {
  const fetchStub = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ keys: published().map((k) => k.jwk) }),
  );
  const mcp = protectMcp({
    apiUrl: `${API}/`,
    applicationSlug: 'acme',
    resource: RESOURCE,
    fetch: fetchStub as typeof fetch,
    ...over,
  });
  return { mcp, fetchStub };
}

const refused = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => err as McpTokenError);

beforeEach(() => _clearJwksCacheForTests());

describe('an MCP token checked against the published keys', () => {
  it('is accepted without asking the API about it, and the keys are fetched once', async () => {
    const { mcp, fetchStub } = protectedByKeys(() => [current]);
    for (const oid of ['org1', undefined]) {
      expect(await mcp.verify(`Bearer ${signed(claims({ oid }))}`)).toMatchObject({
        userId: 'u1',
        scopes: ['notes:read'],
        organizationId: oid ?? null,
        claims: { active: true, iss: ISSUER, aud: RESOURCE, client_id: 'client1' },
      });
    }
    expect(fetchStub.mock.calls.map(([url]) => url)).toEqual([`${API}/.well-known/jwks.json`]);
  });

  it.each([
    ['for another server', { aud: 'https://other.example.com/mcp' }],
    ['for several servers', { aud: [RESOURCE] }],
    ['without an audience', { aud: undefined }],
    ['from another issuer', { iss: `${API}/api/v1/mcp/other` }],
    ['without an issuer', { iss: undefined }],
    ['that has expired', { exp: Math.floor(Date.now() / 1000) - 1 }],
    ['without an expiry', { exp: undefined }],
    ['without a subject', { sub: undefined }],
    ['of another type', { typ: 'eu_access' }],
  ])('is refused when it is one %s', async (_label, over) => {
    const err = await refused(protectedByKeys(() => [current]).mcp.verify(`Bearer ${signed(claims(over))}`));
    expect(err).toBeInstanceOf(McpTokenError);
    expect(err).toMatchObject({ code: 'MCP_TOKEN_INVALID', statusCode: 401 });
  });

  it('is refused under any other algorithm, however it is signed', async () => {
    const { mcp } = protectedByKeys(() => [current]);
    const unsigned = `${encode(header({ alg: 'none' }))}.${encode(claims())}`;
    const hmacInput = `${encode(header({ alg: 'HS256' }))}.${encode(claims())}`;
    const forged = [
      `${unsigned}.`,
      `${unsigned}.AAAA`,
      `${hmacInput}.${createHmac('sha256', current.publicPem).update(hmacInput).digest('base64url')}`,
      signed(claims(), header({ alg: 'RS512' })),
      signed(claims(), header({ typ: 'JWT' })),
      signed(claims(), header(), next),
      signed(claims()).replace(/\.[^.]+\./, `.${encode(claims({ sub: 'someone-else' }))}.`),
      'opaque',
    ];
    for (const token of forged) {
      expect(await refused(mcp.verify(`Bearer ${token}`)), token.slice(0, 60)).toMatchObject({ code: 'MCP_TOKEN_INVALID' });
    }
  });

  it('is accepted right after a key rotation, and made-up key ids do not each cost a fetch', async () => {
    let published = [current];
    const { mcp, fetchStub } = protectedByKeys(() => published);
    await mcp.verify(`Bearer ${signed(claims())}`);
    published = [next, current];
    expect(await mcp.verify(`Bearer ${signed(claims(), header({ kid: 'next' }), next)}`)).toMatchObject({ userId: 'u1' });
    expect(fetchStub).toHaveBeenCalledTimes(2);
    for (const kid of ['made-up-1', 'made-up-2']) {
      expect(await refused(mcp.verify(`Bearer ${signed(claims(), header({ kid }))}`))).toBeInstanceOf(McpTokenError);
    }
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('is not blamed when the keys cannot be fetched', async () => {
    const fetchDown = vi.fn(async () => new Response('down', { status: 502 })) as unknown as typeof fetch;
    const err = await refused(protectedByKeys(() => [], { fetch: fetchDown }).mcp.verify(`Bearer ${signed(claims())}`));
    expect(err).toMatchObject({ code: 'JWKS_FETCH_FAILED' });
    expect(err).not.toBeInstanceOf(McpTokenError);
  });

  it('is held to the public issuer when the API is reached at an internal address', async () => {
    const internal = { apiUrl: 'http://api.internal:3030' };
    const token = `Bearer ${signed(claims())}`;
    expect((await refused(protectedByKeys(() => [current], internal).mcp.verify(token)))!.message).toContain('issuer');
    const { mcp } = protectedByKeys(() => [current], { ...internal, issuer: ISSUER });
    expect(await mcp.verify(token)).toMatchObject({ userId: 'u1' });
  });
});
