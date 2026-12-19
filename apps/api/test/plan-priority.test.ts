/**
 * Ranked plans.
 *
 * A subject can hold several subscriptions at once, and without a ranking
 * their plans are unioned: every flag either grants, the larger of two limits.
 * A `priority` on a plan makes it compete instead. Asserted here: of the
 * ranked plans held only the highest counts, toward features and toward
 * included usage; a plan with no priority still stacks on top; clearing the
 * priorities brings the union back; and two plans cannot share a level.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { makeEndUser } from './device-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

describe('plan priority', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let userId: string;

  const auth = (): { authorization: string } => ({ authorization: `Bearer ${token}` });
  const plans = (): string => `/api/v1/tenant/applications/${appId}/plans`;

  async function plan(slug: string, priority: number | undefined, features: Record<string, string>): Promise<void> {
    const created = await app.inject({
      method: 'POST',
      url: plans(),
      headers: auth(),
      payload: { slug, name: slug, kind: 'SUBSCRIPTION', ...(priority !== undefined && { priority }) },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json().data as { priority: number | null }).priority).toBe(priority ?? null);
    for (const [key, value] of Object.entries(features)) {
      const valueType = value === 'true' ? 'BOOL' : /^\d+$/.test(value) ? 'INT' : 'STRING';
      const put = await app.inject({
        method: 'PUT',
        url: `${plans()}/${slug}/entitlements`,
        headers: auth(),
        payload: { kind: 'FEATURE', key, valueType, value },
      });
      expect(put.statusCode).toBe(200);
    }
  }

  const setPriority = (slug: string, priority: number | null) =>
    app.inject({ method: 'PATCH', url: `${plans()}/${slug}`, headers: auth(), payload: { priority } });

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  /** Two tiers and an add-on, all three held by one end-user. */
  beforeEach(async () => {
    token = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: 'op-plan-rank@example.com', password: 'pw-one-two-three', workspaceName: 'WS rank' },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    appId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: auth(),
        payload: { name: 'Rank', slug: 'plan-rank', enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);

    await plan('basic', 1, { tier: 'basic', max_devices: '2', basic_only: 'true' });
    await plan('pro', 2, { tier: 'pro', max_devices: '5' });
    await plan('pass', undefined, { pass: 'true' });
    for (const [slug, quantity] of [['basic', 100], ['pro', 1000]] as const) {
      const put = await app.inject({
        method: 'PUT',
        url: `${plans()}/${slug}/entitlements`,
        headers: auth(),
        payload: { kind: 'USAGE', key: 'api_calls', quantity },
      });
      expect(put.statusCode).toBe(200);
    }

    userId = await makeEndUser(app, token, appId, 'holder@example.com');
    for (const planSlug of ['pro', 'basic', 'pass']) {
      const granted = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${appId}/end-users/${userId}/subscriptions`,
        headers: auth(),
        payload: { planSlug },
      });
      expect(granted.statusCode).toBeLessThan(300);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('counts only the highest ranked plan held, with an unranked plan on top', async () => {
    const { features } = await entitlementsService.resolveForEndUser(appId, userId);

    expect(features).toEqual({ tier: 'pro', max_devices: 5, pass: true });
    const quota = await entitlementsService.includedQuotaFor(appId, { endUserId: userId }, 'api_calls');
    expect(quota?.included).toBe(1000);
  });

  it('refuses a priority another plan of the application holds', async () => {
    const onCreate = await app.inject({
      method: 'POST',
      url: plans(),
      headers: auth(),
      payload: { slug: 'team', name: 'team', kind: 'SUBSCRIPTION', priority: 2 },
    });
    expect(onCreate.statusCode).toBe(409);
    expect(onCreate.json().error.code).toBe('PLAN_PRIORITY_TAKEN');

    const onEdit = await setPriority('basic', 2);
    expect(onEdit.statusCode).toBe(409);
    expect(onEdit.json().error.code).toBe('PLAN_PRIORITY_TAKEN');

    // A plan keeps its own level through an edit that names it again.
    expect((await setPriority('pro', 2)).statusCode).toBe(200);
  });

  it('does not rank a one-off purchase, so a credit pack cannot displace the tier', async () => {
    const pack = await app.inject({
      method: 'POST',
      url: plans(),
      headers: auth(),
      payload: { slug: 'pack', name: 'pack', kind: 'CREDIT', creditsAmount: 100, priority: 9 },
    });

    expect(pack.statusCode).toBe(400);
    expect(pack.json().error.code).toBe('PLAN_PRIORITY_NOT_APPLICABLE');
  });

  it('ranks an organization\'s plans apart from the ones a member holds personally', async () => {
    await plan('team', 3, { tier: 'team', max_devices: '2' });
    const org = await prisma.organization.create({ data: { applicationId: appId, name: 'Org', slug: 'org' } });
    await prisma.organizationMembership.create({ data: { organizationId: org.id, endUserId: userId, role: 'MEMBER' } });
    const team = await prisma.plan.findFirstOrThrow({ where: { applicationId: appId, slug: 'team' } });
    const owner = await makeEndUser(app, token, appId, 'owner@example.com');
    await prisma.subscription.create({
      data: { applicationId: appId, endUserId: owner, planId: team.id, status: 'ACTIVE', beneficiaryOrgId: org.id },
    });

    const { features } = await entitlementsService.resolveForEndUser(appId, userId);

    // The personal Pro limit survives joining a team on a higher tier.
    expect(features.max_devices).toBe(5);
  });

  it('unions the plans again once none is ranked', async () => {
    expect((await setPriority('basic', null)).statusCode).toBe(200);
    expect((await setPriority('pro', null)).statusCode).toBe(200);

    const { features } = await entitlementsService.resolveForEndUser(appId, userId);

    expect(features.basic_only).toBe(true);
    expect(features.max_devices).toBe(5);
    const quota = await entitlementsService.includedQuotaFor(appId, { endUserId: userId }, 'api_calls');
    expect(quota?.included).toBe(1100);
  });
});
