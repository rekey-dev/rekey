/**
 * The operator MCP tools for everyday support: sign a customer out, clear a
 * lockout, free a licence seat, and list and retry webhooks. Each stays inside
 * the caller's workspace.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { euLoginLockScope, getScopeLockState, registerFailure } from '../src/lib/brute-force.js';
import { UNRESTRICTED } from '../src/lib/operator-scopes.js';
import { operatorSupportActionTools } from '../src/modules/tenant-mcp/operator-support-action-tools.js';
import type { OperatorToolContext } from '../src/modules/tenant-mcp/operator-tools.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';

describe('support tools over operator MCP', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let liveKey: string;
  let ctx: OperatorToolContext;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const auth = (): { authorization: string } => ({ authorization: `Bearer ${token}` });

  async function workspace(): Promise<{ token: string; appId: string; ctx: OperatorToolContext }> {
    const slug = Math.random().toString(36).slice(2, 8);
    const email = `sa-${slug}@example.com`;
    const accessToken = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/auth/sign-up', payload: { email, password: PASSWORD, workspaceName: `WS ${slug}` } })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    const id = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { name: 'SA', slug: `sa-${slug}`, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    const application = await prisma.application.findUniqueOrThrow({ where: { id } });
    const tenantUserId = (await prisma.tenantUser.findFirstOrThrow({ where: { email } })).id;
    return {
      token: accessToken,
      appId: id,
      ctx: { tenantUserId, tenantId: application.tenantId, role: 'OWNER', scopes: UNRESTRICTED, canWrite: true, canAdmin: true },
    };
  }

  beforeEach(async () => {
    ({ token, appId, ctx } = await workspace());
    liveKey = await app
      .inject({ method: 'POST', url: `/api/v1/tenant/applications/${appId}/api-keys`, headers: auth(), payload: { name: 'k', mode: 'live' } })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
  });

  const call = <T>(name: string, args: Record<string, unknown>, as: OperatorToolContext = ctx): Promise<T> => {
    const t = operatorSupportActionTools.find((x) => x.name === name);
    if (!t) throw new Error(`tool ${name} missing`);
    return t.handler(as, args) as Promise<T>;
  };

  async function customer(email: string): Promise<string> {
    return app
      .inject({ method: 'POST', url: `/api/v1/tenant/applications/${appId}/end-users`, headers: auth(), payload: { email, password: PASSWORD } })
      .then((r) => (r.json().data as { id: string }).id);
  }
  const signIn = (email: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/sign-in', headers: { authorization: `Bearer ${liveKey}` }, payload: { email, password: PASSWORD } });

  it('lists a customer’s sessions without IPs, and signs them out everywhere', async () => {
    const endUserId = await customer('sessions@example.com');
    expect((await signIn('sessions@example.com')).statusCode).toBe(200);
    expect((await signIn('sessions@example.com')).statusCode).toBe(200);

    const listed = await call<{ total: number; sessions: Array<Record<string, unknown>> }>('list_end_user_sessions', { applicationId: appId, endUserId });
    expect(listed.total).toBe(2);
    expect(Object.keys(listed.sessions[0]!).sort()).toEqual(['createdAt', 'deviceId', 'expiresAt', 'id']);

    expect(await call('revoke_end_user_sessions', { applicationId: appId, endUserId })).toEqual({ revoked: 2 });
    expect((await call<{ total: number }>('list_end_user_sessions', { applicationId: appId, endUserId })).total).toBe(0);
    const [event] = await waitForSecurityEvents({ type: 'end_user.sessions_revoked_by_operator', applicationId: appId });
    expect(event!.metadata).toMatchObject({ via: 'operator_mcp', endUserId, count: 2 });
  });

  it('clears a sign-in lockout, and says when there was none', async () => {
    const endUserId = await customer('locked@example.com');
    const scope = euLoginLockScope(appId, 'locked@example.com');
    await registerFailure(scope, { windowSec: 900, threshold: 10, lockSec: 900 });
    expect((await getScopeLockState(scope))!.failuresInWindow).toBe(1);

    expect(await call('unlock_end_user', { applicationId: appId, endUserId })).toEqual({ unlocked: true });
    expect((await getScopeLockState(scope))!.failuresInWindow).toBe(0);
    expect(await call('unlock_end_user', { applicationId: appId, endUserId })).toEqual({ unlocked: false });
  });

  it('lists the machines on a licence and frees one seat', async () => {
    const endUserId = await customer('seats@example.com');
    const issued = await app
      .inject({ method: 'POST', url: `/api/v1/tenant/applications/${appId}/licenses`, headers: auth(), payload: { endUserId, kind: 'SEATS', seatsAllowed: 1 } })
      .then((r) => r.json().data as { license: { id: string }; rawKey: string });
    const verify = (machineFingerprint: string) =>
      app
        .inject({ method: 'POST', url: '/api/v1/licenses/verify', headers: { authorization: `Bearer ${liveKey}` }, payload: { key: issued.rawKey, machineFingerprint } })
        .then((r) => (r.json().data as { ok: boolean }).ok);
    expect(await verify('fp-old-laptop-0000001')).toBe(true);
    expect(await verify('fp-new-laptop-0000002')).toBe(false);

    const listed = await call<{ total: number; activations: Array<{ id: string }> }>('list_license_activations', { applicationId: appId, licenseId: issued.license.id });
    expect(listed.total).toBe(1);
    await call('release_license_activation', { applicationId: appId, licenseId: issued.license.id, activationId: listed.activations[0]!.id });
    expect(await verify('fp-new-laptop-0000002')).toBe(true);
  });

  it('lists webhook endpoints without their secrets, and refuses to retry a delivery that is not there', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/webhooks`,
      headers: auth(),
      payload: { url: 'https://hooks.example.com/rekey', events: ['user.created'] },
    });
    expect(created.statusCode, created.body).toBe(201);
    const listed = await call<{ total: number; endpoints: Array<Record<string, unknown>> }>('list_webhook_endpoints', { applicationId: appId });
    expect(listed.total).toBe(1);
    expect(listed.endpoints[0]).toMatchObject({ url: 'https://hooks.example.com/rekey', enabled: true });
    expect(JSON.stringify(listed)).not.toMatch(/secret/i);

    await expect(
      call('retry_webhook_delivery', { applicationId: appId, endpointId: String(listed.endpoints[0]!.id), deliveryId: 'nope' }),
    ).rejects.toMatchObject({ code: 'WEBHOOK_DELIVERY_NOT_FOUND' });
  });

  it('shows whether a customer was sent an email, and why not', async () => {
    const endUserId = await customer('mail@example.com');
    await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/end-users/${endUserId}/send-password-reset`,
      headers: auth(),
      payload: { reason: 'asked on a call' },
    });
    const listed = await call<{ total: number; logs: Array<{ toAddress: string; status: string }> }>('list_email_logs', {
      applicationId: appId,
      toAddress: 'mail@example.com',
    });
    expect(listed.total).toBeGreaterThan(0);
    expect(listed.logs.every((l) => l.toAddress === 'mail@example.com')).toBe(true);
    expect(typeof listed.logs[0]!.status).toBe('string');
  });

  it('reaches nothing in another workspace', async () => {
    const endUserId = await customer('mine@example.com');
    const other = await workspace();
    await expect(call('revoke_end_user_sessions', { applicationId: appId, endUserId }, other.ctx)).rejects.toMatchObject({ statusCode: 404 });
    await expect(call('unlock_end_user', { applicationId: appId, endUserId }, other.ctx)).rejects.toMatchObject({ statusCode: 404 });
    await expect(call('list_webhook_endpoints', { applicationId: appId }, other.ctx)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('refuses a member who has no grant on the product', async () => {
    const endUserId = await customer('ro@example.com');
    await expect(
      call('revoke_end_user_sessions', { applicationId: appId, endUserId }, { ...ctx, role: 'MEMBER', scopes: new Set(), canWrite: false, canAdmin: false }),
    ).rejects.toMatchObject({ statusCode: expect.any(Number) });
  });
});
