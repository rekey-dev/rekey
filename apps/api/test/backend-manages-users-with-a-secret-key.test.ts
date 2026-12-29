/**
 * What a customer's backend does to its end-users with a secret key: list,
 * edit, ban, sign out and delete. The operator routes run the same rules, so
 * these cover who may call, what a key's action records, and that each
 * refusal the panel gives reaches a backend too.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { FakeStripeProvider } from './fakes/billing-providers.js';
import { seedPlan } from './seed-plan.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const REASON = 'Chargeback fraud, ticket 4412';

interface World {
  operator: string;
  applicationId: string;
  publicKey: string;
  secretKey: string;
}

interface Session {
  id: string;
  accessToken: string;
  refreshToken: string;
}

describe('a backend manages its users with a secret key', () => {
  let app: FastifyInstance;
  let w: World;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mintKey(world: Pick<World, 'operator' | 'applicationId'>, scopes: string[]): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${world.applicationId}/api-keys`,
      headers: { authorization: `Bearer ${world.operator}` },
      payload: { name: 'k', scopes },
    });
    return (res.json().data as { rawKey: string }).rawKey;
  }

  async function newWorld(): Promise<World> {
    const slug = `bm-${Math.random().toString(36).slice(2, 8)}`;
    const operator = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `${slug}@example.com`, password: PASSWORD, workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    const created = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${operator}` },
        payload: { name: 'Managed', slug, enableBilling: true },
      })
      .then((r) => r.json().data as { id: string; publicKey: string });
    const partial = { operator, applicationId: created.id, publicKey: created.publicKey };
    return { ...partial, secretKey: await mintKey(partial, ['*', 'users:manage']) };
  }

  beforeEach(async () => {
    w = await newWorld();
  });

  type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
  const call = (method: Method, path: string, payload?: object, key = w.secretKey, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url: `/api/v1/users${path}`,
      headers: { authorization: `Bearer ${key}`, ...headers },
      ...(payload && { payload }),
    });

  async function signUp(email: string): Promise<Session> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-up',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { email, password: PASSWORD },
    });
    expect(res.statusCode).toBe(201);
    const data = res.json().data as { endUser: { id: string }; accessToken: string; refreshToken: string };
    return { id: data.endUser.id, accessToken: data.accessToken, refreshToken: data.refreshToken };
  }

  const signIn = (email: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { email, password: PASSWORD },
    });

  const me = (accessToken: string) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { 'x-rekey-user-token': accessToken } });

  const refresh = (refreshToken: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { authorization: `Bearer ${w.secretKey}` },
      payload: { refreshToken },
    });

  const subscribeToWebhooks = (events: string[]) =>
    prisma.webhookEndpoint.create({
      data: { applicationId: w.applicationId, url: 'https://example.com/hook', secret: 'whsec_x', events, enabled: true },
    });

  const deliveries = (eventType: string) =>
    prisma.webhookDelivery.findMany({ where: { applicationId: w.applicationId, eventType } });

  /** Every write, with a body it accepts. */
  const writes = (id: string): Array<[Method, string, object?]> => [
    ['PATCH', `/${id}`, { metadata: { a: 1 } }],
    ['POST', `/${id}/ban`, { reason: REASON }],
    ['POST', `/${id}/unban`],
    ['POST', `/${id}/sessions/revoke`],
    ['DELETE', `/${id}`],
    ['DELETE', `/${id}?erasure=true`],
  ];

  describe('listing', () => {
    it('pages newest first, filters by email and ban, and leaves out erased and foreign users', async () => {
      const foreign = await newWorld();
      await call('POST', '/import', { users: [{ email: 'elsewhere@acme.test' }] }, foreign.secretKey);
      const ann = await signUp('ann@acme.test');
      const bob = await signUp('bob@acme.test');
      const cat = await signUp('cat@other.test');
      const gone = await signUp('gone@acme.test');
      await call('POST', `/${bob.id}/ban`, { reason: REASON });
      await call('DELETE', `/${gone.id}?erasure=true`);

      const ids = (res: { json: () => { data: { items: Array<{ id: string }> } } }) => res.json().data.items.map((u) => u.id);

      const first = await call('GET', '?limit=2');
      expect(first.statusCode).toBe(200);
      expect(ids(first)).toEqual([cat.id, bob.id]);
      expect(first.json().data.page).toEqual({ total: 3, limit: 2, offset: 0, hasMore: true });
      const second = await call('GET', '?limit=2&offset=2');
      expect(ids(second)).toEqual([ann.id]);
      expect(second.json().data.page.hasMore).toBe(false);

      expect(ids(await call('GET', '?emailContains=ACME'))).toEqual([bob.id, ann.id]);
      expect(ids(await call('GET', '?banned=true'))).toEqual([bob.id]);
      expect(ids(await call('GET', '?banned=false'))).toEqual([cat.id, ann.id]);
    });

    it('returns each user as GET /users/:id does, without the ban reason or password hash', async () => {
      const ann = await signUp('ann@acme.test');
      await call('POST', `/${ann.id}/ban`, { reason: REASON });
      const listed = await call('GET', '');
      expect(listed.json().data.items[0]).toEqual((await call('GET', `/${ann.id}`)).json().data);
      expect(listed.json().data.items[0].bannedAt).not.toBeNull();
      expect(listed.body).not.toContain(REASON);
      expect(listed.body).not.toContain('passwordHash');
    });

    it('keeps ?email= as an exact lookup of one user, and refuses to mix it with a filter', async () => {
      const ann = await signUp('ann@acme.test');
      expect((await call('GET', '?email=ann@acme.test')).json().data.id).toBe(ann.id);
      const mixed = await call('GET', '?email=ann@acme.test&banned=true');
      expect(mixed.statusCode).toBe(400);
      expect(mixed.json().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('who may call', () => {
    it('refuses a publishable key and a signed-in user on every route', async () => {
      const ann = await signUp('ann@acme.test');
      const userToken = { 'x-rekey-user-token': ann.accessToken };
      for (const [method, path, body] of [['GET', ''] as [Method, string, object?], ...writes(ann.id)]) {
        const publishable = await call(method, path, body, w.publicKey, userToken);
        expect(publishable.statusCode, `${method} ${path} with a publishable key`).toBe(401);
        const asBearer = await call(method, path, body, ann.accessToken);
        expect(asBearer.statusCode, `${method} ${path} with a user token`).toBe(401);
      }
      expect((await prisma.endUser.findUniqueOrThrow({ where: { id: ann.id } })).bannedAt).toBeNull();
    });

    it('a default key can edit but cannot ban, sign out or delete: that needs users:manage', async () => {
      const ann = await signUp('ann@acme.test');
      const standard = await mintKey(w, ['*']);
      expect((await call('PATCH', `/${ann.id}`, { metadata: { tier: 'gold' } }, standard)).statusCode).toBe(200);
      for (const [method, path, body] of writes(ann.id).filter(([m]) => m !== 'PATCH')) {
        const res = await call(method, path, body, standard);
        expect(res.statusCode, `${method} ${path}`).toBe(403);
        expect(res.json().error.code).toBe('API_KEY_SCOPE_INSUFFICIENT');
      }
      expect((await me(ann.accessToken)).statusCode).toBe(200);
    });

    it('lets an auth:read key list but not write', async () => {
      const ann = await signUp('ann@acme.test');
      const readOnly = await mintKey(w, ['auth:read']);
      expect((await call('GET', '', undefined, readOnly)).statusCode).toBe(200);
      for (const [method, path, body] of writes(ann.id)) {
        const res = await call(method, path, body, readOnly);
        expect(res.statusCode, `${method} ${path}`).toBe(403);
        expect(res.json().error.code).toBe('API_KEY_SCOPE_INSUFFICIENT');
      }
      expect((await me(ann.accessToken)).statusCode).toBe(200);
    });

    it("answers 404 for another Application's user and leaves them alone", async () => {
      const ann = await signUp('ann@acme.test');
      const other = await newWorld();
      for (const [method, path, body] of writes(ann.id)) {
        const res = await call(method, path, body, other.secretKey);
        expect(res.statusCode, `${method} ${path}`).toBe(404);
        expect(res.json().error.code).toBe('END_USER_NOT_FOUND');
      }
      expect((await me(ann.accessToken)).statusCode).toBe(200);
    });
  });

  describe('editing', () => {
    it('changes role, metadata and the verified flag, and announces only what changed', async () => {
      await subscribeToWebhooks(['user.updated']);
      const ann = await signUp('ann@acme.test');
      await prisma.applicationRole.create({ data: { applicationId: w.applicationId, name: 'editor' } });
      await prisma.webhookDelivery.deleteMany({ where: { applicationId: w.applicationId } });

      const patch = { role: 'editor', emailVerified: true, metadata: { crm: 'c_1' } };
      const res = await call('PATCH', `/${ann.id}`, patch);
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ id: ann.id, ...patch });
      const [sent] = await deliveries('user.updated');
      expect(sent!.payload).toMatchObject({ data: { changed: ['role', 'emailVerified', 'metadata'], via: 'server' } });

      await call('PATCH', `/${ann.id}`, patch);
      expect(await deliveries('user.updated')).toHaveLength(1);

      const cleared = await call('PATCH', `/${ann.id}`, { metadata: null });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().data.metadata).toBeNull();
    });

    it('refuses an unknown role, oversized metadata, a field it cannot change and an erased user', async () => {
      const ann = await signUp('ann@acme.test');
      const codeOf = async (body: object) => {
        const res = await call('PATCH', `/${ann.id}`, body);
        return [res.statusCode, res.json().error?.code];
      };
      expect(await codeOf({ role: 'nobody' })).toEqual([400, 'END_USER_ROLE_UNKNOWN']);
      expect(await codeOf({ metadata: { big: 'x'.repeat(17_000) } })).toEqual([400, 'METADATA_TOO_LARGE']);
      expect(await codeOf({ email: 'new@acme.test' })).toEqual([400, 'VALIDATION_ERROR']);
      expect(await codeOf({ password: 'another-password-1' })).toEqual([400, 'VALIDATION_ERROR']);
      await call('DELETE', `/${ann.id}?erasure=true`);
      expect(await codeOf({ emailVerified: true })).toEqual([410, 'END_USER_ERASED']);
    });
  });

  describe('banning', () => {
    it('ends sessions and blocks sign-in until unbanned, and names the key in the audit trail', async () => {
      await subscribeToWebhooks(['user.banned', 'user.unbanned']);
      const ann = await signUp('ann@acme.test');
      const res = await call('POST', `/${ann.id}/ban`, { reason: REASON });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({ user: { id: ann.id }, alreadyBanned: false, sessionsRevoked: 1 });
      expect(res.json().data.user.bannedAt).not.toBeNull();

      expect((await me(ann.accessToken)).statusCode).toBe(403);
      expect((await refresh(ann.refreshToken)).statusCode).toBe(401);
      const refused = await signIn('ann@acme.test');
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('END_USER_BANNED');

      const row = await prisma.endUser.findUniqueOrThrow({ where: { id: ann.id } });
      expect(row).toMatchObject({ bannedBy: null, banReason: REASON });
      const key = await prisma.apiKey.findFirstOrThrow({ where: { applicationId: w.applicationId } });
      const [event] = await waitForSecurityEvents({ applicationId: w.applicationId, type: 'end_user.banned' });
      expect(event).toMatchObject({
        actorType: 'system',
        actorId: key.id,
        metadata: { endUserId: ann.id, reason: REASON, via: 'secret_key', apiKeyId: key.id },
      });

      expect((await call('POST', `/${ann.id}/ban`, { reason: 'again' })).json().data.alreadyBanned).toBe(true);

      const lifted = await call('POST', `/${ann.id}/unban`);
      expect(lifted.json().data).toMatchObject({ wasBanned: true, user: { bannedAt: null } });
      expect((await signIn('ann@acme.test')).statusCode).toBe(200);
      expect((await call('POST', `/${ann.id}/unban`)).json().data.wasBanned).toBe(false);
      expect(await deliveries('user.banned')).toHaveLength(1);
      expect(await deliveries('user.unbanned')).toHaveLength(1);
    });

    it('needs a reason', async () => {
      const ann = await signUp('ann@acme.test');
      const res = await call('POST', `/${ann.id}/ban`, { reason: '  ' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('BAN_REASON_INVALID');
      expect((await call('POST', `/${ann.id}/ban`, {})).statusCode).toBe(400);
    });
  });

  it('signs a user out everywhere and lets them back in', async () => {
    const ann = await signUp('ann@acme.test');
    await signIn('ann@acme.test');
    const res = await call('POST', `/${ann.id}/sessions/revoke`);
    expect(res.json()).toEqual({ success: true, data: { revoked: 2 } });
    expect((await me(ann.accessToken)).statusCode).toBe(401);
    expect((await refresh(ann.refreshToken)).statusCode).toBe(401);
    expect((await signIn('ann@acme.test')).statusCode).toBe(200);
    const [event] = await waitForSecurityEvents({
      applicationId: w.applicationId,
      type: 'end_user.sessions_revoked_by_operator',
    });
    expect(event).toMatchObject({ actorType: 'system', metadata: { count: 2, via: 'secret_key' } });
  });

  describe('deleting', () => {
    async function subscribeAtProvider(endUserId: string): Promise<string> {
      const plan = await seedPlan({ applicationId: w.applicationId, slug: 'pro', name: 'Pro' }, { currency: 'USD', amount: 999 });
      const sub = await prisma.subscription.create({
        data: {
          applicationId: w.applicationId,
          endUserId,
          planId: plan.id,
          status: 'ACTIVE',
          provider: 'stripe',
          providerSubId: `sub_${endUserId}`,
        },
      });
      return sub.id;
    }

    it('cancels at the provider, removes the user and their rows, and announces it', async () => {
      await subscribeToWebhooks(['user.deleted']);
      const ann = await signUp('ann@acme.test');
      const subId = await subscribeAtProvider(ann.id);
      const cancel = vi.spyOn(FakeStripeProvider.prototype, 'cancelSubscription').mockResolvedValue(undefined);

      const res = await call('DELETE', `/${ann.id}`);
      expect(res.json()).toEqual({ success: true, data: { removed: true } });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(await prisma.subscription.findUnique({ where: { id: subId } })).toBeNull();
      expect((await call('GET', `/${ann.id}`)).statusCode).toBe(404);
      expect(await deliveries('user.deleted')).toHaveLength(1);
      const [event] = await waitForSecurityEvents({ applicationId: w.applicationId, type: 'end_user.deleted' });
      expect(event).toMatchObject({ actorType: 'system', metadata: { endUserId: ann.id, via: 'secret_key' } });
    });

    it('refuses while the provider will not cancel, though an erasure goes through', async () => {
      const ann = await signUp('ann@acme.test');
      const subId = await subscribeAtProvider(ann.id);
      vi.spyOn(FakeStripeProvider.prototype, 'cancelSubscription').mockRejectedValue(new Error('stripe down'));

      const refused = await call('DELETE', `/${ann.id}`);
      expect(refused.statusCode).toBe(502);
      expect(refused.json().error.code).toBe('PROVIDER_CANCEL_FAILED');
      expect((await call('GET', `/${ann.id}`)).statusCode).toBe(200);

      const erased = await call('DELETE', `/${ann.id}?erasure=true`);
      expect(erased.statusCode).toBe(200);
      expect(erased.json().data).toMatchObject({ erased: true, alreadyErased: false });
      expect((await call('GET', `/${ann.id}`)).statusCode).toBe(410);
      expect(await prisma.subscription.findUnique({ where: { id: subId } })).not.toBeNull();
      expect((await call('DELETE', `/${ann.id}?erasure=true`)).json().data.alreadyErased).toBe(true);
    });
  });
});
