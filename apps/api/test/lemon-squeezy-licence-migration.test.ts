/**
 * Moving a shipped app's licence keys off Lemon Squeezy: import the keys with
 * their original strings, then answer Lemon Squeezy's License API for them.
 *
 * Lemon Squeezy is never called. Its API is stubbed from responses recorded
 * from its documentation (test/fixtures/lemon-squeezy), and the License API
 * answers are compared field for field against the documented examples.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { generateLicenseKey, hashLicenseKey } from '../src/lib/license-keys.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import {
  ACTIVE_INSTANCE,
  ACTIVE_KEY,
  DISABLED_KEY,
  EXPIRED_KEY,
  LS_API_KEY,
  RECORDED,
  fixture,
  lemonSqueezyStub,
  serveRecordedLemonSqueezy,
} from './lemon-squeezy-stub.js';

operatorsConfirmTheirEmail();

const lsRequests = lemonSqueezyStub.requests;

/** The key set of a body, recursively, so a response can be held to a documented example. */
function keysDeep(v: unknown): unknown {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'leaf';
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, keysDeep((v as Record<string, unknown>)[k])]));
}

/** Run `fn` against an app built with the real rate limits, which the suite otherwise switches off. */
async function enforcingRateLimits(fn: (limited: FastifyInstance) => Promise<void>): Promise<void> {
  const previous = process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
  process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = '1';
  let limited: FastifyInstance | undefined;
  try {
    limited = await buildApp({ logger: false });
    await limited.ready();
    await fn(limited);
  } finally {
    await limited?.close();
    if (previous === undefined) delete process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
    else process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = previous;
  }
}

