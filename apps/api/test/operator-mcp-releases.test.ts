/**
 * Operator MCP release tools, called over the MCP endpoint: each is governed
 * by the scope its REST route declares, writes need write access and the
 * role, another workspace's application reads as not found, and nothing about
 * the bucket credentials or the download access setting comes back.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { TOOL_SCOPES, allOperatorTools } from '../src/modules/tenant-mcp/tenant-mcp-server.js';
import { contactsHarness, type ContactsWorld } from './contacts-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { MCP_WRITE_SCOPE, operatorMcpOAuthToken } from './operator-mcp-oauth-token.js';
import { sha512 } from './release-fixtures.js';

operatorsConfirmTheirEmail();

const TOOLS = {
  list_releases: 'billing:read',
  get_release: 'billing:read',
  get_release_overview: 'billing:read',
  create_release: 'billing:write',
  publish_release: 'billing:write',
  withdraw_release: 'billing:write',
  set_release_rollout: 'billing:write',
} as const;
const WRITES = Object.keys(TOOLS).filter((t) => TOOLS[t as keyof typeof TOOLS].endsWith(':write'));

interface ReleaseDto {
  id: string;
  version: string;
  status: string;
  rolloutPercentage: number;
}

describe('operator MCP release tools', () => {
  let app: FastifyInstance;
  const { inject, auth, world, memberWith } = contactsHarness(() => app, '89');

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function mintPat(w: ContactsWorld, scopes: string[]): Promise<string> {
    const res = await inject({ method: 'POST', url: '/api/v1/tenant/auth/api-tokens', headers: auth(w.ownerToken), payload: { name: 'agent', scopes } });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json().data as { rawToken: string }).rawToken;
  }

  async function rpc(token: string, method: string, params?: Record<string, unknown>) {
    const res = await inject({
      method: 'POST',
      url: '/api/v1/tenant/mcp',
      headers: auth(token),
      payload: { jsonrpc: '2.0', id: 1, method, ...(params && { params }) },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } };
  }

  async function call<T = Record<string, unknown>>(token: string, name: string, args: Record<string, unknown>) {
    const { result } = await rpc(token, 'tools/call', { name, arguments: args });
    const text = result.content![0]!.text;
    return { isError: result.isError === true, text, data: JSON.parse(text) as T };
  }

  async function ok<T = Record<string, unknown>>(token: string, name: string, args: Record<string, unknown>): Promise<T> {
    const res = await call<T>(token, name, args);
    expect(res.isError, res.text).toBe(false);
    return res.data;
  }

  const build = (w: ContactsWorld, version: string, over: Record<string, unknown> = {}) => ({
    applicationId: w.appId,
    version,
    platform: 'windows',
    arch: 'x64',
    artifactUrl: `https://dl.example.com/App-Setup-${version}.exe`,
    sha512: sha512(`exe-${version}`),
    size: 21,
    ...over,
  });

  it('governs each tool by the scope its REST route declares', () => {
    for (const [name, scope] of Object.entries(TOOLS)) {
      expect(allOperatorTools.some((t) => t.name === name), name).toBe(true);
      expect(TOOL_SCOPES[name], name).toBe(scope);
    }
  });

  it('shows a read token the read tools only, and keeps the writes from a member who holds write access', async () => {
    const w = await world();
    const read = await mintPat(w, ['read']);
    const listed = (await rpc(read, 'tools/list')).result.tools!.map((t) => t.name);
    for (const name of Object.keys(TOOLS)) expect(listed.includes(name), name).toBe(!WRITES.includes(name));
    const refused = await call<{ error: string }>(read, 'create_release', build(w, '1.0.0'));
    expect(refused.isError).toBe(true);
    expect(refused.data.error).toMatch(/write access/i);
    expect((await ok<{ total: number }>(read, 'list_releases', { applicationId: w.appId })).total).toBe(0);

    // The role gate: an application admin who is a workspace MEMBER, with a write token.
    const member = await operatorMcpOAuthToken(app, await memberWith(w, 'APP_ADMIN'), w.tenantId, MCP_WRITE_SCOPE);
    const memberTools = (await rpc(member, 'tools/list')).result.tools!.map((t) => t.name);
    const owner = await mintPat(w, ['read', 'applications:write']);
    const draft = await ok<ReleaseDto>(owner, 'create_release', build(w, '1.0.0'));
    for (const name of WRITES) {
      expect(memberTools, name).not.toContain(name);
      const named = { applicationId: w.appId, releaseId: draft.id, ...(name === 'set_release_rollout' && { rolloutPercentage: 50 }) };
      const refusal = await call<{ error: string }>(member, name, name === 'create_release' ? build(w, '1.0.1') : named);
      expect(refusal.isError, name).toBe(true);
      expect(refusal.data.error, name).toMatch(/role/i);
    }
    const after = await ok<{ releases: ReleaseDto[] }>(read, 'list_releases', { applicationId: w.appId });
    expect(after.releases.map((r) => [r.id, r.status, r.rolloutPercentage])).toEqual([[draft.id, 'DRAFT', 100]]);
  });

  it("reads another workspace's application and release as not found, through every tool", async () => {
    const [mine, theirs] = [await world(), await world()];
    const token = await mintPat(mine, ['read', 'applications:write', 'releases:publish']);
    const theirToken = await mintPat(theirs, ['read', 'applications:write', 'releases:publish']);
    const theirRelease = await ok<ReleaseDto>(theirToken, 'create_release', build(theirs, '1.0.0', { status: 'PUBLISHED' }));

    const theirApp = { applicationId: theirs.appId };
    const named = { ...theirApp, releaseId: theirRelease.id };
    const argsOf: Record<keyof typeof TOOLS, Record<string, unknown>> = {
      list_releases: theirApp,
      get_release_overview: theirApp,
      get_release: named,
      publish_release: named,
      withdraw_release: named,
      set_release_rollout: { ...named, rolloutPercentage: 50 },
      create_release: build(theirs, '2.0.0'),
    };
    for (const [name, args] of Object.entries(argsOf)) {
      const refused = await call<{ code: string }>(token, name, args);
      expect(refused.isError, name).toBe(true);
      expect(refused.data.code, name).toBe('APPLICATION_NOT_FOUND');
    }
    // Their release id under my application is no release of mine.
    for (const name of ['get_release', 'publish_release', 'withdraw_release']) {
      const refused = await call<{ code: string }>(token, name, { applicationId: mine.appId, releaseId: theirRelease.id });
      expect(refused.data.code, name).toBe('RELEASE_NOT_FOUND');
    }
    const untouched = await ok<ReleaseDto>(theirToken, 'get_release', { applicationId: theirs.appId, releaseId: theirRelease.id });
    expect(untouched).toMatchObject({ status: 'PUBLISHED', rolloutPercentage: 100 });
    expect((await ok<{ total: number }>(theirToken, 'list_releases', { applicationId: theirs.appId })).total).toBe(1);
  });

  it('registers a draft by address, stages its rollout, publishes and withdraws it', async () => {
    const w = await world();
    const stager = await mintPat(w, ['read', 'applications:write']);
    const staged = await ok<ReleaseDto>(stager, 'create_release', build(w, '0.9.0'));
    for (const [name, args] of [
      ['create_release', build(w, '0.9.1', { status: 'PUBLISHED' })],
      ['publish_release', { applicationId: w.appId, releaseId: staged.id }],
      ['set_release_rollout', { applicationId: w.appId, releaseId: staged.id, rolloutPercentage: 5 }],
    ] as const) {
      expect((await call<{ code: string }>(stager, name, args)).data.code, name).toBe('OPERATOR_SCOPE_INSUFFICIENT');
    }

    const token = await mintPat(w, ['read', 'applications:write', 'releases:publish']);
    await ok(token, 'create_release', build(w, '1.0.0', { status: 'PUBLISHED' }));

    const draft = await ok<ReleaseDto>(token, 'create_release', build(w, '2.0.0', { notes: 'Staged.' }));
    expect(draft).toMatchObject({ status: 'DRAFT', rolloutPercentage: 100, upload: null, publishedAt: null });
    const at = { applicationId: w.appId, releaseId: draft.id };

    expect(await ok(token, 'set_release_rollout', { ...at, rolloutPercentage: 20 })).toMatchObject({ status: 'DRAFT', rolloutPercentage: 20 });
    expect(await ok(token, 'get_release_overview', { applicationId: w.appId })).toMatchObject({
      newest: [{ channel: 'latest', platform: 'windows', version: '1.0.0', rolloutPercentage: 100, fullRolloutVersion: '1.0.0', publishedVersions: 1 }],
      drafts: 2,
    });

    expect(await ok(token, 'publish_release', at)).toMatchObject({ status: 'PUBLISHED', rolloutPercentage: 20, publishedAt: expect.any(String) });
    expect((await ok<{ newest: unknown[] }>(token, 'get_release_overview', { applicationId: w.appId })).newest).toEqual([
      { channel: 'latest', platform: 'windows', version: '2.0.0', rolloutPercentage: 20, fullRolloutVersion: '1.0.0', publishedVersions: 2 },
    ]);

    expect(await ok(token, 'withdraw_release', at)).toMatchObject({ status: 'WITHDRAWN', rolloutPercentage: 20 });
    expect(await ok(token, 'get_release', at)).toMatchObject({ status: 'WITHDRAWN', version: '2.0.0' });
    const listed = await ok<{ releases: ReleaseDto[]; total: number }>(token, 'list_releases', { applicationId: w.appId });
    expect(listed.total).toBe(3);
    expect(listed.releases.map((r) => [r.version, r.status]).sort()).toEqual([
      ['0.9.0', 'DRAFT'],
      ['1.0.0', 'PUBLISHED'],
      ['2.0.0', 'WITHDRAWN'],
    ]);
  });

  it('refuses what the REST route refuses, and takes no upload', async () => {
    const w = await world();
    const token = await mintPat(w, ['read', 'applications:write']);
    const code = async (name: string, args: Record<string, unknown>) => (await call<{ code: string }>(token, name, args)).data.code;

    expect(await code('create_release', build(w, '1.0.0-beta.1'))).toBe('VALIDATION_ERROR');
    expect(await code('create_release', build(w, '1.0.0', { artifactUrl: 'http://dl.example.com/App.exe' }))).toBe('VALIDATION_ERROR');
    expect(await code('create_release', { ...build(w, '1.0.0'), uploadId: 'up_1' })).toBe('VALIDATION_ERROR');
    expect(await code('create_release', build(w, '1.0.0+build.7', { artifactUrl: 'https://dl.example.com/App.exe' }))).toBe('RELEASE_VERSION_BUILD_METADATA');
    const release = await ok<ReleaseDto>(token, 'create_release', build(w, '1.0.0'));
    expect(await code('create_release', build(w, '1.0.0'))).toBe('RELEASE_EXISTS');
    for (const rolloutPercentage of [0, 101, 12.5]) {
      expect(await code('set_release_rollout', { applicationId: w.appId, releaseId: release.id, rolloutPercentage })).toBe('VALIDATION_ERROR');
    }
    expect(await code('publish_release', { applicationId: w.appId, releaseId: 'nope' })).toBe('RELEASE_NOT_FOUND');
  });

  it('returns nothing about the bucket credentials, the storage or the download access setting', async () => {
    const w = await world();
    const stored = await inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${w.appId}/release-storage`,
      headers: auth(w.ownerToken),
      payload: { host: 'bucket.example.com', region: 'auto', accessKeyId: 'AKIDEXAMPLEKEYID', secretAccessKey: 'very-secret-access-key' },
    });
    expect(stored.statusCode, stored.body).toBe(200);
    const token = await mintPat(w, ['read', 'applications:write', 'releases:publish']);
    const release = await ok<ReleaseDto>(token, 'create_release', build(w, '1.0.0', { status: 'PUBLISHED' }));

    const outputs = [
      await call(token, 'list_releases', { applicationId: w.appId }),
      await call(token, 'get_release', { applicationId: w.appId, releaseId: release.id }),
      await call(token, 'get_release_overview', { applicationId: w.appId }),
      await call(token, 'set_release_rollout', { applicationId: w.appId, releaseId: release.id, rolloutPercentage: 50 }),
    ];
    for (const output of outputs) {
      expect(output.isError, output.text).toBe(false);
      for (const leak of ['AKIDEXAMPLEKEYID', 'very-secret-access-key', 'credentials', 'releaseDownloadAccess', 'bucket.example.com', 'usedBytes', '"storage"']) {
        expect(output.text, leak).not.toContain(leak);
      }
    }
    const names = allOperatorTools.map((t) => t.name);
    expect(names.filter((name) => /storage|download_access|release_settings|upload/.test(name))).toEqual([]);
  });
});
