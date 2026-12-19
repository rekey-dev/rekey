/**
 * The release tools of one Application, each against a stub that records the
 * request: method, path, body and the credential it carried.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { AdminClient } from '../src/client.js';
import { tools } from '../src/tools.js';
import {
  RELEASE_ARCHES as API_ARCHES,
  RELEASE_FORMATS as API_FORMATS,
  RELEASE_PLATFORMS as API_PLATFORMS,
} from '../../../apps/api/src/modules/releases/release-schemas.js';

interface Recorded {
  key: string;
  body: unknown;
  auth: string | undefined;
}

const OPERATOR_TOKEN = 'rp_op_test-token';
const APP = '/api/v1/tenant/applications/app_1';
const RELEASE = { applicationId: 'app_1', releaseId: 'rel_1' };
const BUILD = { applicationId: 'app_1', version: '1.4.0', platform: 'windows', arch: 'x64', artifactUrl: 'https://dl.example.com/App-1.4.0.exe', sha512: 'c2hh', size: 21 };

const READS: Record<string, Record<string, unknown>> = {
  list_releases: { applicationId: 'app_1' },
  get_release: RELEASE,
  get_release_overview: { applicationId: 'app_1' },
};
const WRITES: Record<string, Record<string, unknown>> = {
  create_release: BUILD,
  publish_release: RELEASE,
  withdraw_release: RELEASE,
  set_release_rollout: { ...RELEASE, rolloutPercentage: 25 },
};

function tool(name: string) {
  const found = tools.find((each) => each.name === name);
  if (!found) throw new Error(`no tool named ${name}`);
  return found;
}

describe('@rekey.dev/mcp release tools', () => {
  let server: Server;
  const requests: Recorded[] = [];
  const answers = new Map<string, unknown>();
  let operator: AdminClient;
  let adminOnly: AdminClient;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString();
      });
      req.on('end', () => {
        const key = `${req.method} ${req.url}`;
        requests.push({ key, body: raw === '' ? undefined : JSON.parse(raw), auth: req.headers.authorization });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ success: true, data: answers.get(key) ?? { answered: key } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    operator = new AdminClient({ apiUrl: url, adminKey: 'x'.repeat(40), operatorToken: OPERATOR_TOKEN });
    adminOnly = new AdminClient({ apiUrl: url, adminKey: 'x'.repeat(40) });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    requests.length = 0;
    answers.clear();
  });

  async function call(name: string, args: Record<string, unknown>, client: AdminClient = operator): Promise<unknown> {
    const found = tool(name);
    return found.execute(client, found.inputSchema.parse(args));
  }

  it.each(Object.entries({ ...READS, ...WRITES }))('%s carries the operator token, never the admin key', async (name, args) => {
    await call(name, args);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.auth).toBe(`Bearer ${OPERATOR_TOKEN}`);
  });

  it.each(Object.entries(WRITES))('%s is refused without an operator token, sends nothing, and says it is a write', async (name, args) => {
    await expect(call(name, args, adminOnly)).rejects.toMatchObject({ code: 'OPERATOR_TOKEN_MISSING', fix: expect.stringContaining('applications:write') });
    expect(requests).toEqual([]);
    const { description } = tool(name);
    expect(description.startsWith('WRITE')).toBe(true);
    expect(description).toContain('applications:write');
    expect(description).toContain('only when the user explicitly asks');
  });

  it.each(Object.entries(READS))('%s is refused without an operator token, naming the read scope', async (name, args) => {
    await expect(call(name, args, adminOnly)).rejects.toMatchObject({ code: 'OPERATOR_TOKEN_MISSING', fix: expect.stringContaining('scoped to read)') });
    expect(requests).toEqual([]);
  });

  it('reads the list with its paging and one release by id', async () => {
    await call('list_releases', { applicationId: 'app_1', limit: 10, offset: 20 });
    await call('get_release', RELEASE);
    expect(requests.map((r) => r.key)).toEqual([`GET ${APP}/releases?limit=10&offset=20`, `GET ${APP}/releases/rel_1`]);
  });

  it('returns the overview without the storage block', async () => {
    const newest = [{ channel: 'latest', platform: 'windows', version: '2.0.0', rolloutPercentage: 20, fullRolloutVersion: '1.0.0' }];
    answers.set(`GET ${APP}/release-overview`, { newest, drafts: 1, storage: { uploads: 'OWN', usedBytes: 5 }, manifestMirror: null });
    expect(await call('get_release_overview', { applicationId: 'app_1' })).toEqual({ newest, drafts: 1, manifestMirror: null });
  });

  it('registers a release as a DRAFT unless told to publish, with only the fields sent, and takes no upload', async () => {
    await call('create_release', { ...BUILD, rolloutPercentage: 10, uploadId: 'up_1' });
    await call('create_release', { ...BUILD, status: 'PUBLISHED' });
    const { applicationId: _path, ...body } = BUILD;
    expect(requests).toEqual([
      { key: `POST ${APP}/releases`, body: { ...body, rolloutPercentage: 10, status: 'DRAFT' }, auth: `Bearer ${OPERATOR_TOKEN}` },
      { key: `POST ${APP}/releases`, body: { ...body, status: 'PUBLISHED' }, auth: `Bearer ${OPERATOR_TOKEN}` },
    ]);
  });

  it('takes the platforms, architectures and formats the API takes', () => {
    const shape = tool('create_release').inputSchema.shape as Record<string, { unwrap?: () => { options: string[] }; options?: string[] }>;
    const options = (name: string) => shape[name]!.options ?? shape[name]!.unwrap!().options;
    expect(options('platform')).toEqual([...API_PLATFORMS]);
    expect(options('arch')).toEqual([...API_ARCHES]);
    expect(options('format')).toEqual([...API_FORMATS]);
  });

  it('publishes, withdraws and sets the rollout with one patch each', async () => {
    await call('publish_release', RELEASE);
    await call('withdraw_release', RELEASE);
    await call('set_release_rollout', { ...RELEASE, rolloutPercentage: 25 });
    expect(requests.map((r) => [r.key, r.body])).toEqual([
      [`PATCH ${APP}/releases/rel_1`, { status: 'PUBLISHED' }],
      [`PATCH ${APP}/releases/rel_1`, { status: 'WITHDRAWN' }],
      [`PATCH ${APP}/releases/rel_1`, { rolloutPercentage: 25 }],
    ]);
  });

  it.each([0, 101, 2.5])('refuses a rollout of %s before any request', async (rolloutPercentage) => {
    await expect(call('set_release_rollout', { ...RELEASE, rolloutPercentage })).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  it('has no tool for the storage credentials, the download access setting, an upload or a delete', () => {
    expect(tools.map((t) => t.name).filter((name) => /storage|access|upload|delete_release/.test(name))).toEqual([]);
  });
});
