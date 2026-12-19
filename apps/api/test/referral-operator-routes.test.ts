/**
 * The operator's referral API on the wire: programs, partners and codes,
 * reviewing attributions, and the money routes that only a workspace owner or
 * admin may call, each kept inside its own workspace.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { invalidateOperatorAuth } from '../src/lib/operator-auth-cache.js';
import { operatorTokensService } from '../src/modules/tenant-auth/operator-tokens.service.js';
import { attributeReferee } from '../src/modules/referrals/attribution.js';
import { twoCurrencyWorld, type TwoCurrencyWorld } from './two-currency-world.js';
import { balanceOf, invoicePaid, referralProgram, subscribed, type ReferralSetup } from './referral-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

let app: FastifyInstance;
let w: TwoCurrencyWorld;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  w = await twoCurrencyWorld(app);
});

/** A partner who has earned 400 USD cents, payable now: 20% of one 2000 invoice, no hold. */
async function partnerWithEarnings(): Promise<ReferralSetup & { attributionId: string }> {
  const r = await referralProgram(w, { holdDays: 0 });
  const buyer = await w.newBuyer();
  await attributeReferee(prisma, { applicationId: w.applicationId, refereeEndUserId: buyer.id, code: r.code, source: 'API' });
  await invoicePaid(app, w, await subscribed(app, w, buyer), `in_${randomUUID().slice(0, 8)}`);
  expect(await balanceOf(r.partnerId)).toBe(400);
  const attribution = await prisma.referralAttribution.findFirstOrThrow({ where: { partnerId: r.partnerId } });
  return { ...r, attributionId: attribution.id };
}

async function demoteOperatorTo(role: 'MEMBER' | 'ADMIN'): Promise<void> {
  const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } });
  const memberships = await prisma.tenantMembership.findMany({ where: { tenantId } });
  await prisma.tenantMembership.updateMany({ where: { tenantId }, data: { role } });
  for (const m of memberships) invalidateOperatorAuth(m.tenantUserId);
}

