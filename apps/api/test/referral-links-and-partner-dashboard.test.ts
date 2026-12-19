/**
 * What an Application's own code sees of referrals: a visitor following a
 * partner's link, the buyer being credited once signed in, a partner joining
 * a program and reading what they earned, and the server-side attribute call.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { twoCurrencyWorld, type Buyer, type TwoCurrencyWorld } from './two-currency-world.js';
import { invoicePaid, referralProgram, subscribed } from './referral-fixtures.js';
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

const click = (world: TwoCurrencyWorld, code: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/referrals/clicks',
    headers: { authorization: `Bearer ${world.publishableKey}` },
    payload: { code },
  });

const signedIn = (world: TwoCurrencyWorld, user: Buyer, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
  app.inject({
    method,
    url: `/api/v1/referrals${url}`,
    headers: { authorization: `Bearer ${world.publishableKey}`, 'x-rekey-user-token': user.token },
    ...(payload !== undefined && { payload }),
  });

const attributionOf = (buyer: Buyer) => prisma.referralAttribution.findFirst({ where: { refereeEndUserId: buyer.id } });

describe('following a referral link', () => {
  it('credits the buyer who signs in with the token from the click, dated from the click', async () => {
    const r = await referralProgram(w);
    const res = await click(w, r.code.toUpperCase());
    expect(res.statusCode, res.body).toBe(200);
    const { token, expiresAt } = res.json().data as { token: string; expiresAt: string };
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(res.json().data.attributionModel).toBe('FIRST_TOUCH');

    const buyer = await w.newBuyer();
    const credited = await signedIn(w, buyer, 'POST', '/attribution', { token });
    expect(credited.statusCode, credited.body).toBe(200);
    expect(credited.json().data).toEqual({ attributed: true });
    const row = await attributionOf(buyer);
    expect(row).toMatchObject({ partnerId: r.partnerId, source: 'LINK', status: 'ACTIVE' });
    expect(row!.clickedAt).not.toBeNull();
  });

  it('answers an unknown or disabled code with 404', async () => {
    const r = await referralProgram(w);
    await prisma.referralCode.updateMany({ where: { code: r.code }, data: { disabledAt: new Date() } });
    for (const code of [r.code, 'nobody-has-this']) {
      const res = await click(w, code);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('REFERRAL_CODE_UNKNOWN');
    }
  });

  it('refuses a token from another application, or one that was changed', async () => {
    const r = await referralProgram(w);
    const token = (await click(w, r.code)).json().data.token as string;
    const other = await twoCurrencyWorld(app);
    const elsewhere = await signedIn(other, await other.newBuyer(), 'POST', '/attribution', { token });
    expect(elsewhere.statusCode).toBe(400);
    expect(elsewhere.json().error.code).toBe('REFERRAL_TOKEN_INVALID');

    const [body, mac] = token.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), t: Date.now() + 1e9 })).toString('base64url');
    const changed = await signedIn(w, await w.newBuyer(), 'POST', '/attribution', { token: `${forged}.${mac}` });
    expect(changed.statusCode).toBe(400);
    expect(changed.json().error.code).toBe('REFERRAL_TOKEN_INVALID');
  });

  it('tells a buyer refused as their own referrer nothing more than no', async () => {
    const r = await referralProgram(w);
    const token = (await click(w, r.code)).json().data.token as string;
    const res = await signedIn(w, r.partner, 'POST', '/attribution', { token });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ attributed: false });
    expect(await attributionOf(r.partner)).toMatchObject({ status: 'REJECTED', reason: 'self_referral' });
  });

  it('wants the token from a click, and refuses a typed code, which only the operator\'s server may send', async () => {
    const r = await referralProgram(w);
    const token = (await click(w, r.code)).json().data.token as string;
    for (const body of [{}, { code: r.code }, { token, code: r.code }]) {
      const buyer = await w.newBuyer();
      const res = await signedIn(w, buyer, 'POST', '/attribution', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('REFERRAL_TOKEN_REQUIRED');
      expect(await attributionOf(buyer)).toBeNull();
    }
  });
});

describe('attributing from the operator\'s server', () => {
  it('credits a buyer of this application by id, and nobody of another', async () => {
    const r = await referralProgram(w);
    const attribute = (endUserId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/referrals/attribute',
        headers: { authorization: `Bearer ${w.secretKey}` },
        payload: { endUserId, code: r.code },
      });
    const buyer = await w.newBuyer();
    expect((await attribute(buyer.id)).json().data).toEqual({ attributed: true });
    expect(await attributionOf(buyer)).toMatchObject({ source: 'API' });

    const stranger = await (await twoCurrencyWorld(app)).newBuyer();
    expect((await attribute(stranger.id)).json().data).toEqual({ attributed: false });
    expect(await attributionOf(stranger)).toBeNull();
  });

  it('is refused with a publishable key', async () => {
    const r = await referralProgram(w);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/referrals/attribute',
      headers: { authorization: `Bearer ${w.publishableKey}` },
      payload: { endUserId: w.buyer.id, code: r.code },
    });
    expect(res.statusCode).toBe(401);
    expect(await attributionOf(w.buyer)).toBeNull();
  });
});

describe('a partner\'s own view', () => {
  it('joins a program once, with one code, and finds no program that is paused', async () => {
    const r = await referralProgram(w, { key: 'friends', partnerApproval: false });
    const someone = await w.newBuyer();
    const first = await signedIn(w, someone, 'POST', '/programs/friends/join');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data).toMatchObject({ status: 'APPROVED', codes: [expect.objectContaining({ code: expect.any(String) })] });
    const again = await signedIn(w, someone, 'POST', '/programs/friends/join');
    expect(again.json().data.id).toBe(first.json().data.id);

    await prisma.referralProgram.update({ where: { id: r.programId }, data: { status: 'PAUSED' } });
    const paused = await signedIn(w, await w.newBuyer(), 'POST', '/programs/friends/join');
    expect(paused.statusCode).toBe(404);
    expect(paused.json().error.code).toBe('REFERRAL_PROGRAM_NOT_FOUND');
  });

  it('waits for approval in a program that approves partners', async () => {
    await referralProgram(w, { key: 'vetted', partnerApproval: true });
    const res = await signedIn(w, await w.newBuyer(), 'POST', '/programs/vetted/join');
    expect(res.json().data.status).toBe('PENDING');
  });

  it('shows counts and balances, and nothing about any buyer', async () => {
    const r = await referralProgram(w);
    const token = (await click(w, r.code)).json().data.token as string;
    const buyer = await w.newBuyer();
    await signedIn(w, buyer, 'POST', '/attribution', { token });
    await invoicePaid(app, w, await subscribed(app, w, buyer), `in_${randomUUID().slice(0, 8)}`);
    await signedIn(w, await w.newBuyer(), 'POST', '/attribution', { token });
    const caught = await w.newBuyer();
    await signedIn(w, caught, 'POST', '/attribution', { token });
    await prisma.referralAttribution.updateMany({ where: { refereeEndUserId: caught.id }, data: { status: 'REJECTED', reason: 'rejected_in_review' } });

    const res = await signedIn(w, r.partner, 'GET', '/me');
    expect(res.statusCode, res.body).toBe(200);
    // The rejected buyer still counts: a count that dropped would tell the partner which account was caught.
    expect(res.json().data.partners).toEqual([
      expect.objectContaining({ referred: 3, paying: 1, balances: [{ currency: 'USD', balance: 400, payable: 0 }], payouts: [] }),
    ]);
    const buyerRow = await prisma.endUser.findUniqueOrThrow({ where: { id: buyer.id } });
    expect(res.body).not.toContain(buyer.id);
    expect(res.body).not.toContain(buyerRow.email);
  });

  it('shows another end user nothing', async () => {
    await referralProgram(w);
    const res = await signedIn(w, await w.newBuyer(), 'GET', '/me');
    expect(res.json().data).toEqual({ partners: [] });
  });

  it('leaves the end user profile as it was', async () => {
    const r = await referralProgram(w);
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${w.secretKey}`, 'x-rekey-user-token': r.partner.token },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.body.toLowerCase()).not.toContain('referral');
    expect(me.body).not.toContain(r.partnerId);
  });
});