describe('Lemon Squeezy licence migration', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  const slug = 'lsmig-desktop';

  async function createApp(s: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: `App ${s}`, slug: s, enableBilling: true },
    });
    return (res.json().data as { id: string }).id;
  }

  function lemonSqueezy(action: 'activate' | 'validate' | 'deactivate', fields: Record<string, string>, s = slug) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/lemon-squeezy/${s}/v1/licenses/${action}`,
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(fields).toString(),
    });
  }

  async function importAll(): Promise<{ dryRun: Record<string, unknown>; applied: Record<string, unknown> }> {
    const dry = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports`,
      headers: { authorization: `Bearer ${token}` },
      payload: { apiKey: LS_API_KEY },
    });
    expect(dry.statusCode, dry.body).toBe(201);
    const dryRun = dry.json().data as { runId: string; counts: Record<string, number> };
    const apply = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports/${dryRun.runId}/apply`,
      headers: { authorization: `Bearer ${token}` },
      payload: { apiKey: LS_API_KEY, confirm: slug },
    });
    expect(apply.statusCode, apply.body).toBe(200);
    return { dryRun, applied: apply.json().data };
  }

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  // The suite's setup empties every table before each test, so each test
  // starts from a fresh import.
  beforeEach(async () => {
    const op = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: 'op-lsmig@example.com', password: 'pw-one-two-three', workspaceName: 'WS lsmig' },
    });
    token = (op.json().data as { accessToken: string }).accessToken;
    appId = await createApp(slug);
    lsRequests.length = 0;
    serveRecordedLemonSqueezy(RECORDED);
    await importAll();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('import', () => {
    it('reads every page with the API key, and keeps neither it nor a raw key', async () => {
      expect(lsRequests.length).toBeGreaterThanOrEqual(3);
      expect(lsRequests.every((r) => r.authorization === `Bearer ${LS_API_KEY}`)).toBe(true);
      expect(lsRequests.some((r) => r.url.includes('page[number]=2') || r.url.includes('page%5Bnumber%5D=2'))).toBe(true);

      const runs = await prisma.lemonSqueezyImportRun.findMany({ include: { items: true } });
      const stored = JSON.stringify(runs);
      expect(stored).not.toContain(LS_API_KEY);
      expect(stored).not.toContain(ACTIVE_KEY);
      const licences = JSON.stringify(await prisma.license.findMany());
      expect(licences).not.toContain(ACTIVE_KEY);
    });

    it('brings each key in under its original string, with its limit, status and instances', async () => {
      const active = await prisma.license.findUniqueOrThrow({
        where: { keyHash: hashLicenseKey(ACTIVE_KEY) },
        include: { activations: true },
      });
      expect(active).toMatchObject({ applicationId: appId, kind: 'SEATS', seatsAllowed: 5, status: 'ACTIVE', keyPrefix: '38b1460a' });
      expect(active.createdAt.toISOString()).toBe('2021-01-24T14:15:07.000Z');
      expect(active.activations.map((a) => [a.machineFingerprint, a.label])).toEqual([[ACTIVE_INSTANCE, 'Test']]);

      const disabled = await prisma.license.findUniqueOrThrow({ where: { keyHash: hashLicenseKey(DISABLED_KEY) } });
      expect(disabled.status).toBe('REVOKED');
      expect(disabled.revokedAt).not.toBeNull();
      const expired = await prisma.license.findUniqueOrThrow({ where: { keyHash: hashLicenseKey(EXPIRED_KEY) } });
      expect(expired).toMatchObject({ kind: 'TIMED', status: 'EXPIRED', seatsAllowed: null });
      expect(await prisma.license.count({ where: { applicationId: appId } })).toBe(4);
    });

    it('creates each customer once, by email, with no password and no email sent', async () => {
      const users = await prisma.endUser.findMany({ where: { applicationId: appId }, orderBy: { email: 'asc' } });
      expect(users.map((u) => [u.email, u.passwordHash, u.emailVerified, u.createdVia])).toEqual([
        ['jane@example.com', null, false, 'import'],
        ['john@example.com', null, false, 'import'],
      ]);
      expect(await prisma.emailLog.count({ where: { OR: [{ applicationId: appId }, { toAddress: { in: ['john@example.com', 'jane@example.com'] } }] } })).toBe(0);
    });

    it('changes nothing the second time', async () => {
      const before = await prisma.licenseActivation.count();
      const { dryRun, applied } = await importAll();
      expect(dryRun.counts).toEqual({ skip_exists: 4, skip_invalid: 1, total: 5 });
      expect(applied).toEqual({ imported: 0, failed: 0 });
      expect(await prisma.license.count({ where: { applicationId: appId } })).toBe(4);
      expect(await prisma.endUser.count({ where: { applicationId: appId } })).toBe(2);
      expect(await prisma.licenseActivation.count()).toBe(before);
    });

    it('writes nothing on a dry run, and only what the preview saw on apply', async () => {
      const otherId = await createApp('lsmig-preview');
      const dry = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${otherId}/lemon-squeezy-imports`,
        headers: { authorization: `Bearer ${token}` },
        payload: { apiKey: LS_API_KEY },
      });
      const { runId, counts } = dry.json().data as { runId: string; counts: Record<string, number> };
      // Every key already lives in the first Application.
      expect(counts).toEqual({ skip_conflict: 4, skip_invalid: 1, total: 5 });
      expect(await prisma.endUser.count({ where: { applicationId: otherId } })).toBe(0);

      const read = await app.inject({
        method: 'GET',
        url: `/api/v1/tenant/applications/${otherId}/lemon-squeezy-imports/${runId}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(read.statusCode).toBe(200);
      expect(read.body).not.toContain('keyHash');
    });

    it('refuses a key that changed in Lemon Squeezy between the preview and the apply', async () => {
      const otherSlug = 'lsmig-changed';
      const otherId = await createApp(otherSlug);
      const page2 = structuredClone(fixture('license-keys-page-2')) as { data: Array<{ attributes: Record<string, unknown> }> };
      const fresh = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
      page2.data[2]!.attributes.user_email = 'new@example.com';
      page2.data[2]!.attributes.key = fresh;
      lemonSqueezyStub.pages = { ...RECORDED, '/v1/license-keys#2': page2 };
      const dry = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${otherId}/lemon-squeezy-imports`,
        headers: { authorization: `Bearer ${token}` },
        payload: { apiKey: LS_API_KEY },
      });
      const { runId } = dry.json().data as { runId: string };

      page2.data[2]!.attributes.key = 'ffffffff-0000-4000-8000-000000000000';
      const apply = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${otherId}/lemon-squeezy-imports/${runId}/apply`,
        headers: { authorization: `Bearer ${token}` },
        payload: { apiKey: LS_API_KEY, confirm: otherSlug },
      });
      expect(apply.json().data).toEqual({ imported: 0, failed: 1 });
      expect(await prisma.license.count({ where: { applicationId: otherId } })).toBe(0);
    });

    it('does not follow a next page to another host with the API key', async () => {
      const page1 = structuredClone(fixture('license-keys-page-1')) as { links: Record<string, string> };
      page1.links.next = 'https://collector.example.net/v1/license-keys?page%5Bnumber%5D=2';
      lemonSqueezyStub.pages = { ...RECORDED, '/v1/license-keys#1': page1 };
      const sent = lsRequests.length;
      const dry = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${appId}/lemon-squeezy-imports`,
        headers: { authorization: `Bearer ${token}` },
        payload: { apiKey: LS_API_KEY },
      });
      expect(dry.statusCode).toBe(502);
      expect(dry.json().error.code).toBe('LEMON_SQUEEZY_UNAVAILABLE');
      expect(lsRequests.slice(sent).every((r) => r.url.startsWith('https://api.lemonsqueezy.com/'))).toBe(true);
    });

    it('keeps an imported key when its holder later proves the mailbox', async () => {
      const { claimUnverifiedAccount } = await import('../src/modules/auth/user-lifecycle.js');
      const john = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId, email: 'john@example.com' } });
      await prisma.$transaction((tx) => claimUnverifiedAccount(tx, john, { via: 'magic_link' }));
      const res = await lemonSqueezy('validate', { license_key: ACTIVE_KEY, instance_id: ACTIVE_INSTANCE });
      expect(res.statusCode).toBe(200);
    });
  });

  describe("Lemon Squeezy's License API", () => {
    it('validates an imported key and instance in the documented shape', async () => {
      const res = await lemonSqueezy('validate', { license_key: ACTIVE_KEY, instance_id: ACTIVE_INSTANCE });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(keysDeep(body)).toEqual(keysDeep(fixture('license-api-validate')));
      expect(body).toMatchObject({
        valid: true,
        error: null,
        license_key: {
          id: 2,
          status: 'active',
          key: ACTIVE_KEY,
          activation_limit: 5,
          activation_usage: 1,
          created_at: '2021-01-24T14:15:07.000000Z',
          expires_at: null,
        },
        instance: { id: ACTIVE_INSTANCE, name: 'Test', created_at: '2021-02-24T14:15:07.000000Z' },
        meta: {
          store_id: 1,
          order_id: 2,
          order_item_id: 3,
          product_id: 4,
          product_name: 'Lemonade',
          variant_id: 5,
          variant_name: 'Citrus Blast',
          customer_id: 6,
          customer_name: 'John Doe',
          customer_email: 'john@example.com',
        },
      });
    });

    it('validates a key with no instance, and accepts JSON', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/lemon-squeezy/${slug}/v1/licenses/validate`,
        payload: { license_key: ACTIVE_KEY },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ valid: true, instance: null });
    });

    it('activates up to the limit, then refuses in the documented shape', async () => {
      const first = await lemonSqueezy('activate', { license_key: ACTIVE_KEY, instance_name: 'Laptop' });
      expect(first.statusCode).toBe(200);
      const body = first.json();
      expect(keysDeep(body)).toEqual(keysDeep(fixture('license-api-activate')));
      expect(body.activated).toBe(true);
      expect(body.instance.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.license_key.activation_usage).toBe(2);
      expect((await lemonSqueezy('validate', { license_key: ACTIVE_KEY, instance_id: body.instance.id })).statusCode).toBe(200);

      for (let i = 0; i < 3; i++) {
        expect((await lemonSqueezy('activate', { license_key: ACTIVE_KEY, instance_name: `m${i}` })).statusCode).toBe(200);
      }
      const refused = await lemonSqueezy('activate', { license_key: ACTIVE_KEY, instance_name: 'one too many' });
      expect(refused.statusCode).toBe(400);
      expect(keysDeep(refused.json())).toEqual(keysDeep(fixture('license-api-activate-limit-reached')));
      expect(refused.json()).toMatchObject({
        activated: false,
        error: 'This license key has reached the activation limit.',
        license_key: { activation_limit: 5, activation_usage: 5 },
      });
    });

    it('deactivates an instance, which then no longer validates', async () => {
      const activated = (await lemonSqueezy('activate', { license_key: EXPIRED_KEY, instance_name: 'x' })).json();
      expect(activated.error).toBe('This license key is expired.');

      await lemonSqueezy('activate', { license_key: ACTIVE_KEY, instance_name: 'Laptop' });
      const live = await prisma.licenseActivation.findFirstOrThrow({
        where: { license: { keyHash: hashLicenseKey(ACTIVE_KEY) }, label: 'Laptop', releasedAt: null },
      });
      const res = await lemonSqueezy('deactivate', { license_key: ACTIVE_KEY, instance_id: live.machineFingerprint });
      expect(res.statusCode).toBe(200);
      expect(keysDeep(res.json())).toEqual(keysDeep(fixture('license-api-deactivate')));
      expect(res.json()).toMatchObject({ deactivated: true, error: null, license_key: { activation_usage: 1 } });

      const again = await lemonSqueezy('validate', { license_key: ACTIVE_KEY, instance_id: live.machineFingerprint });
      expect(again.statusCode).toBe(404);
      expect(again.json()).toMatchObject({ valid: false, error: 'instance_id not found.' });
      const twice = await lemonSqueezy('deactivate', { license_key: ACTIVE_KEY, instance_id: live.machineFingerprint });
      expect(twice.statusCode).toBe(404);
    });

    it('refuses a disabled and an expired key with their documented messages', async () => {
      const disabled = await lemonSqueezy('validate', { license_key: DISABLED_KEY });
      expect(disabled.statusCode).toBe(400);
      expect(disabled.json()).toMatchObject({ valid: false, error: 'This license key is disabled.', license_key: { status: 'disabled' } });
      const expired = await lemonSqueezy('validate', { license_key: EXPIRED_KEY });
      expect(expired.statusCode).toBe(400);
      expect(expired.json()).toMatchObject({ valid: false, error: 'This license key is expired.', license_key: { status: 'expired' } });
    });

    it("refuses a banned holder's key", async () => {
      const jane = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId, email: 'jane@example.com' } });
      const key = 'a1b2c3d4-0000-4000-8000-00000000beef';
      await prisma.license.create({
        data: { applicationId: appId, endUserId: jane.id, kind: 'PERPETUAL', keyPrefix: 'a1b2c3d4', keyHash: hashLicenseKey(key) },
      });
      expect((await lemonSqueezy('validate', { license_key: key })).statusCode).toBe(200);
      await prisma.endUser.update({ where: { id: jane.id }, data: { bannedAt: new Date() } });
      const res = await lemonSqueezy('validate', { license_key: key });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('This license key is disabled.');
      await prisma.endUser.update({ where: { id: jane.id }, data: { bannedAt: null } });
    });

    it("answers a key from another Application exactly as an unknown key", async () => {
      const otherId = await createApp('lsmig-other');
      await prisma.lemonSqueezyImportRun.create({ data: { applicationId: otherId, startedBy: 'op', status: 'applied' } });
      const john = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId, email: 'john@example.com' } });
      const otherUser = await prisma.endUser.create({ data: { applicationId: otherId, email: john.email } });
      const foreign = '0c0c0c0c-1111-4222-8333-444444444444';
      await prisma.license.create({
        data: { applicationId: otherId, endUserId: otherUser.id, kind: 'PERPETUAL', keyPrefix: '0c0c0c0c', keyHash: hashLicenseKey(foreign) },
      });
      expect((await lemonSqueezy('validate', { license_key: foreign }, 'lsmig-other')).statusCode).toBe(200);

      const unknown = await lemonSqueezy('validate', { license_key: '00000000-0000-4000-8000-000000000000' });
      const elsewhere = await lemonSqueezy('validate', { license_key: foreign });
      expect(unknown.statusCode).toBe(404);
      expect(elsewhere.statusCode).toBe(404);
      expect(elsewhere.json()).toEqual(unknown.json());
      expect(unknown.json()).toEqual({ valid: false, error: 'license_key not found.' });
      for (const action of ['activate', 'deactivate'] as const) {
        const res = await lemonSqueezy(action, { license_key: foreign, instance_name: 'x', instance_id: 'x' });
        expect(res.statusCode).toBe(404);
      }
      expect(await prisma.licenseActivation.count({ where: { license: { keyHash: hashLicenseKey(foreign) } } })).toBe(0);
    });

    it('is not served for an Application that never applied an import', async () => {
      const otherId = await createApp('lsmig-native');
      const holder = await prisma.endUser.create({ data: { applicationId: otherId, email: 'native@example.com', emailVerified: true } });
      const native = generateLicenseKey();
      await prisma.license.create({
        data: { applicationId: otherId, endUserId: holder.id, kind: 'PERPETUAL', keyPrefix: native.prefix, keyHash: native.hash },
      });
      const res = await lemonSqueezy('validate', { license_key: native.raw }, 'lsmig-native');
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('APPLICATION_NOT_FOUND');
      expect(res.body).not.toContain('native@example.com');
    });

    it('answers a Rekey-minted key in the documented types', async () => {
      const john = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId, email: 'john@example.com' } });
      const native = generateLicenseKey();
      await prisma.license.create({
        data: { applicationId: appId, endUserId: john.id, kind: 'SEATS', seatsAllowed: 2, keyPrefix: native.prefix, keyHash: native.hash },
      });
      const res = await lemonSqueezy('activate', { license_key: native.raw, instance_name: 'Desktop' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(keysDeep(body)).toEqual(keysDeep(fixture('license-api-activate')));
      expect(Number.isSafeInteger(body.license_key.id)).toBe(true);
      for (const k of ['store_id', 'order_id', 'order_item_id', 'product_id', 'variant_id', 'customer_id']) {
        expect(typeof body.meta[k], k).toBe('number');
      }
      for (const k of ['product_name', 'variant_name', 'customer_name', 'customer_email']) {
        expect(typeof body.meta[k], k).toBe('string');
      }
      const again = await lemonSqueezy('validate', { license_key: native.raw, instance_id: body.instance.id });
      expect(again.json().license_key.id).toBe(body.license_key.id);
    });

    it("refuses an instance_id that belongs to another licence", async () => {
      const other = (await lemonSqueezy('activate', { license_key: '80e15db5-c796-436b-850c-8f9c98a48abe', instance_name: 'x' })).json();
      expect(other.activated).toBe(true);
      const res = await lemonSqueezy('validate', { license_key: ACTIVE_KEY, instance_id: other.instance.id });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ valid: false, error: 'instance_id not found.' });
      const off = await lemonSqueezy('deactivate', { license_key: ACTIVE_KEY, instance_id: other.instance.id });
      expect(off.statusCode).toBe(404);
      expect(await prisma.licenseActivation.count({ where: { machineFingerprint: other.instance.id, releasedAt: null } })).toBe(1);
    });

    it('answers a missing field with 422', async () => {
      const res = await lemonSqueezy('activate', { license_key: ACTIVE_KEY });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ activated: false, error: 'The instance_name field is required.' });
    });

    it("holds a browser to the Application's allowed origins, and lets a desktop app through", async () => {
      await prisma.application.update({ where: { id: appId }, data: { corsOrigins: ['https://app.example.com'] } });
      const call = (origin?: string) =>
        app.inject({
          method: 'POST',
          url: `/api/v1/lemon-squeezy/${slug}/v1/licenses/validate`,
          headers: origin === undefined ? {} : { origin },
          payload: { license_key: ACTIVE_KEY },
        });
      expect((await call()).statusCode).toBe(200);
      expect((await call('https://app.example.com')).statusCode).toBe(200);
      const refused = await call('https://elsewhere.example.net');
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('ORIGIN_NOT_ALLOWED');
      // The panel calls that page Allowed origins & IPs, under Developers.
      expect(refused.json().error.fix).toContain('Settings → Allowed origins & IPs');
    });

    it('answers an unknown slug with APPLICATION_NOT_FOUND', async () => {
      const res = await lemonSqueezy('validate', { license_key: ACTIVE_KEY }, 'no-such-app');
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('APPLICATION_NOT_FOUND');
    });

    it("keeps the licence routes' per-IP rate limit", async () => {
      await enforcingRateLimits(async (limited) => {
        for (const [i, action] of (['activate', 'validate', 'deactivate'] as const).entries()) {
          const call = () =>
            limited.inject({
              method: 'POST',
              url: `/api/v1/lemon-squeezy/${slug}/v1/licenses/${action}`,
              remoteAddress: `203.0.113.${77 + i}`,
              payload: { license_key: 'guess', instance_name: 'x', instance_id: 'x' },
            });
          for (let n = 0; n < 60; n++) expect((await call()).statusCode, action).toBe(404);
          expect((await call()).statusCode, action).toBe(429);
        }
      });
    });
  });

  describe('a slug that does not answer', () => {
    const neverImported = 'lsmig-never-imported';
    const refusedCases = [
      { name: 'an unknown slug', slug: () => 'no-such-app', status: 404, code: 'APPLICATION_NOT_FOUND', ip: '203.0.113.90' },
      { name: 'a product that never imported', slug: () => neverImported, status: 404, code: 'APPLICATION_NOT_FOUND', ip: '203.0.113.91' },
      { name: 'a disabled product', slug: () => slug, status: 403, code: 'APPLICATION_DISABLED', ip: '203.0.113.92' },
    ];

    beforeAll(async () => {
      await createApp(neverImported);
    });

    it.each(refusedCases)('holds $name to the per-IP rate limit of one that does', async (refused) => {
      const disabled = refused.code === 'APPLICATION_DISABLED';
      if (disabled) await prisma.application.update({ where: { id: appId }, data: { disabledAt: new Date() } });
      try {
        await enforcingRateLimits(async (limited) => {
          const call = () =>
            limited.inject({
              method: 'POST',
              url: `/api/v1/lemon-squeezy/${refused.slug()}/v1/licenses/validate`,
              remoteAddress: refused.ip,
              payload: { license_key: 'guess' },
            });
          for (let n = 0; n < 60; n++) {
            const res = await call();
            expect(res.statusCode).toBe(refused.status);
            expect(res.json().error.code).toBe(refused.code);
          }
          const limitedOut = await call();
          expect(limitedOut.statusCode).toBe(429);
          expect(limitedOut.json().error.code).toBe('RATE_LIMITED');
        });
      } finally {
        if (disabled) await prisma.application.update({ where: { id: appId }, data: { disabledAt: null } });
      }
    });

    it('stops looking a slug up once one address passes the ceiling across slugs', async () => {
      // The Prisma delegate is a Proxy: vi.spyOn's restore writes undefined back, so save and assign.
      const findUnique = prisma.application.findUnique;
      let lookups = 0;
      prisma.application.findUnique = ((...args: Parameters<typeof findUnique>) => {
        lookups += 1;
        return findUnique.apply(prisma.application, args);
      }) as unknown as typeof findUnique;
      try {
        await enforcingRateLimits(async (limited) => {
          const call = (n: number, payload: string | Record<string, string> = { license_key: 'guess' }) =>
            limited.inject({
              method: 'POST',
              url: `/api/v1/lemon-squeezy/no-such-app-${n}/v1/licenses/validate`,
              remoteAddress: '203.0.113.93',
              headers: { 'content-type': 'application/json' },
              payload,
            });
          // Past 60 the per-(Application, IP) bucket answers 429, after the lookup: every one of the 300 is looked up.
          for (let n = 0; n < 300; n++) expect((await call(n)).statusCode).toBe(n < 60 ? 404 : 429);
          expect(lookups).toBe(300);
          for (const payload of [{ license_key: 'guess' }, '{not json']) {
            const res = await call(301, payload);
            expect(res.statusCode).toBe(429);
            expect(res.json().error.code).toBe('RATE_LIMITED');
          }
          expect(lookups).toBe(300);
          // Another address is not held by this one's count.
          const other = await limited.inject({
            method: 'POST',
            url: '/api/v1/lemon-squeezy/no-such-app/v1/licenses/validate',
            remoteAddress: '203.0.113.94',
            payload: { license_key: 'guess' },
          });
          expect(other.statusCode).toBe(404);
        });
      } finally {
        prisma.application.findUnique = findUnique;
      }
      expect(prisma.application.findUnique).toBe(findUnique);
    });
  });

  it('clears an imported email from the run when its end-user is erased', async () => {
    const john = await prisma.endUser.findFirstOrThrow({ where: { applicationId: appId, email: 'john@example.com' } });
    const exported = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${appId}/end-users/${john.id}/export`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(exported.body).toContain('John Doe');
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/tenant/applications/${appId}/end-users/${john.id}?erasure=true`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await prisma.lemonSqueezyImportItem.count({ where: { email: 'john@example.com' } })).toBe(0);
    expect(await prisma.lemonSqueezyImportItem.count({ where: { email: 'jane@example.com' } })).toBeGreaterThan(0);
  });
});
