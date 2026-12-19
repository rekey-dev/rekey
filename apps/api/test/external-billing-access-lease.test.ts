/**
 * The lease on a subscription an external billing system activated, and what
 * the reply to its events says.
 *
 * Rekey cannot ask such a system anything, so two things have to hold without
 * it: access ends on its own when a renewal never arrives (the period end plus
 * `billingConfig.externalExpiryGraceDays`), and the 200 a sender stops retrying
 * on tells it whether Rekey's record now agrees with what it sent.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { billingService, expireLapsedLeases } from '../src/modules/billing/billing.service.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { webhookService } from '../src/modules/webhooks/webhook.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const SECRET = 'external-billing-signing-secret-for-tests-0123456789';
const DAY = 24 * 60 * 60 * 1000;

describe('External billing access lease', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let appSlug: string;
  let seq = 0;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  const auth = (): { authorization: string } => ({ authorization: `Bearer ${token}` });

  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    token = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `lease-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    appSlug = `lease-${slug}`;
    appId = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers: auth(), payload: { name: 'Lease', slug: appSlug } })
      .then((r) => (r.json().data as { id: string }).id);
    await billingCredentialsService.upsertCredentials(appId, 'external', { webhookSecret: SECRET }, { mode: 'test' });
    for (const plan of ['basic', 'pro']) {
      const made = await app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${appId}/plans`,
        headers: auth(),
        payload: { slug: plan, name: plan, price: { currency: 'USD', amount: 2900 }, kind: 'SUBSCRIPTION', interval: 'MONTH' },
      });
      expect(made.statusCode).toBe(201);
      const entitled = await app.inject({
        method: 'PUT',
        url: `/api/v1/tenant/applications/${appId}/plans/${plan}/entitlements`,
        headers: auth(),
        payload: { kind: 'FEATURE', key: 'paid', valueType: 'BOOL', value: 'true' },
      });
      expect(entitled.statusCode).toBe(200);
    }
  });

  async function setGrace(days: number | null): Promise<void> {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/billing-config`,
      headers: auth(),
      payload: { externalExpiryGraceDays: days },
    });
    expect(res.statusCode).toBe(200);
  }

  function post(type: string, data: unknown) {
    seq += 1;
    const payload = JSON.stringify({ eventId: `lease_${seq}`, type, occurredAt: new Date().toISOString(), data });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', SECRET).update(`${t}.${payload}`).digest('hex');
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/external/${appSlug}`,
      headers: { 'content-type': 'application/json', 'x-rekey-signature': `t=${t},v1=${v1}` },
      payload,
    });
  }

  const activate = (id: string, plan: string, email: string, currentPeriodEnd: Date | null) =>
    post('subscription.activated', { subscription: { id, plan, currentPeriodEnd }, subscriber: { email } });

  const rowOf = (providerSubId: string) =>
    prisma.subscription.findUniqueOrThrow({
      where: { applicationId_providerSubId: { applicationId: appId, providerSubId } },
    });

  async function paid(providerSubId: string): Promise<boolean> {
    const { endUserId } = await rowOf(providerSubId);
    return (await entitlementsService.resolveForEndUser(appId, endUserId!)).features.paid === true;
  }

  /** Move the lease into the past, as the clock would. */
  const lapse = (providerSubId: string) =>
    prisma.subscription.updateMany({
      where: { applicationId: appId, providerSubId },
      data: { accessEndsAt: new Date(Date.now() - 1000) },
    });

  it('sets no lease by default, so only a cancellation ends access', async () => {
    const res = await activate('sub_never', 'pro', 'never@example.com', new Date(Date.now() + DAY));

    expect(res.json().subscription.accessEndsAt).toBeNull();
    expect((await rowOf('sub_never')).accessEndsAt).toBeNull();
  });

  it('ends access at the period end plus the grace, and reports the date', async () => {
    await setGrace(7);
    const periodEnd = new Date(Date.now() + 2 * DAY);

    const res = await activate('sub_lease', 'pro', 'lease@example.com', periodEnd);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      outcome: 'applied',
      subscription: {
        id: 'sub_lease',
        plan: 'pro',
        status: 'ACTIVE',
        accessEndsAt: new Date(periodEnd.getTime() + 7 * DAY).toISOString(),
      },
    });
    expect(await paid('sub_lease')).toBe(true);

    await lapse('sub_lease');

    expect(await paid('sub_lease')).toBe(false);
    // The row settles to EXPIRED the next time it is read.
    const { endUserId } = await rowOf('sub_lease');
    const application = await prisma.application.findUniqueOrThrow({ where: { id: appId } });
    await billingService.listLiveSubscriptions(application, { id: endUserId! });
    expect((await rowOf('sub_lease')).status).toBe('EXPIRED');
  });

  it('a renewal that arrives after the lease lapsed restores access', async () => {
    await setGrace(0);
    await activate('sub_late', 'pro', 'late@example.com', new Date(Date.now() + DAY));
    await lapse('sub_late');
    expect(await paid('sub_late')).toBe(false);

    const res = await activate('sub_late', 'pro', 'late@example.com', new Date(Date.now() + 30 * DAY));

    expect(res.json().outcome).toBe('applied');
    expect(await paid('sub_late')).toBe(true);
  });

  it('follows the sender when the same plan becomes permanent or shorter', async () => {
    await setGrace(0);
    const year = new Date(Date.now() + 365 * DAY);
    const month = new Date(Date.now() + 30 * DAY);
    await activate('sub_term', 'pro', 'term@example.com', year);

    // Shorter: the row's period end only moves forward, the lease does not.
    await activate('sub_term', 'pro', 'term@example.com', month);
    expect((await rowOf('sub_term')).accessEndsAt?.toISOString()).toBe(month.toISOString());

    // Permanent: no end at all, or the old date would end a lifetime licence.
    const res = await activate('sub_term', 'pro', 'term@example.com', null);
    expect(res.json().subscription.accessEndsAt).toBeNull();
    expect((await rowOf('sub_term')).accessEndsAt).toBeNull();
  });

  it('carries the lease across a plan change on the same subscription id', async () => {
    await setGrace(14);
    const periodEnd = new Date(Date.now() + 10 * DAY);
    await activate('sub_swap', 'basic', 'swap@example.com', periodEnd);

    const res = await activate('sub_swap', 'pro', 'swap@example.com', periodEnd);

    expect(res.json()).toMatchObject({ outcome: 'applied', subscription: { plan: 'pro' } });
    expect((await rowOf('sub_swap')).accessEndsAt?.toISOString()).toBe(
      new Date(periodEnd.getTime() + 14 * DAY).toISOString(),
    );
  });

  it('says so when an event is recorded and changes nothing', async () => {
    await activate('sub_ack', 'pro', 'ack@example.com', new Date(Date.now() + DAY));

    // A period already over is stale news: recorded, not applied.
    const stale = await activate('sub_ack2', 'pro', 'ack2@example.com', new Date(Date.now() - DAY));
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({ processed: true, outcome: 'ignored', subscription: null });
    expect(stale.json().reason).toContain('ended');

    const canceled = await post('subscription.canceled', { subscription: { id: 'sub_ack' } });
    expect(canceled.json()).toMatchObject({ outcome: 'applied', subscription: { id: 'sub_ack', status: 'CANCELED' } });
    expect(await paid('sub_ack')).toBe(false);
  });

  it('reports a dropped activation as ignored even when the row is live on that plan', async () => {
    await activate('sub_live', 'pro', 'live@example.com', new Date(Date.now() + 30 * DAY));

    const stale = await activate('sub_live', 'pro', 'live@example.com', new Date(Date.now() - DAY));

    expect(stale.json()).toMatchObject({ outcome: 'ignored', subscription: { id: 'sub_live', status: 'ACTIVE' } });
  });

  it('keeps the lease when an activation says nothing about the period', async () => {
    await setGrace(7);
    const periodEnd = new Date(Date.now() + 30 * DAY);
    await activate('sub_keep', 'pro', 'keep@example.com', periodEnd);
    const before = (await rowOf('sub_keep')).accessEndsAt;

    // The key is absent, not null: a replay or a recovery that restates nothing.
    await post('subscription.activated', {
      subscription: { id: 'sub_keep', plan: 'pro' },
      subscriber: { email: 'keep@example.com' },
    });

    expect((await rowOf('sub_keep')).accessEndsAt?.toISOString()).toBe(before?.toISOString());
  });

  it('settles a past-due row whose lease ran out', async () => {
    await setGrace(0);
    await activate('sub_due', 'pro', 'due@example.com', new Date(Date.now() + DAY));
    await post('subscription.past_due', { subscription: { id: 'sub_due' } });
    expect((await rowOf('sub_due')).status).toBe('PAST_DUE');
    await lapse('sub_due');

    const { endUserId } = await rowOf('sub_due');
    const application = await prisma.application.findUniqueOrThrow({ where: { id: appId } });
    const live = await billingService.listLiveSubscriptions(application, { id: endUserId! });

    expect(live).toHaveLength(0);
    expect((await rowOf('sub_due')).status).toBe('EXPIRED');
  });

  it('does not carry a lapsed lease into a later grant of the same plan', async () => {
    await setGrace(0);
    await activate('sub_reuse', 'pro', 'reuse@example.com', new Date(Date.now() + DAY));
    await lapse('sub_reuse');
    const { endUserId, id } = await rowOf('sub_reuse');
    const application = await prisma.application.findUniqueOrThrow({ where: { id: appId } });
    await billingService.listLiveSubscriptions(application, { id: endUserId! });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');

    // An operator comps the same plan: the row is reused, the old lease is not.
    const granted = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/end-users/${endUserId}/subscriptions`,
      headers: auth(),
      payload: { planSlug: 'pro' },
    });
    expect(granted.statusCode).toBeLessThan(300);

    expect((await prisma.subscription.findUniqueOrThrow({ where: { id } })).accessEndsAt).toBeNull();
    expect((await entitlementsService.resolveForEndUser(appId, endUserId!)).features.paid).toBe(true);
  });

  it('the sweep settles a lapsed row nobody reads, and closes the dunning case it left open', async () => {
    await setGrace(0);
    const dunning = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/billing-config`,
      headers: auth(),
      payload: { dunningEnabled: true },
    });
    expect(dunning.statusCode).toBe(200);
    await activate('sub_sweep', 'pro', 'sweep@example.com', new Date(Date.now() + DAY));
    await post('subscription.past_due', { subscription: { id: 'sub_sweep' } });
    const { id } = await rowOf('sub_sweep');
    expect(await prisma.dunningCase.count({ where: { subscriptionId: id, status: 'OPEN' } })).toBe(1);
    await lapse('sub_sweep');

    await expireLapsedLeases();

    expect((await rowOf('sub_sweep')).status).toBe('EXPIRED');
    // An open case would run to its last day and cancel the row, which by then
    // the subscriber may have renewed.
    expect(await prisma.dunningCase.count({ where: { subscriptionId: id, status: 'OPEN' } })).toBe(0);
  });

  it('the sweep lets a cancellation that has also come due win, and announces it', async () => {
    await setGrace(7);
    const periodEnd = new Date(Date.now() + DAY);
    await activate('sub_both', 'pro', 'both@example.com', periodEnd);
    await post('subscription.canceled', { subscription: { id: 'sub_both', effectiveAt: periodEnd } });
    await webhookService.createEndpoint({
      createdByTenantUserId: null,
      applicationId: appId,
      url: 'https://example.invalid/lease-hook',
      events: ['subscription.canceled'],
    });
    const past = new Date(Date.now() - 1000);
    await prisma.subscription.updateMany({
      where: { applicationId: appId, providerSubId: 'sub_both' },
      data: { cancelAt: past, accessEndsAt: past },
    });

    await expireLapsedLeases();

    const row = await rowOf('sub_both');
    expect(row.status).toBe('CANCELED');
    expect(row.canceledAt).not.toBeNull();
    expect(
      await prisma.webhookDelivery.count({ where: { eventType: 'subscription.canceled', endpoint: { applicationId: appId } } }),
    ).toBe(1);
  });

  it('the sweep leaves alone rows with no lease or one still running, in any Application', async () => {
    await setGrace(7);
    await activate('sub_running', 'pro', 'running@example.com', new Date(Date.now() + DAY));
    await activate('sub_open', 'basic', 'open@example.com', null);

    await expireLapsedLeases();

    expect((await rowOf('sub_running')).status).toBe('ACTIVE');
    expect((await rowOf('sub_open')).status).toBe('ACTIVE');
  });

  it('switching the lease off removes the leases already recorded', async () => {
    await setGrace(0);
    await activate('sub_off', 'pro', 'off@example.com', new Date(Date.now() + DAY));
    expect((await rowOf('sub_off')).accessEndsAt).not.toBeNull();

    await setGrace(null);

    expect((await rowOf('sub_off')).accessEndsAt).toBeNull();
  });
});