describe('programs', () => {
  it('creates a program and shows its terms on the wire', async () => {
    const res = await w.operator('POST', '/referrals/programs', {
      key: 'partners',
      name: 'Partners',
      commissionKind: 'FLAT',
      amounts: [{ currency: 'usd', amount: 500 }],
      appliesTo: 'FIRST_PAYMENT',
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data).toMatchObject({
      key: 'partners',
      status: 'ACTIVE',
      commissionKind: 'FLAT',
      amounts: [{ currency: 'USD', amount: 500 }],
      appliesTo: 'FIRST_PAYMENT',
    });

    const list = await w.operator('GET', '/referrals/programs');
    expect(list.json().data.items.map((p: { key: string }) => p.key)).toEqual(['partners']);
  });

  it('refuses a second program with the same key, and terms that do not fit the kind', async () => {
    const terms = { name: 'P', commissionKind: 'PERCENT', basisPoints: 1000, appliesTo: 'RECURRING' };
    expect((await w.operator('POST', '/referrals/programs', { key: 'p', ...terms })).statusCode).toBe(201);
    const taken = await w.operator('POST', '/referrals/programs', { key: 'p', ...terms });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('REFERRAL_PROGRAM_KEY_TAKEN');

    const noRate = await w.operator('POST', '/referrals/programs', { key: 'q', ...terms, basisPoints: undefined });
    expect(noRate.statusCode).toBe(400);
    expect(noRate.json().error.code).toBe('REFERRAL_TERMS_INVALID');
  });
});

describe('partners and codes', () => {
  it('adds a partner with a random code, then a chosen one, and refuses a code already in use', async () => {
    const r = await referralProgram(w);
    const someone = await w.newBuyer();
    const added = await w.operator('POST', '/referrals/partners', { programId: r.programId, endUserId: someone.id, status: 'APPROVED' });
    expect(added.statusCode, added.body).toBe(201);
    const partner = added.json().data as { id: string; codes: Array<{ code: string }> };
    expect(partner.codes).toHaveLength(1);
    expect(partner.codes[0]!.code).toMatch(/^[a-z0-9]{10}$/);

    const chosen = await w.operator('POST', `/referrals/partners/${partner.id}/codes`, { code: 'Spring-Sale' });
    expect(chosen.statusCode, chosen.body).toBe(201);
    expect(chosen.json().data.code).toBe('spring-sale');

    const clash = await w.operator('POST', `/referrals/partners/${partner.id}/codes`, { code: r.code });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe('REFERRAL_CODE_TAKEN');
  });

  it('refuses an end user of another application as a partner', async () => {
    const r = await referralProgram(w);
    const elsewhere = await (await twoCurrencyWorld(app)).newBuyer();
    const res = await w.operator('POST', '/referrals/partners', { programId: r.programId, endUserId: elsewhere.id });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('END_USER_NOT_FOUND');
  });
});

describe('money routes', () => {
  it('records a payout up to what is payable, refuses more, and voids it back', async () => {
    const r = await partnerWithEarnings();

    const tooMuch = await w.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, { amount: 401, currency: 'USD', method: 'bank' });
    expect(tooMuch.statusCode).toBe(409);
    expect(tooMuch.json().error).toMatchObject({ code: 'REFERRAL_PAYOUT_EXCEEDS_PAYABLE', details: { payable: 400, currency: 'USD' } });

    const paid = await w.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, {
      amount: 400,
      currency: 'usd',
      method: 'bank',
      externalReference: 'TX-1',
    });
    expect(paid.statusCode, paid.body).toBe(201);
    expect(paid.json().data).toMatchObject({ amount: 400, currency: 'USD', status: 'RECORDED', externalReference: 'TX-1' });
    expect(await balanceOf(r.partnerId)).toBe(0);

    const read = await w.operator('GET', `/referrals/partners/${r.partnerId}`);
    expect(read.json().data.balances).toEqual([{ currency: 'USD', balance: 0, payable: 0 }]);

    const payoutId = paid.json().data.id as string;
    const voided = await w.operator('POST', `/referrals/payouts/${payoutId}/void`);
    expect(voided.statusCode, voided.body).toBe(200);
    expect(voided.json().data.status).toBe('VOIDED');
    expect(await balanceOf(r.partnerId)).toBe(400);

    const again = await w.operator('POST', `/referrals/payouts/${payoutId}/void`);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('REFERRAL_PAYOUT_ALREADY_VOIDED');
    expect(await balanceOf(r.partnerId)).toBe(400);
  });

  it('records each money change in the audit log', async () => {
    const r = await partnerWithEarnings();
    await w.operator('POST', `/referrals/partners/${r.partnerId}/adjustments`, { amount: -100, currency: 'USD', note: 'Duplicate sale' });
    const paid = await w.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, { amount: 300, currency: 'USD', method: 'bank' });
    expect(paid.statusCode, paid.body).toBe(201);
    await w.operator('POST', `/referrals/payouts/${paid.json().data.id}/void`);

    const events = await prisma.securityEvent.findMany({ where: { applicationId: w.applicationId, type: { startsWith: 'app.referral_' } } });
    expect(events.map((e) => e.type).sort()).toEqual([
      'app.referral_adjustment_recorded',
      'app.referral_payout_recorded',
      'app.referral_payout_voided',
    ]);
    expect(events.find((e) => e.type === 'app.referral_adjustment_recorded')!.metadata).toMatchObject({ amount: -100, note: 'Duplicate sale' });
  });

  it('lets a workspace admin pay a partner but not a member', async () => {
    const r = await partnerWithEarnings();
    const paid = await w.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, { amount: 100, currency: 'USD', method: 'bank' });
    await prisma.referralAttribution.update({ where: { id: r.attributionId }, data: { status: 'IN_REVIEW' } });
    await demoteOperatorTo('MEMBER');

    for (const res of [
      await w.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, { amount: 100, currency: 'USD', method: 'bank' }),
      await w.operator('POST', `/referrals/payouts/${paid.json().data.id}/void`),
      await w.operator('POST', `/referrals/partners/${r.partnerId}/adjustments`, { amount: 100, currency: 'USD', note: 'x' }),
      await w.operator('POST', `/referrals/attributions/${r.attributionId}/review`, { status: 'REJECTED' }),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('TENANT_ROLE_INSUFFICIENT');
    }
    expect(await balanceOf(r.partnerId)).toBe(300);

    await prisma.referralAttribution.update({ where: { id: r.attributionId }, data: { status: 'ACTIVE' } });
    await demoteOperatorTo('ADMIN');
    const asAdmin = await w.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, { amount: 100, currency: 'USD', method: 'bank' });
    expect(asAdmin.statusCode, asAdmin.body).toBe(201);
  });

  it('lets only an owner or admin set what partners earn', async () => {
    const r = await referralProgram(w);
    await demoteOperatorTo('MEMBER');
    const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } });
    for (const m of await prisma.tenantMembership.findMany({ where: { tenantId } })) {
      await prisma.applicationGrant.create({ data: { tenantMembershipId: m.id, applicationId: w.applicationId, role: 'APP_BILLING' } });
    }
    const someone = await w.newBuyer();

    for (const res of [
      await w.operator('POST', '/referrals/programs', { key: 'rich', name: 'Rich', commissionKind: 'PERCENT', basisPoints: 9000, appliesTo: 'RECURRING' }),
      await w.operator('PATCH', `/referrals/programs/${r.programId}`, { holdDays: 0 }),
      await w.operator('PATCH', `/referrals/programs/${r.programId}`, { basisPoints: 9000 }),
      await w.operator('PATCH', `/referrals/programs/${r.programId}`, { maxCommissionedPayments: null }),
      await w.operator('PATCH', `/referrals/partners/${r.partnerId}`, { basisPoints: 9000 }),
      await w.operator('POST', '/referrals/partners', { programId: r.programId, endUserId: someone.id, basisPoints: 9000 }),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error.code).toBe('TENANT_ROLE_INSUFFICIENT');
    }
    expect(await prisma.referralProgram.findUniqueOrThrow({ where: { id: r.programId } })).toMatchObject({ basisPoints: 2000, holdDays: 30 });
    expect(await prisma.referralPartner.findUniqueOrThrow({ where: { id: r.partnerId } })).toMatchObject({ basisPoints: null });

    const suspended = await w.operator('PATCH', `/referrals/partners/${r.partnerId}`, { status: 'SUSPENDED' });
    expect(suspended.statusCode, suspended.body).toBe(200);

    await demoteOperatorTo('ADMIN');
    const asAdmin = await w.operator('PATCH', `/referrals/programs/${r.programId}`, { holdDays: 7 });
    expect(asAdmin.statusCode, asAdmin.body).toBe(200);
  });

  it('refuses an operator token on money and review routes, even the owner\'s with every scope', async () => {
    const r = await partnerWithEarnings();
    const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: w.applicationId } });
    const owner = await prisma.tenantMembership.findFirstOrThrow({ where: { tenantId, role: 'OWNER' } });
    const { rawToken } = await operatorTokensService.mint({
      tenantUserId: owner.tenantUserId,
      tenantId,
      name: 'script',
      scopes: ['read', 'applications:write', 'keys:mint'],
    });
    const asToken = (url: string, payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${w.applicationId}/referrals${url}`,
        headers: { authorization: `Bearer ${rawToken}` },
        payload,
      });
    for (const res of [
      await asToken(`/partners/${r.partnerId}/payouts`, { amount: 100, currency: 'USD', method: 'bank' }),
      await asToken(`/partners/${r.partnerId}/adjustments`, { amount: 100, currency: 'USD', note: 'x' }),
      await asToken('/payouts/no-such-payout/void', {}),
      await asToken(`/attributions/${r.attributionId}/review`, { status: 'REJECTED' }),
    ]) {
      expect(res.statusCode, res.body).toBeGreaterThanOrEqual(401);
      expect(res.statusCode).toBeLessThanOrEqual(403);
    }
    expect(await balanceOf(r.partnerId)).toBe(400);
  });

  it('lists partners with something payable, by email', async () => {
    const r = await partnerWithEarnings();
    const res = await w.operator('GET', '/referrals/payable');
    expect(res.statusCode, res.body).toBe(200);
    const { email } = await prisma.endUser.findUniqueOrThrow({ where: { id: r.partner.id } });
    expect(res.json().data.items).toEqual([{ partnerId: r.partnerId, endUserId: r.partner.id, email, currency: 'USD', payable: 400 }]);

    const partners = await w.operator('GET', '/referrals/partners');
    expect(partners.json().data.items).toEqual([expect.objectContaining({ id: r.partnerId, email })]);
    expect((await w.operator('GET', `/referrals/partners/${r.partnerId}`)).json().data.partner.email).toBe(email);
  });
});

describe('reviewing an attribution', () => {
  it('takes back what a rejected attribution earned, once', async () => {
    const r = await partnerWithEarnings();
    await prisma.referralAttribution.update({ where: { id: r.attributionId }, data: { status: 'IN_REVIEW', reason: 'same_device' } });

    const queue = await w.operator('GET', '/referrals/attributions?status=IN_REVIEW');
    const buyer = await prisma.referralAttribution.findUniqueOrThrow({ where: { id: r.attributionId }, include: { referee: true } });
    expect(queue.json().data.items).toEqual([expect.objectContaining({ id: r.attributionId, refereeEmail: buyer.referee.email })]);

    const rejected = await w.operator('POST', `/referrals/attributions/${r.attributionId}/review`, { status: 'REJECTED' });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(rejected.json().data).toMatchObject({ status: 'REJECTED', reason: 'rejected_in_review' });
    expect(await balanceOf(r.partnerId)).toBe(0);

    const twice = await w.operator('POST', `/referrals/attributions/${r.attributionId}/review`, { status: 'ACTIVE' });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('REFERRAL_ATTRIBUTION_NOT_IN_REVIEW');
    expect(await balanceOf(r.partnerId)).toBe(0);
  });

  it('keeps what an approved attribution earned', async () => {
    const r = await partnerWithEarnings();
    await prisma.referralAttribution.update({ where: { id: r.attributionId }, data: { status: 'IN_REVIEW', reason: 'chargeback' } });
    const approved = await w.operator('POST', `/referrals/attributions/${r.attributionId}/review`, { status: 'ACTIVE' });
    expect(approved.json().data).toMatchObject({ status: 'ACTIVE', reason: null });
    expect(await balanceOf(r.partnerId)).toBe(400);
  });
});

describe('workspace isolation', () => {
  it('finds nothing of another workspace, even through its own application', async () => {
    const r = await partnerWithEarnings();
    const other = await twoCurrencyWorld(app);

    const throughTheirApp = await app.inject({
      method: 'GET',
      url: `/api/v1/tenant/applications/${w.applicationId}/referrals/partners/${r.partnerId}`,
      headers: { authorization: `Bearer ${other.operatorAccess}` },
    });
    expect(throughTheirApp.statusCode).toBe(404);

    for (const res of [
      await other.operator('GET', `/referrals/partners/${r.partnerId}`),
      await other.operator('GET', `/referrals/partners/${r.partnerId}/ledger`),
      await other.operator('POST', `/referrals/partners/${r.partnerId}/payouts`, { amount: 100, currency: 'USD', method: 'bank' }),
      await other.operator('POST', `/referrals/partners/${r.partnerId}/adjustments`, { amount: 100, currency: 'USD', note: 'x' }),
      await other.operator('POST', `/referrals/attributions/${r.attributionId}/review`, { status: 'REJECTED' }),
    ]) {
      expect(res.statusCode, res.body).toBe(404);
    }
    expect((await other.operator('GET', '/referrals/payable')).json().data.items).toEqual([]);
    expect(await balanceOf(r.partnerId)).toBe(400);
  });
});
