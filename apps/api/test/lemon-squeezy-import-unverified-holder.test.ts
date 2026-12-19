/**
 * Someone who registers the buyer's address before the import, and never
 * proves the mailbox, gains nothing from the import: the licence is not
 * attached to their account, so they cannot list it, see its machines or free
 * its seats. Once the real buyer proves the mailbox, a new import brings the
 * key in for them.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashLicenseKey } from '../src/lib/license-keys.js';
import { claimUnverifiedAccount } from '../src/modules/auth/user-lifecycle.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { ACTIVE_INSTANCE, ACTIVE_KEY, LS_API_KEY, RECORDED, serveRecordedLemonSqueezy } from './lemon-squeezy-stub.js';

operatorsConfirmTheirEmail();

const slug = 'lsmig-squat';
const BUYER = 'john@example.com';

describe('Lemon Squeezy import and an unverified account at the buyer address', () => {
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

  async function apply(runId: string): Promise<{ imported: number; failed: number }> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports/${runId}/apply`,
      headers: auth(),
      payload: { apiKey: LS_API_KEY, confirm: slug },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  }

  async function buyerItems(runId: string): Promise<Array<{ outcome: string; detail: Record<string, unknown> }>> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports/${runId}`,
      headers: auth(),
    });
    const items = res.json().data.items.items as Array<{ email: string; outcome: string; detail: Record<string, unknown> }>;
    return items.filter((i) => i.email === BUYER);
  }

  const validate = () =>
    app.inject({
      method: 'POST',
      url: `/api/v1/lemon-squeezy/${slug}/v1/licenses/validate`,
      payload: { license_key: ACTIVE_KEY, instance_id: ACTIVE_INSTANCE },
    });

  const registerSquatter = () =>
    prisma.endUser.create({
      data: { applicationId: appId, email: BUYER, passwordHash: 'squatter-chose-this', emailVerified: false },
    });

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  beforeEach(async () => {
    const op = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: 'op-lssquat@example.com', password: 'pw-one-two-three', workspaceName: 'WS lssquat' },
    });
    token = (op.json().data as { accessToken: string }).accessToken;
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: auth(),
      payload: { name: 'Squat', slug, enableBilling: true },
    });
    appId = (created.json().data as { id: string }).id;
    serveRecordedLemonSqueezy(RECORDED);
  });

  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => app.close());

  it('does not attach the licence to an account registered before the dry run', async () => {
    const squatter = await registerSquatter();
    const runId = await dryRun();
    const items = await buyerItems(runId);
    expect(items.map((i) => i.outcome)).toEqual(['skip_unverified_holder', 'skip_unverified_holder']);

    await apply(runId);
    expect(await prisma.license.count({ where: { endUserId: squatter.id } })).toBe(0);
    expect((await validate()).statusCode).toBe(404);
  });

  it('refuses at apply an account registered after the dry run', async () => {
    const runId = await dryRun();
    expect((await buyerItems(runId)).map((i) => i.outcome)).toEqual(['create', 'create']);
    const squatter = await registerSquatter();

    await apply(runId);
    const items = await buyerItems(runId);
    expect(items.map((i) => i.outcome)).toEqual(['error', 'error']);
    expect(items[0]!.detail.reason).toMatch(/never confirmed the address/);
    expect(await prisma.license.count({ where: { endUserId: squatter.id } })).toBe(0);
    expect((await validate()).statusCode).toBe(404);
  });

  it('brings the key in for the buyer once they prove the mailbox', async () => {
    const squatter = await registerSquatter();
    await apply(await dryRun());
    await prisma.$transaction((tx) => claimUnverifiedAccount(tx, squatter, { via: 'magic_link' }));

    const runId = await dryRun();
    expect((await buyerItems(runId)).map((i) => i.outcome)).toEqual(['create', 'create']);
    await apply(runId);
    const res = await validate();
    expect(res.statusCode).toBe(200);
    expect(res.json().meta.customer_email).toBe(BUYER);
    const licence = await prisma.license.findUniqueOrThrow({ where: { keyHash: hashLicenseKey(ACTIVE_KEY) } });
    expect(licence.endUserId).toBe(squatter.id);
  });

  it('treats a social sign-in with an unconfirmed address the same way', async () => {
    const squatter = await prisma.endUser.create({ data: { applicationId: appId, email: BUYER, emailVerified: false } });
    await prisma.oAuthIdentity.create({
      data: { applicationId: appId, endUserId: squatter.id, provider: 'github', providerAccountId: 'squatter', email: BUYER },
    });
    const runId = await dryRun();
    expect((await buyerItems(runId)).map((i) => i.outcome)).toEqual(['skip_unverified_holder', 'skip_unverified_holder']);
  });

  it('attaches to an unverified account nobody can sign in to', async () => {
    const quiet = await prisma.endUser.create({ data: { applicationId: appId, email: BUYER, emailVerified: false } });
    const runId = await dryRun();
    const items = await buyerItems(runId);
    expect(items.map((i) => [i.outcome, i.detail.endUser])).toEqual([
      ['create', 'match'],
      ['create', 'match'],
    ]);
    await apply(runId);
    expect(await prisma.license.count({ where: { endUserId: quiet.id } })).toBe(2);
  });
});
