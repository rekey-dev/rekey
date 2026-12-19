/**
 * The product template an owner picks at create, and the live facts the
 * panel's setup checklist ticks from.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';
import { releaseFixtures, sha512, type Workspace } from './release-fixtures.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

describe('product setup progress', () => {
  let app: FastifyInstance;
  let w: Workspace;
  const { workspace, issueLicense, activate, register } = releaseFixtures(() => app);

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  beforeEach(async () => {
    w = await workspace('setup-progress');
  });

  afterAll(async () => {
    await app.close();
  });

  const createProduct = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${w.operator}` },
      payload,
    });

  async function progress(applicationId: string) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${applicationId}/setup-progress`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as Record<string, boolean>;
  }

  it('remembers the template, and refuses one it does not know', async () => {
    const created = await createProduct({ name: 'Desk', slug: 'setup-desk', productTemplate: 'desktop', enableBilling: true });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json().data as { id: string }).id;
    const read = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${id}`,
      headers: { authorization: `Bearer ${w.operator}` },
    });
    expect(read.json().data).toMatchObject({ productTemplate: 'desktop', billingConfig: { enabled: true } });
    expect(await progress(id)).toEqual({
      hasCustomer: false,
      hasSucceededPayment: false,
      hasLicenseActivation: false,
      hasRelease: false,
    });

    expect((await createProduct({ name: 'X', slug: 'setup-x', productTemplate: 'game' })).statusCode).toBe(400);
  });

  it('keeps the template off the public portal config', async () => {
    await createProduct({ name: 'Mob', slug: 'setup-mob', productTemplate: 'mobile' });
    await prisma.application.update({ where: { slug: 'setup-mob' }, data: { hostedPortalEnabled: true } });
    const res = await app.inject({ method: 'GET', url: '/api/v1/portal/config/setup-mob' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('productTemplate');
    expect(res.body).not.toContain('mobile');
  });

  it('ticks each fact from what really exists', async () => {
    expect(await progress(w.applicationId)).toMatchObject({ hasCustomer: true, hasRelease: false, hasLicenseActivation: false });

    const reg = await register(w, {
      platform: 'windows',
      arch: 'x64',
      version: '1.0.0',
      artifactUrl: 'https://dl.example.com/App-Setup-1.0.0.exe',
      sha512: sha512('w'),
      size: 5,
    });
    expect(reg.statusCode, reg.body).toBe(201);
    expect((await progress(w.applicationId)).hasRelease).toBe(true);

    const issued = await issueLicense(w);
    expect((await progress(w.applicationId)).hasLicenseActivation).toBe(false);
    expect((await activate(w, issued.rawKey, 'win-1')).ok).toBe(true);
    expect((await progress(w.applicationId)).hasLicenseActivation).toBe(true);

    const payment = { applicationId: w.applicationId, endUserId: w.endUserId, amount: 900, currency: 'USD' };
    await prisma.payment.create({ data: { ...payment, status: 'FAILED' } });
    expect((await progress(w.applicationId)).hasSucceededPayment).toBe(false);
    await prisma.payment.create({ data: { ...payment, status: 'SUCCEEDED' } });
    expect((await progress(w.applicationId)).hasSucceededPayment).toBe(true);
  });

  it('does not tick from a charge that granted nothing', async () => {
    await prisma.payment.create({
      data: { applicationId: w.applicationId, endUserId: null, amount: 900, currency: 'USD', status: 'SUCCEEDED', verification: 'UNVERIFIED' },
    });
    expect((await progress(w.applicationId)).hasSucceededPayment).toBe(false);
  });

  it('does not tick from machines a Lemon Squeezy import copied in until one checks in', async () => {
    const issued = await issueLicense(w);
    const copied = await prisma.licenseActivation.create({
      data: {
        applicationId: w.applicationId,
        licenseId: issued.license.id,
        machineFingerprint: 'ls-instance-1',
        firstSeenAt: new Date('2025-01-01T00:00:00Z'),
        lastSeenAt: new Date('2025-02-01T00:00:00Z'),
      },
    });
    expect((await progress(w.applicationId)).hasLicenseActivation).toBe(false);
    await prisma.licenseActivation.update({ where: { id: copied.id }, data: { lastSeenAt: new Date() } });
    expect((await progress(w.applicationId)).hasLicenseActivation).toBe(true);
  });

  it('keeps the test purchase done after the owner refunds it', async () => {
    await prisma.payment.create({
      data: { applicationId: w.applicationId, endUserId: w.endUserId, amount: 900, currency: 'USD', status: 'REFUNDED', refundedAmount: 900 },
    });
    expect((await progress(w.applicationId)).hasSucceededPayment).toBe(true);
  });
});
