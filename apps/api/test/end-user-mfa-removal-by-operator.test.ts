/**
 * POST /tenant/applications/:id/end-users/:euid/mfa/remove: an owner or admin
 * takes the authenticator off a customer who lost it and their backup codes.
 * Until then nothing that customer holds gets past the two-factor challenge.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import * as OTPAuth from 'otpauth';
import { buildApp } from '../src/app.js';
import { invalidateOperatorAuth } from '../src/lib/operator-auth-cache.js';
import { prisma } from '../src/lib/prisma.js';
import { endUsersConfirmTheirEmail, operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';

interface Fixture {
  applicationId: string;
  operatorToken: string;
  liveKey: string;
  publicKey: string;
  endUserId: string;
  email: string;
  token: string;
}

describe("removing a customer's two-factor as an operator", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  let n = 0;
  async function bootstrap(): Promise<Fixture> {
    const tag = `mr-${++n}-${Math.random().toString(36).slice(2, 7)}`;
    const op = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${tag}@example.com`, password: PASSWORD, workspaceName: 'WS' },
      })
      .then((r) => r.json().data as { accessToken: string });
    const application = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: { authorization: `Bearer ${op.accessToken}` },
        payload: { name: `App ${tag}`, slug: tag },
      })
      .then((r) => r.json().data as { id: string; publicKey: string });
    const liveKey = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/api-keys`,
        headers: { authorization: `Bearer ${op.accessToken}` },
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => (r.json().data as { rawKey: string }).rawKey);
    const current = await prisma.application.findUniqueOrThrow({ where: { id: application.id } });
    await prisma.application.update({
      where: { id: application.id },
      data: { authConfig: { ...(current.authConfig as object), mfa: 'optional', passwordBreachCheckEnabled: false } as never },
    });
    const email = `eu-${tag}@example.com`;
    const eu = await app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-up',
        headers: { authorization: `Bearer ${liveKey}` },
        payload: { email, password: PASSWORD },
      })
      .then((r) => r.json().data as { accessToken: string; endUser: { id: string } });
    return {
      applicationId: application.id,
      operatorToken: op.accessToken,
      liveKey,
      publicKey: application.publicKey,
      endUserId: eu.endUser.id,
      email,
      token: eu.accessToken,
    };
  }

  async function enrol(f: Fixture): Promise<void> {
    const headers = { authorization: `Bearer ${f.publicKey}`, 'x-rekey-user-token': f.token };
    const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/mfa/setup', headers });
    const totp = OTPAuth.URI.parse((setup.json().data as { otpauthUrl: string }).otpauthUrl);
    const confirm = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/setup-confirm',
      headers,
      payload: { code: totp.generate() },
    });
    expect(confirm.statusCode).toBe(200);
  }

  const signIn = (f: Fixture) =>
    app
      .inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        headers: { authorization: `Bearer ${f.publicKey}` },
        payload: { email: f.email, password: PASSWORD },
      })
      .then((r) => r.json().data as { accessToken?: string; mfaRequired?: boolean });

  const remove = (f: Fixture, payload: Record<string, unknown>, token = f.operatorToken) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${f.applicationId}/end-users/${f.endUserId}/mfa/remove`,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });

  it('lets a customer without their authenticator sign in again, and records who did it and why', async () => {
    const f = await bootstrap();
    await enrol(f);
    const detail = () =>
      app
        .inject({
          method: 'GET',
          url: `/api/v1/tenant/applications/${f.applicationId}/end-users/${f.endUserId}`,
          headers: { authorization: `Bearer ${f.operatorToken}` },
        })
        .then((r) => (r.json().data as { mfa: { enrolled: boolean } | null }).mfa);
    expect(await detail()).toMatchObject({ enrolled: true });
    const locked = await signIn(f);
    expect(locked.mfaRequired).toBe(true);
    expect(locked.accessToken).toBeUndefined();

    const res = await remove(f, { reason: 'Lost phone, identity checked on ticket 81' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toEqual({ removed: true });

    expect((await signIn(f)).accessToken).toBeTruthy();
    expect(await detail()).toBeNull();
    expect(await prisma.mfaCredential.count({ where: { endUserId: f.endUserId } })).toBe(0);
    const [event] = await waitForSecurityEvents({ type: 'end_user.mfa_removed_by_operator', applicationId: f.applicationId });
    expect(event).toMatchObject({ actorType: 'operator' });
    expect(event!.metadata).toEqual({ endUserId: f.endUserId, reason: 'Lost phone, identity checked on ticket 81' });
  });

  it('needs a reason, and says so when there was no authenticator to remove', async () => {
    const f = await bootstrap();
    expect((await remove(f, {})).statusCode).toBe(400);
    const res = await remove(f, { reason: 'Asked on the phone' });
    expect(res.json().data).toEqual({ removed: false });
  });

  it('is refused for a workspace member who is not an owner or admin', async () => {
    const f = await bootstrap();
    await enrol(f);
    const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: f.applicationId } });
    const membership = await prisma.tenantMembership.findFirstOrThrow({ where: { tenantId } });
    await prisma.tenantMembership.update({ where: { id: membership.id }, data: { role: 'MEMBER' } });
    invalidateOperatorAuth(membership.tenantUserId);

    const res = await remove(f, { reason: 'Asked on the phone' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('TENANT_ROLE_INSUFFICIENT');
    expect(await prisma.mfaCredential.count({ where: { endUserId: f.endUserId } })).toBe(1);
  });
});
