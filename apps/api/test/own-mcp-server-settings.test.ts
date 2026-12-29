import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';

operatorsConfirmTheirEmail();

describe('the MCP servers an application lists as its own', () => {
  let app: FastifyInstance;
  let appId: string;
  let slug: string;
  let headers: { authorization: string };

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const signUp = async (email: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email, password: 'pw-one-two-three', workspaceName: 'List Co' },
    });
    return { authorization: `Bearer ${res.json().data.accessToken}` };
  };

  beforeEach(async () => {
    slug = `list-${randomBytes(4).toString('hex')}`;
    headers = await signUp(`${slug}@example.com`);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications',
      headers,
      payload: { name: 'Acme', slug },
    });
    appId = created.json().data.id;
  });

  const url = () => `/api/v1/tenant/applications/${appId}/mcp-resources`;
  const put = (resources: unknown, as = headers) =>
    app.inject({ method: 'PUT', url: url(), headers: as, payload: { resources } });
  const list = async () => (await app.inject({ method: 'GET', url: url(), headers })).json().data.resources;

  it('start empty, are stored in one form, and survive a save on another settings page', async () => {
    expect(await list()).toEqual([]);
    const saved = await put([
      { uri: 'HTTPS://MCP.Example.com:443/mcp', name: ' Notes ', scopes: [{ name: 'notes:read', description: 'Read' }] },
      { uri: 'http://localhost:8787/mcp', name: 'Local' },
    ]);
    expect(saved.statusCode, saved.body).toBe(200);
    const stored = [
      { uri: 'https://mcp.example.com/mcp', name: 'Notes', scopes: [{ name: 'notes:read', description: 'Read' }] },
      { uri: 'http://localhost:8787/mcp', name: 'Local' },
    ];
    expect(saved.json().data.resources).toEqual(stored);
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/auth-config`,
      headers,
      payload: { mcpEnabled: true },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(await list()).toEqual(stored);
  });

  it('are recorded in the security log', async () => {
    await put([{ uri: 'https://mcp.example.com/mcp', name: 'Notes' }]);
    const [event] = await waitForSecurityEvents({ applicationId: appId, type: 'app.auth_config_updated' });
    expect(event!.metadata).toEqual({ changed: ['mcpResources'], mcpResources: ['https://mcp.example.com/mcp'] });
  });

  const named = (uri: string) => ({ uri, name: 'Notes' });
  const scoped = (...names: string[]) => ({
    ...named('https://a.example/mcp'),
    scopes: names.map((name) => ({ name, description: 'x' })),
  });
  it.each<[string, unknown]>([
    ['plain http', [named('http://mcp.example.com/mcp')]],
    ['a fragment', [named('https://mcp.example.com/mcp#x')]],
    ['another scheme', [named('ftp://mcp.example.com')]],
    ['one address twice', [named('https://a.example'), named('https://A.example/')]],
    ['more than ten', Array.from({ length: 11 }, (_, i) => named(`https://a.example/${i}`))],
    ['no name', [{ uri: 'https://a.example', name: ' ' }]],
    ['a name that reorders the text around it', [{ uri: 'https://a.example', name: 'Notes\u202e' }]],
    ['a name over the cap', [{ uri: 'https://a.example', name: 'x'.repeat(61) }]],
    ['a scope of Rekey’s', [scoped('mcp:account')]],
    ['a scope with a space', [scoped('notes read')]],
    ['a scope twice', [scoped('a', 'a')]],
  ])('refuse %s', async (_label, resources) => {
    const res = await put(resources);
    expect(res.statusCode, res.body).toBe(400);
    expect(await list()).toEqual([]);
  });

  it('refuse the hosted server, which needs no entry', async () => {
    const { mcpIssuer } = await import('../src/modules/mcp/oauth.service.js');
    const res = await put([named(mcpIssuer(slug))]);
    expect([res.statusCode, res.json().error.code]).toEqual([400, 'MCP_RESOURCE_IS_HOSTED']);
  });

  it('are out of reach of another workspace', async () => {
    const other = await signUp(`other-${slug}@example.com`);
    expect((await put([], other)).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: url(), headers: other })).statusCode).toBe(404);
  });
});
