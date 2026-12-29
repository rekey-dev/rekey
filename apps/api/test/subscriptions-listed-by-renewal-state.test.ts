/**
 * A seller lists a product's subscriptions by what happens next: renewing,
 * trial ending, cancelling, past due, ended. The CSV holds the same rows, is
 * for owners and admins only, and another workspace sees neither.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const PASSWORD = 'pw-one-two-three';
const day = (n: number): Date => new Date(Date.now() + n * 86_400_000);

interface World {
  token: string;
  appId: string;
}
interface Row {
  id: string;
  endUserEmail: string;
  nextEvent: string | null;
  nextEventAt: string | null;
  price: { amount: number; currency: string } | null;
}

describe('subscriptions listed by renewal state', () => {
  let app: FastifyInstance;
  let w: World;
  let monthly: string;
  let lifetime: string;
  let monthlyPrice: string;

  async function world(): Promise<World> {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `subs-${slug}@example.com`, password: PASSWORD, workspaceName: `WS ${slug}` },
    });
    const token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Subs', slug: `subs-${slug}` },
    });
    return { token, appId: (ac.json().data as { id: string }).id };
  }

  const get = (path: string, as: World = w, appId = w.appId) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${appId}/subscriptions${path}`,
      headers: { authorization: `Bearer ${as.token}` },
    });

  async function names(query: string): Promise<string[]> {
    const res = await get(query);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().data.items as Row[]).map((r) => r.endUserEmail.split('@')[0]!);
  }

  async function subscribe(name: string, data: Partial<Prisma.SubscriptionUncheckedCreateInput>): Promise<void> {
    const buyer = await prisma.endUser.create({ data: { applicationId: w.appId, email: `${name}@example.com` } });
    await prisma.subscription.create({
      data: {
        applicationId: w.appId,
        endUserId: buyer.id,
        planId: monthly,
        status: 'ACTIVE',
        provider: 'stripe',
        providerSubId: `sub_${name}_${w.appId}`,
        currency: 'USD',
        unitAmount: 1900,
        planPriceId: monthlyPrice,
        ...data,
      },
    });
  }

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  beforeEach(async () => {
    w = await world();
    const plan = (slug: string, kind: 'SUBSCRIPTION' | 'LICENSE') =>
      prisma.plan.create({ data: { applicationId: w.appId, slug, name: slug, kind, interval: 'MONTH' } });
    monthly = (await plan('monthly', 'SUBSCRIPTION')).id;
    monthlyPrice = (
      await prisma.planPrice.create({ data: { applicationId: w.appId, planId: monthly, currency: 'USD', amount: 1900 } })
    ).id;
    lifetime = (await plan('lifetime', 'LICENSE')).id;

    await subscribe('renews-later-this-month', { currentPeriodEnd: day(20) });
    await subscribe('renews-soon', { currentPeriodEnd: day(3) });
    await subscribe('renews-next-year', { currentPeriodEnd: day(200) });
    await subscribe('granted', { currentPeriodEnd: day(5), provider: null, providerSubId: null, currency: null, unitAmount: null, planPriceId: null });
    await subscribe('bought-once', { planId: lifetime, currentPeriodEnd: day(5), currency: null, unitAmount: null, planPriceId: null });
    await subscribe('trial-soon', { status: 'TRIALING', trialEndsAt: day(2), currentPeriodEnd: day(2) });
    await subscribe('trial-later', { status: 'TRIALING', trialEndsAt: day(12), currentPeriodEnd: day(12) });
    await subscribe('leaving', { currentPeriodEnd: day(9), cancelAt: day(9), canceledAt: day(-1) });
    await subscribe('unpaid', { status: 'PAST_DUE', currentPeriodEnd: day(-2) });
    await subscribe('cancelled', { status: 'CANCELED', canceledAt: day(-30), currentPeriodEnd: day(-30) });
    await subscribe('grant-ran-out', { currentPeriodEnd: day(-1), provider: null, providerSubId: null });
    await subscribe('never-paid', { status: 'PENDING' });
  });
  afterAll(async () => {
    await app.close();
  });

  it('renewing: only what a provider will charge in the next 30 days, soonest first', async () => {
    expect(await names('?view=renewing')).toEqual(['renews-soon', 'renews-later-this-month']);
  });

  it('trial_ending: trials in their last 7 days', async () => {
    expect(await names('?view=trial_ending')).toEqual(['trial-soon']);
  });

  it('cancelling, past_due and ended each hold their own rows', async () => {
    expect(await names('?view=cancelling')).toEqual(['leaving']);
    expect(await names('?view=past_due')).toEqual(['unpaid']);
    expect((await names('?view=ended')).sort()).toEqual(['cancelled', 'grant-ran-out']);
  });

  it('live and ended never share a row, and only an unpaid checkout is in neither', async () => {
    const live = await names('?view=live&limit=100');
    const ended = await names('?view=ended&limit=100');
    expect(live.filter((n) => ended.includes(n))).toEqual([]);
    const all = await names('?limit=100');
    expect(all).toHaveLength(12);
    expect(all.filter((n) => !live.includes(n) && !ended.includes(n))).toEqual(['never-paid']);
  });

  it('status, plan and view combine, and pages do not overlap', async () => {
    expect(await names(`?planId=${lifetime}`)).toEqual(['bought-once']);
    expect(await names('?status=TRIALING&view=trial_ending')).toEqual(['trial-soon']);
    expect(await names('?status=ACTIVE&view=past_due')).toEqual([]);
    const first = await get('?view=renewing&limit=1');
    expect(first.json().data.page).toMatchObject({ limit: 1, offset: 0, hasMore: true });
    expect(await names('?view=renewing&limit=1&offset=1')).toEqual(['renews-later-this-month']);
    expect((await get('?view=soon')).statusCode).toBe(400);
  });

  it('says what happens next and when', async () => {
    const rows = (await get('?limit=100')).json().data.items as Row[];
    const next = Object.fromEntries(rows.map((r) => [r.endUserEmail.split('@')[0], r.nextEvent]));
    expect(next).toEqual({
      'renews-later-this-month': 'renews',
      'renews-soon': 'renews',
      'renews-next-year': 'renews',
      granted: 'ends',
      'bought-once': null,
      'trial-soon': 'trial_ends',
      'trial-later': 'trial_ends',
      leaving: 'ends',
      unpaid: null,
      cancelled: 'ended',
      'grant-ran-out': 'ended',
      'never-paid': null,
    });
    expect(rows.find((r) => r.endUserEmail.startsWith('granted'))?.price).toBeNull();
    expect(rows.find((r) => r.endUserEmail.startsWith('renews-soon'))?.price).toEqual({ amount: 1900, currency: 'USD' });
  });

  it('downloads the same rows as CSV and records it', async () => {
    const res = await get('/export.csv?view=renewing');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toMatch(/-subscriptions\.csv"$/);
    const rows = res.body.trim().split('\r\n');
    expect(rows[0]).toBe(
      'id,createdAt,customerEmail,plan,status,currency,amount,nextEvent,nextEventAt,currentPeriodEnd,trialEndsAt,cancelAt,canceledAt,provider,providerSubscriptionId',
    );
    expect(rows).toHaveLength(3);
    expect(rows[1]).toContain(',renews-later-this-month@example.com,monthly,ACTIVE,USD,1900,renews,');
    expect(res.body).toContain(`sub_renews-soon_${w.appId}`);
    expect((await get(`/export.csv?planId=${lifetime}`)).body.trim().split('\r\n')).toHaveLength(2);

    await expect
      .poll(async () => {
        const events = await prisma.securityEvent.findMany({ where: { applicationId: w.appId, type: 'app.subscriptions_exported' } });
        return events.map((e) => (e.metadata as { count: number }).count).sort();
      })
      .toEqual([1, 2]);
  });

  it('refuses the CSV to a member below admin who may read the list', async () => {
    const other = await world();
    const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: w.appId } });
    const member = await prisma.tenantUser.findFirstOrThrow({
      where: { memberships: { some: { tenant: { applications: { some: { id: other.appId } } } } } },
    });
    const membership = await prisma.tenantMembership.create({ data: { tenantId, tenantUserId: member.id, role: 'MEMBER' } });
    await prisma.applicationGrant.create({ data: { applicationId: w.appId, tenantMembershipId: membership.id, role: 'APP_VIEWER' } });
    const switched = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/switch-workspace',
      headers: { authorization: `Bearer ${other.token}` },
      payload: { tenantId },
    });
    expect(switched.statusCode, switched.body).toBe(200);
    const asMember = { ...other, token: (switched.json().data as { accessToken: string }).accessToken };
    expect((await get('', asMember)).statusCode).toBe(200);
    const refused = await get('/export.csv', asMember);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('TENANT_ROLE_INSUFFICIENT');
  });

  it("refuses another workspace's product, for the list and the CSV", async () => {
    const stranger = await world();
    expect((await get('', stranger)).statusCode).toBe(404);
    expect((await get('/export.csv', stranger)).statusCode).toBe(404);
  });
});
