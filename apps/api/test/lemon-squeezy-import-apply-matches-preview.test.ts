/**
 * An apply writes only what its dry run previewed: the same store, and each
 * key to the customer the preview named.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { hashLicenseKey } from '../src/lib/license-keys.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import {
  ACTIVE_KEY,
  LS_API_KEY,
  RECORDED,
  fixture,
  lemonSqueezyStub,
  serveRecordedLemonSqueezy,
} from './lemon-squeezy-stub.js';

operatorsConfirmTheirEmail();

const slug = 'lsmig-preview-match';

describe('Lemon Squeezy import apply matches its preview', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;

  const auth = () => ({ authorization: `Bearer ${token}` });

  async function dryRun(payload: Record<string, unknown>): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports`,
      headers: auth(),
      payload: { apiKey: LS_API_KEY, ...payload },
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

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  beforeEach(async () => {
    const op = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: 'op-lspreview@example.com', password: 'pw-one-two-three', workspaceName: 'WS lspreview' },
    });
    token = (op.json().data as { accessToken: string }).accessToken;
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: auth(),
      payload: { name: 'Preview', slug, enableBilling: true },
    });
    appId = (created.json().data as { id: string }).id;
    lemonSqueezyStub.requests.length = 0;
    serveRecordedLemonSqueezy(RECORDED);
  });

  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => app.close());

  it('reads the same store at apply as the dry run did', async () => {
    const runId = await dryRun({ storeId: 1 });
    lemonSqueezyStub.requests.length = 0;
    await apply(runId);
    // Later pages follow Lemon Squeezy's own next link, which carries the filter.
    const firstKeyRead = lemonSqueezyStub.requests.find((r) => r.url.includes('/v1/license-keys?'));
    expect(decodeURIComponent(firstKeyRead!.url)).toContain('filter[store_id]=1');
  });

  it("refuses a key whose customer's email changed since the preview", async () => {
    const runId = await dryRun({});
    const page1 = structuredClone(fixture('license-keys-page-1')) as { data: Array<{ attributes: Record<string, unknown> }> };
    const active = page1.data.find((d) => d.attributes.key === ACTIVE_KEY)!;
    active.attributes.user_email = 'someone-else@example.com';
    lemonSqueezyStub.pages = { ...RECORDED, '/v1/license-keys#1': page1 };

    const result = await apply(runId);
    expect(result.failed).toBe(1);
    expect(await prisma.license.findUnique({ where: { keyHash: hashLicenseKey(ACTIVE_KEY) } })).toBeNull();
    expect(await prisma.endUser.count({ where: { applicationId: appId, email: 'someone-else@example.com' } })).toBe(0);
  });
});
