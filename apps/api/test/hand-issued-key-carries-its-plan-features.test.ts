/**
 * A key an operator issues by hand for a licence plan has no purchase behind
 * it. Its licence file still carries that plan's features. A subscription
 * plan's features are not given this way.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { issueLicenseFile } from '../src/modules/licenses/license-file.service.js';

describe('a key issued by hand', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('carries the features of its licence plan, and not those of a subscription plan', async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `hk-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    const headers = { authorization: `Bearer ${(su.json().data as { accessToken: string }).accessToken}` };
    const created = await app.inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers, payload: { name: 'Hk', slug: `hk-${slug}`, enableBilling: true } });
    const base = `/api/v1/tenant/applications/${(created.json().data as { id: string }).id}`;
    const post = async (method: 'POST' | 'PUT', path: string, payload: Record<string, unknown>) => {
      const r = await app.inject({ method, url: `${base}${path}`, headers, payload });
      expect(r.statusCode, `${path}: ${r.body}`).toBeLessThan(300);
      return r.json().data;
    };
    const user = (await post('POST', '/end-users', { email: 'hand@example.com', password: 'pw-one-two-three' })) as { id: string };

    await post('POST', '/plans', { slug: 'pro', name: 'Pro', kind: 'LICENSE', licenseKind: 'PERPETUAL' });
    await post('PUT', '/plans/pro/entitlements', { kind: 'FEATURE', key: 'export', valueType: 'BOOL', value: 'true' });
    await post('POST', '/plans', { slug: 'cloud', name: 'Cloud', kind: 'SUBSCRIPTION' });
    await post('PUT', '/plans/cloud/entitlements', { kind: 'FEATURE', key: 'sync', valueType: 'BOOL', value: 'true' });
    const plans = await prisma.plan.findMany({ where: { slug: { in: ['pro', 'cloud'] }, application: { slug: `hk-${slug}` } } });
    const idOf = (s: string) => plans.find((p) => p.slug === s)!.id;

    const fileFor = async (planSlug: string) => {
      const issued = (await post('POST', '/licenses', { endUserId: user.id, kind: 'PERPETUAL', planId: idOf(planSlug) })) as { license: { id: string } };
      const licence = await prisma.license.findUniqueOrThrow({ where: { id: issued.license.id } });
      return issueLicenseFile(licence, 'machine-a');
    };
    expect((await fileFor('pro')).entitlements).toMatchObject({ export: true });

    const emailed = (await post('POST', '/licenses', { endUserId: user.id, kind: 'PERPETUAL', emailKey: true })) as { email?: string };
    expect(['sent', 'no_email_delivery', 'not_sent']).toContain(emailed.email);
    const quiet = (await post('POST', '/licenses', { endUserId: user.id, kind: 'PERPETUAL' })) as { email?: string };
    expect(quiet.email).toBeUndefined();
    expect((await fileFor('cloud')).entitlements.sync).toBeUndefined();
  });

  it('is refused a plan that belongs to another product', async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `hk2-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    const headers = { authorization: `Bearer ${(su.json().data as { accessToken: string }).accessToken}` };
    const mk = async (s: string) =>
      ((await app.inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers, payload: { name: s, slug: s, enableBilling: true } })).json().data as { id: string }).id;
    const one = await mk(`hka-${slug}`);
    const two = await mk(`hkb-${slug}`);
    await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${two}/plans`, headers, payload: { slug: 'other', name: 'Other', kind: 'LICENSE', licenseKind: 'PERPETUAL' } });
    const foreign = await prisma.plan.findFirstOrThrow({ where: { applicationId: two, slug: 'other' } });
    const user = (await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${one}/end-users`, headers, payload: { email: 'x@example.com', password: 'pw-one-two-three' } })).json().data as { id: string };
    const res = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${one}/licenses`, headers, payload: { endUserId: user.id, kind: 'PERPETUAL', planId: foreign.id } });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('PLAN_NOT_FOUND');
  });
});
