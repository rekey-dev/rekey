/**
 * GET /api/v1/users/me/export: a signed-in end user downloads what is stored
 * about them, and nothing about anyone else or written for the operator.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { seedPlan } from './seed-plan.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';

describe('end user downloads their own data', () => {
  let app: FastifyInstance;
  let publicKey: string;
  let operatorToken: string;
  let applicationId: string;
  let tenantId: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  const post = (url: string, payload: object, bearer?: string): Promise<LightMyRequestResponse> =>
    app.inject({ method: 'POST', url: `/api/v1${url}`, payload, ...(bearer && { headers: { authorization: `Bearer ${bearer}` } }) });

  async function product(slug: string): Promise<void> {
    const operator = (await post('/tenant/auth/sign-up', { email: `op-${slug}@example.com`, password: PASSWORD, workspaceName: slug })).json().data;
    operatorToken = operator.accessToken;
    tenantId = operator.activeTenantId;
    const res = await post('/tenant/applications/', { name: slug, slug, enableBilling: true }, operatorToken);
    expect(res.statusCode, res.body).toBe(201);
    ({ id: applicationId, publicKey } = res.json().data as { id: string; publicKey: string });
  }

  async function customer(email: string): Promise<{ id: string; token: string }> {
    const res = await post('/auth/sign-up', { email, password: PASSWORD }, publicKey);
    expect(res.statusCode, res.body).toBe(201);
    const data = res.json().data as { endUser: { id: string }; accessToken: string };
    return { id: data.endUser.id, token: data.accessToken };
  }

  const download = (token?: string): Promise<LightMyRequestResponse> =>
    app.inject({
      method: 'GET',
      url: '/api/v1/users/me/export',
      headers: { authorization: `Bearer ${publicKey}`, ...(token && { 'x-rekey-user-token': token }) },
    });

  async function seed(endUserId: string, mark: string): Promise<void> {
    const plan = await seedPlan({ applicationId, slug: `plan-${mark}`, name: `Plan ${mark}` }, { currency: 'USD', amount: 999 });
    const sub = await prisma.subscription.create({
      data: { applicationId, endUserId, planId: plan.id, status: 'ACTIVE', metadata: { note: `private-${mark}` } },
    });
    await prisma.payment.create({
      data: { applicationId, endUserId, subscriptionId: sub.id, amount: 999, currency: 'USD', status: 'SUCCEEDED', description: `paid-${mark}` },
    });
    await prisma.license.create({
      data: {
        applicationId,
        endUserId,
        kind: 'PERPETUAL',
        keyPrefix: `pre-${mark}`,
        keyHash: `hash-sentinel-${mark}`,
        metadata: { note: `private-${mark}` },
      },
    });
    await prisma.device.create({ data: { applicationId, endUserId, fingerprint: `machine-${mark}` } });
    const org = await prisma.organization.create({ data: { applicationId, name: `Team ${mark}`, slug: `team-${mark}` } });
    await prisma.organizationMembership.create({ data: { organizationId: org.id, endUserId, role: 'OWNER' } });
  }

  it('returns every section, and nothing of another customer, a secret or an operator note', async () => {
    await product('own-data');
    const mine = await customer('mine@example.com');
    const other = await customer('other@example.com');
    await seed(mine.id, 'mine');
    await seed(other.id, 'other');

    const res = await download(mine.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const { data } = res.json();
    expect(data.account).toMatchObject({ id: mine.id, email: 'mine@example.com' });
    expect(data.sessions).toHaveLength(1);
    expect(data.devices).toMatchObject([{ fingerprint: 'machine-mine' }]);
    expect(data.licenses).toMatchObject([{ keyPrefix: 'pre-mine', activations: [] }]);
    expect(data.subscriptions).toMatchObject([{ status: 'ACTIVE', plan: { slug: 'plan-mine' } }]);
    expect(data.payments).toMatchObject([{ amount: 999, currency: 'USD', description: 'paid-mine' }]);
    expect(data.organizations).toMatchObject([{ name: 'Team mine', role: 'OWNER' }]);
    for (const absent of ['other@', '-other', 'Team other', 'hash-sentinel', 'private-', 'passwordHash', 'tokenHash', '$argon2']) {
      expect(res.body).not.toContain(absent);
    }
    expect(
      await prisma.securityEvent.findMany({
        where: { type: 'end_user.data_exported', applicationId },
        select: { actorType: true, actorId: true, tenantId: true },
      }),
    ).toEqual([{ actorType: 'end_user', actorId: mine.id, tenantId }]);
  });

  it('allows five an hour for each person', async () => {
    await product('own-data-limit');
    const mine = await customer('mine@example.com');
    const other = await customer('other@example.com');
    for (let i = 0; i < 5; i += 1) expect((await download(mine.token)).statusCode).toBe(200);
    const refused = await download(mine.token);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(3000);
    expect((await download(other.token)).statusCode).toBe(200);
    await prisma.securityEvent.updateMany({
      where: { applicationId, actorId: mine.id, type: 'end_user.data_exported' },
      data: { createdAt: new Date(Date.now() - 61 * 60 * 1000) },
    });
    expect((await download(mine.token)).statusCode).toBe(200);
  });

  it('refuses a caller with no session, and an operator impersonating the customer', async () => {
    await product('own-data-refused');
    const mine = await customer('mine@example.com');
    expect((await download()).statusCode).toBe(401);
    const imp = await post(`/tenant/applications/${applicationId}/end-users/${mine.id}/impersonate`, { reason: 'support' }, operatorToken);
    expect(imp.statusCode, imp.body).toBeLessThan(300);
    const refused = await download((imp.json().data as { accessToken: string }).accessToken);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('IMPERSONATION_ACTION_FORBIDDEN');
  });
});
