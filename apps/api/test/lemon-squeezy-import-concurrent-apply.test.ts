/**
 * Applying a Lemon Squeezy import more than once, at once or in turn, writes
 * each key, customer and instance exactly once.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { LS_API_KEY, RECORDED, serveRecordedLemonSqueezy } from './lemon-squeezy-stub.js';

operatorsConfirmTheirEmail();

const slug = 'lsmig-race';
const RACERS = 8;
/** The recorded store: four usable keys, two customers, two instances on those keys. */
const STORE = { licences: 4, customers: 2, instances: 2 };

describe('Lemon Squeezy import applied concurrently', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;

  const auth = () => ({ authorization: `Bearer ${token}` });

  async function dryRun(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports`,
      headers: auth(),
      payload: { apiKey: LS_API_KEY },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json().data as { runId: string }).runId;
  }

  const apply = (runId: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports/${runId}/apply`,
      headers: auth(),
      payload: { apiKey: LS_API_KEY, confirm: slug },
    });

  async function expectStoreImportedOnce(): Promise<void> {
    expect(await prisma.license.count({ where: { applicationId: appId } })).toBe(STORE.licences);
    expect(await prisma.endUser.count({ where: { applicationId: appId } })).toBe(STORE.customers);
    expect(await prisma.licenseActivation.count({ where: { applicationId: appId } })).toBe(STORE.instances);
  }

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  beforeEach(async () => {
    const op = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: 'op-lsrace@example.com', password: 'pw-one-two-three', workspaceName: 'WS lsrace' },
    });
    token = (op.json().data as { accessToken: string }).accessToken;
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: auth(),
      payload: { name: 'Race', slug, enableBilling: true },
    });
    appId = (created.json().data as { id: string }).id;
    serveRecordedLemonSqueezy(RECORDED);
  });

  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => app.close());

  it('applies one run once, however many applies race for it', async () => {
    const runId = await dryRun();
    const results = await Promise.all(Array.from({ length: RACERS }, () => apply(runId)));
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, ...Array<number>(RACERS - 1).fill(409)]);
    expect(results.find((r) => r.statusCode === 200)!.json().data).toEqual({ imported: STORE.licences, failed: 0 });
    await expectStoreImportedOnce();

    const again = await apply(runId);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('IMPORT_RUN_NOT_READY');
  });

  it('writes each key once when separate runs over the same store apply together', async () => {
    const runIds: string[] = [];
    for (let i = 0; i < RACERS; i++) runIds.push(await dryRun());
    const results = await Promise.all(runIds.map((id) => apply(id)));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    const imported = results.reduce((sum, r) => sum + (r.json().data as { imported: number }).imported, 0);
    expect(imported).toBe(STORE.licences);
    await expectStoreImportedOnce();
  });
});
