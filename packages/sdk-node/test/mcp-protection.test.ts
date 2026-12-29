import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpTokenError, protectMcp, type ProtectMcpOptions } from '../src/mcp.js';

const ISSUER = 'https://api.example.test/api/v1/mcp/acme';
const RESOURCE = 'https://mcp.example.com/mcp';
const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;
const live = (over: Record<string, unknown> = {}) => ({
  active: true,
  sub: 'u1',
  scope: 'openid notes:read',
  aud: RESOURCE,
  exp: inOneHour(),
  ...over,
});

function protectedBy(answer: unknown, status = 200, over: Partial<ProtectMcpOptions> = {}) {
  const fetchStub = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json(answer, { status }),
  );
  const mcp = protectMcp({
    apiUrl: 'https://api.example.test/',
    secretKey: 'rp_test_x',
    applicationSlug: 'acme',
    resource: RESOURCE,
    verify: 'introspect',
    fetch: fetchStub as typeof fetch,
    ...over,
  });
  return { mcp, fetchStub };
}

const refused = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => err as McpTokenError);
const METADATA = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';

afterEach(() => vi.restoreAllMocks());

describe('verify by introspection', () => {
  it('asks the API with the secret key and says who the token acts for', async () => {
    const { mcp, fetchStub } = protectedBy(live({ oid: 'org1' }));
    const request = new Request('https://mcp.example.com/mcp', { headers: { authorization: 'Bearer abc.def' } });
    expect(await mcp.verify(request)).toMatchObject({
      userId: 'u1',
      scopes: ['openid', 'notes:read'],
      organizationId: 'org1',
      claims: { aud: RESOURCE },
    });
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(url).toBe(`${ISSUER}/oauth/introspect`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer rp_test_x');
    expect(JSON.parse(String(init?.body))).toEqual({ token: 'abc.def' });
  });

  it('needs the secret key', () => {
    expect(() =>
      protectMcp({ apiUrl: 'https://api.example.test', applicationSlug: 'acme', resource: RESOURCE, verify: 'introspect' }),
    ).toThrow(/secretKey/);
  });

  it('refuses a missing or malformed header without asking the API', async () => {
    const { mcp, fetchStub } = protectedBy(live());
    expect(await refused(mcp.verify(undefined))).toMatchObject({ code: 'MCP_TOKEN_MISSING', statusCode: 401 });
    expect(await refused(mcp.verify('Basic abc'))).toMatchObject({ code: 'MCP_TOKEN_INVALID', statusCode: 401 });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each([
    ['one the API does not honour', { active: false }],
    ['an expired one', live({ exp: 1 })],
    ['one without an expiry', live({ exp: undefined })],
    ['one without a subject', live({ sub: undefined })],
  ])('refuses %s', async (_label, answer) => {
    const err = await refused(protectedBy(answer).mcp.verify('Bearer t'));
    expect(err).toBeInstanceOf(McpTokenError);
    expect(err).toMatchObject({ code: 'MCP_TOKEN_INVALID', statusCode: 401 });
  });

  it.each([
    ['the hosted account server', ISSUER, 'mcp:account'],
    ['a sign-in to some other site', ISSUER, 'openid email'],
    ['another MCP server', 'https://other.example.com/mcp', 'notes:read'],
    ['the same server with a trailing slash', `${RESOURCE}/`, 'notes:read'],
    ['no server at all', undefined, 'notes:read'],
  ])('refuses a token issued for %s', async (_label, aud, scope) => {
    const err = await refused(protectedBy(live({ aud, scope })).mcp.verify('Bearer t'));
    expect(err).toBeInstanceOf(McpTokenError);
    expect(err).toMatchObject({ code: 'MCP_TOKEN_INVALID', statusCode: 401 });
    expect(err!.message).toContain('another server');
  });

  it('compares the audience without regard to host case or the default port', async () => {
    const { mcp } = protectedBy(live(), 200, { resource: 'https://MCP.example.com:443/mcp' });
    expect(await mcp.verify('Bearer t')).toMatchObject({ userId: 'u1' });
  });

  it('asks for a scope only when one is required', async () => {
    const requiredScopes = ['notes:write'];
    expect(await protectedBy(live({ scope: '' })).mcp.verify('Bearer t')).toMatchObject({ scopes: [] });
    const err = await refused(protectedBy(live(), 200, { requiredScopes }).mcp.verify('Bearer t'));
    expect(err).toMatchObject({ code: 'MCP_SCOPE_INSUFFICIENT', statusCode: 403 });
    expect(err!.challenge).toBe(
      `Bearer error="insufficient_scope", scope="notes:write", resource_metadata="${METADATA}"`,
    );
  });

  it('does not blame the token when the API refuses the secret key', async () => {
    const err = await refused(protectedBy({ error: 'invalid_client' }, 401).mcp.verify('Bearer t'));
    expect(err).not.toBeInstanceOf(McpTokenError);
  });
});

describe('discovery', () => {
  it('points at Rekey as the authorization server', () => {
    const { mcp } = protectedBy(live(), 200, { resourceName: 'Acme tools' });
    expect(mcp.metadataUrl).toBe(METADATA);
    expect(mcp.challenge()).toBe(`Bearer resource_metadata="${METADATA}"`);
    expect(mcp.protectedResourceMetadata()).toEqual({
      resource: 'https://mcp.example.com/mcp',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      resource_name: 'Acme tools',
    });
    const scoped = protectedBy(live(), 200, { requiredScopes: ['notes:read'] }).mcp;
    expect(scoped.protectedResourceMetadata().scopes_supported).toEqual(['notes:read']);
  });

  it('refuses a resource that is not an https URL', () => {
    for (const resource of ['mcp.example.com', 'http://mcp.example.com', 'https://mcp.example.com/#x']) {
      expect(() => protectedBy(live(), 200, { resource })).toThrow(/https URL/);
    }
    expect(() => protectedBy(live(), 200, { resource: 'http://localhost:8787/mcp' })).not.toThrow();
  });
});

describe('fetchHandler', () => {
  const call = (path = '/mcp', headers: Record<string, string> = {}) =>
    new Request(`https://mcp.example.com${path}`, { headers });

  it('serves the metadata, challenges a caller without a token, and passes a good one on', async () => {
    const handler = protectedBy(live()).mcp.fetchHandler((_request, { userId }) => new Response(userId));
    expect(await (await handler(new Request(METADATA))).json()).toMatchObject({ authorization_servers: [ISSUER] });
    const challenged = await handler(call());
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${METADATA}"`);
    expect(await (await handler(call('/mcp', { authorization: 'Bearer t' }))).text()).toBe('u1');
  });

  it('answers 503, not 401, when the token could not be checked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const inner = vi.fn(() => new Response());
    const res = await protectedBy({ error: 'server_error' }, 500).mcp.fetchHandler(inner)(
      call('/mcp', { authorization: 'Bearer t' }),
    );
    expect(res.status).toBe(503);
    expect(inner).not.toHaveBeenCalled();
  });
});
