/**
 * An operator corrects a mistyped address on a customer's account. The change
 * is immediate, the new address is unverified unless the operator vouches for
 * it, every session and unspent link ends, the reason is recorded, and it can
 * never take an address another account holds.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return {
    ...actual,
    env: { ...actual.env, RESEND_DEFAULT_API_KEY: 're_pool_shared_key', RESEND_DEFAULT_FROM: 'pool@rekey.test' },
  };
});

interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
}
const h = vi.hoisted(() => ({ sends: [] as unknown[], refuse: false }));

vi.mock('resend', () => ({
  Resend: class {
    readonly emails = {
      send: async (payload: unknown) => {
        h.sends.push(payload);
        return h.refuse ? { data: null, error: { name: 'x', message: 'refused' } } : { data: { id: 're_1' }, error: null };
      },
    };
  },
}));

const { buildApp } = await import('../src/app.js');
const { prisma } = await import('../src/lib/prisma.js');
const { operatorsConfirmTheirEmail } = await import('./confirmed-accounts.js');

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';

interface World {
  token: string;
  appId: string;
  liveKey: string;
  euid: string;
  oldEmail: string;
  newEmail: string;
  refreshToken: string;
}

describe('an operator corrects a customer address', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    h.refuse = false;
  });

  const post = (url: string, bearer: string | null, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/v1${url}`, headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, payload });

  async function world(): Promise<World> {
    const tag = Math.random().toString(36).slice(2, 8);
    const op = await post('/tenant/auth/sign-up', null, { email: `op-${tag}@example.com`, password: PASSWORD, workspaceName: 'WS' });
    const token = (op.json().data as { accessToken: string }).accessToken;
    const created = await post('/tenant/applications/', token, { name: 'Acme', slug: `ce-${tag}` });
    const appId = (created.json().data as { id: string }).id;
    const key = await post(`/tenant/applications/${appId}/api-keys`, token, { name: 'k', mode: 'live' });
    const liveKey = (key.json().data as { rawKey: string }).rawKey;
    const oldEmail = `ana-${tag}@gmial.example`;
    const signUp = await post('/auth/sign-up', liveKey, { email: oldEmail, password: PASSWORD });
    const user = signUp.json().data as { endUser: { id: string }; refreshToken: string };
    await prisma.endUser.update({ where: { id: user.endUser.id }, data: { emailVerified: true } });
    h.sends.length = 0;
    return { token, appId, liveKey, euid: user.endUser.id, oldEmail, newEmail: `ana-${tag}@gmail.example`, refreshToken: user.refreshToken };
  }

  const change = (w: World, payload: Record<string, unknown> = {}, as: World = w) =>
    post(`/tenant/applications/${w.appId}/end-users/${w.euid}/email`, as.token, {
      email: w.newEmail,
      reason: 'typo at checkout',
      ...payload,
    });

  const account = (w: World) => prisma.endUser.findUniqueOrThrow({ where: { id: w.euid } });

  it('changes it at once, unverified by default, and ends the sessions and links of the old address', async () => {
    const w = await world();
    await prisma.passwordResetToken.create({
      data: { applicationId: w.appId, endUserId: w.euid, tokenHash: `t-${w.euid}`, expiresAt: new Date(Date.now() + 3_600_000) } as never,
    });
    const res = await change(w, { email: w.newEmail.toUpperCase() });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toEqual({ email: w.newEmail, emailVerified: false, sessionsRevoked: 1, oldAddressNotified: true });
    expect(await account(w)).toMatchObject({ email: w.newEmail, emailVerified: false });
    expect(await prisma.passwordResetToken.count({ where: { endUserId: w.euid } })).toBe(0);

    const refreshed = await post('/auth/refresh', w.liveKey, { refreshToken: w.refreshToken });
    expect(refreshed.statusCode).toBe(401);
    expect((await post('/auth/sign-in', w.liveKey, { email: w.newEmail, password: PASSWORD })).statusCode).toBe(200);
    expect((await post('/auth/sign-in', w.liveKey, { email: w.oldEmail, password: PASSWORD })).statusCode).toBe(401);
  });

  it('marks it verified only when the operator says they confirmed it with the customer', async () => {
    const w = await world();
    const res = await change(w, { confirmedWithCustomer: true });
    expect(res.json().data.emailVerified, res.body).toBe(true);
    expect((await account(w)).emailVerified).toBe(true);
  });

  it('records who, why and how, on the customer, without either address; erasing the customer removes the reason', async () => {
    const w = await world();
    await change(w);
    const read = () =>
      prisma.securityEvent.findFirstOrThrow({ where: { applicationId: w.appId, type: 'end_user.email_changed_by_operator' } });
    const event = await read();
    expect(event).toMatchObject({ actorType: 'operator', subjectEndUserId: w.euid });
    expect(event.metadata).toMatchObject({ reason: 'typo at checkout', emailVerified: false, sessionsRevoked: 1 });
    expect(JSON.stringify(event.metadata)).not.toContain('@');

    const { eraseEndUser } = await import('../src/modules/tenant-applications/end-user-erasure.service.js');
    await eraseEndUser({ applicationId: w.appId, endUserId: w.euid, actor: { type: 'operator', id: 'op' } });
    expect((await read()).metadata).not.toHaveProperty('reason');
  });

  it('tells the old address, without naming the new one', async () => {
    const w = await world();
    await change(w);
    expect(h.sends).toHaveLength(1);
    const mail = h.sends[0] as Mail;
    expect(mail.to).toBe(w.oldEmail);
    expect(mail.subject).toContain('Acme');
    expect(mail.text).toContain('was changed');
    expect(`${mail.subject}${mail.html}${mail.text}`).not.toContain(w.newEmail);
  });

  it('still changes the address when the notice cannot be sent, and says so', async () => {
    const w = await world();
    h.refuse = true;
    const res = await change(w);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.oldAddressNotified).toBe(false);
    expect((await account(w)).email).toBe(w.newEmail);
  });

  it("sends the customer's app user.updated with via: operator", async () => {
    const w = await world();
    const endpoint = await post(`/tenant/applications/${w.appId}/webhooks`, w.token, { url: 'https://example.com/hook', events: ['user.updated'] });
    expect(endpoint.statusCode, endpoint.body).toBe(201);
    await change(w);
    const delivery = await prisma.webhookDelivery.findFirstOrThrow({
      where: { eventType: 'user.updated', endpoint: { applicationId: w.appId } },
    });
    expect(JSON.stringify(delivery.payload)).toContain('"operator"');
    expect(JSON.stringify(delivery.payload)).toContain(w.newEmail);
  });

  it('refuses an address another customer has, and changes nothing', async () => {
    const w = await world();
    await prisma.endUser.create({ data: { applicationId: w.appId, email: w.newEmail } });
    const res = await change(w);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe('EMAIL_ALREADY_EXISTS');
    expect((await account(w)).email).toBe(w.oldEmail);
    expect(h.sends).toHaveLength(0);
    expect((await post('/auth/refresh', w.liveKey, { refreshToken: w.refreshToken })).statusCode).toBe(200);
  });

  it('refuses the same address, a missing reason, a banned customer and an erased one', async () => {
    const w = await world();
    expect((await change(w, { email: w.oldEmail })).json().error.code).toBe('EMAIL_CHANGE_SAME_ADDRESS');
    expect((await change(w, { reason: '   ' })).statusCode).toBe(400);
    await prisma.endUser.update({ where: { id: w.euid }, data: { bannedAt: new Date() } });
    expect((await change(w)).json().error.code).toBe('END_USER_BANNED');
    await prisma.endUser.update({ where: { id: w.euid }, data: { bannedAt: null, erasedAt: new Date() } });
    expect((await change(w)).statusCode).toBe(410);
  });

  it('refuses another workspace, and a customer of another product', async () => {
    const w = await world();
    const stranger = await world();
    expect((await change(w, {}, stranger)).statusCode).toBe(404);
    const crossed = await change({ ...w, appId: stranger.appId }, {}, stranger);
    expect(crossed.json().error.code).toBe('END_USER_NOT_FOUND');
    expect((await account(w)).email).toBe(w.oldEmail);
  });
});
