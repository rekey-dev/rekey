/**
 * Which partner a buyer is attributed to, and when the attempt is refused:
 * the click window, existing customers, self-referral by the same person,
 * mailbox or organisation, a shared device, and first versus last touch.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { attributeReferee, type AttributeInput } from '../src/modules/referrals/attribution.js';
import { twoCurrencyWorld, type TwoCurrencyWorld } from './two-currency-world.js';
import { referralProgram } from './referral-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

const DAY_MS = 86_400_000;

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

const attribute = (input: Omit<AttributeInput, 'applicationId' | 'source'> & Partial<Pick<AttributeInput, 'source'>>) =>
  attributeReferee(prisma, { applicationId: w.applicationId, source: 'LINK', ...input });

describe('the click window', () => {
  it('a click inside the window attributes and a click past it does not', async () => {
    const r = await referralProgram(w, { attributionWindowDays: 30 });
    const inside = await w.newBuyer();
    const late = await w.newBuyer();
    expect(await attribute({ refereeEndUserId: inside.id, code: r.code, clickedAt: new Date(Date.now() - 29 * DAY_MS) })).toMatchObject({
      outcome: 'attributed',
      status: 'ACTIVE',
    });
    expect(await attribute({ refereeEndUserId: late.id, code: r.code, clickedAt: new Date(Date.now() - 31 * DAY_MS) })).toEqual({
      outcome: 'ignored',
      reason: 'window_passed',
    });
    expect(await prisma.referralAttribution.count({ where: { refereeEndUserId: late.id } })).toBe(0);
  });

  it('codes match whatever their case, and a disabled code or unapproved partner attributes nothing', async () => {
    const r = await referralProgram(w);
    const buyer = await w.newBuyer();
    expect(await attribute({ refereeEndUserId: buyer.id, code: ` ${r.code.toUpperCase()} ` })).toMatchObject({ outcome: 'attributed' });

    const disabled = await referralProgram(w);
    await prisma.referralCode.updateMany({ where: { code: disabled.code }, data: { disabledAt: new Date() } });
    expect(await attribute({ refereeEndUserId: (await w.newBuyer()).id, code: disabled.code })).toEqual({ outcome: 'ignored', reason: 'unknown_code' });

    const pending = await referralProgram(w);
    await prisma.referralPartner.update({ where: { id: pending.partnerId }, data: { status: 'PENDING' } });
    expect(await attribute({ refereeEndUserId: (await w.newBuyer()).id, code: pending.code })).toEqual({
      outcome: 'ignored',
      reason: 'partner_not_approved',
    });
  });

  it('a buyer who has already paid cannot be attributed', async () => {
    const r = await referralProgram(w);
    const buyer = await w.newBuyer();
    await prisma.payment.create({ data: { applicationId: w.applicationId, endUserId: buyer.id, amount: 500, currency: 'USD', status: 'SUCCEEDED' } });
    expect(await attribute({ refereeEndUserId: buyer.id, code: r.code })).toEqual({ outcome: 'ignored', reason: 'existing_customer' });
  });
});

describe('self-referral', () => {
  it('a partner using their own code is refused and the refusal is kept for the operator', async () => {
    const r = await referralProgram(w);
    expect(await attribute({ refereeEndUserId: r.partner.id, code: r.code })).toMatchObject({ outcome: 'rejected', reason: 'self_referral' });
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: r.partner.id } })).toMatchObject({
      status: 'REJECTED',
      reason: 'self_referral',
    });
  });

  it('a second account on the same Gmail mailbox is refused', async () => {
    const r = await referralProgram(w);
    await prisma.endUser.update({ where: { id: r.partner.id }, data: { email: 'jo.smith@gmail.com' } });
    const twin = await w.newBuyer();
    await prisma.endUser.update({ where: { id: twin.id }, data: { email: 'josmith+deals@googlemail.com' } });
    expect(await attribute({ refereeEndUserId: twin.id, code: r.code })).toMatchObject({ outcome: 'rejected', reason: 'same_email' });
  });

  it('a member of the partner’s own organisation is refused', async () => {
    const r = await referralProgram(w);
    const colleague = await w.newBuyer();
    await prisma.organization.create({
      data: {
        applicationId: w.applicationId,
        name: 'Acme',
        slug: 'acme',
        memberships: { create: [{ endUserId: r.partner.id, role: 'owner' }, { endUserId: colleague.id, role: 'member' }] },
      },
    });
    expect(await attribute({ refereeEndUserId: colleague.id, code: r.code })).toMatchObject({ outcome: 'rejected', reason: 'same_organization' });
  });

  it('a buyer on the partner’s device is attributed for review, not refused', async () => {
    const r = await referralProgram(w);
    const housemate = await w.newBuyer();
    await prisma.device.createMany({
      data: [
        { applicationId: w.applicationId, endUserId: r.partner.id, fingerprint: 'fp-shared' },
        { applicationId: w.applicationId, endUserId: housemate.id, fingerprint: 'fp-shared' },
      ],
    });
    expect(await attribute({ refereeEndUserId: housemate.id, code: r.code })).toMatchObject({ outcome: 'attributed', status: 'IN_REVIEW' });
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: housemate.id } })).toMatchObject({
      reason: 'same_device',
    });
  });

  it('a refused attempt does not block a genuine referral that follows it', async () => {
    const r = await referralProgram(w);
    const other = await w.newBuyer();
    const second = await prisma.referralPartner.create({
      data: { applicationId: w.applicationId, programId: r.programId, endUserId: other.id, status: 'APPROVED' },
    });
    await prisma.referralCode.create({ data: { applicationId: w.applicationId, partnerId: second.id, code: 'friendcode' } });
    expect(await attribute({ refereeEndUserId: r.partner.id, code: r.code })).toMatchObject({ outcome: 'rejected' });
    expect(await attribute({ refereeEndUserId: r.partner.id, code: 'friendcode' })).toMatchObject({ outcome: 'attributed' });
  });
});

describe('first and last touch', () => {
  async function twoPartners(model: 'FIRST_TOUCH' | 'LAST_TOUCH') {
    const r = await referralProgram(w, { attributionModel: model });
    const other = await w.newBuyer();
    const second = await prisma.referralPartner.create({
      data: { applicationId: w.applicationId, programId: r.programId, endUserId: other.id, status: 'APPROVED' },
    });
    await prisma.referralCode.create({ data: { applicationId: w.applicationId, partnerId: second.id, code: `later-${model.toLowerCase()}` } });
    return { r, secondId: second.id, secondCode: `later-${model.toLowerCase()}` };
  }

  it('first touch keeps the first partner', async () => {
    const { r, secondCode } = await twoPartners('FIRST_TOUCH');
    const buyer = await w.newBuyer();
    await attribute({ refereeEndUserId: buyer.id, code: r.code });
    expect(await attribute({ refereeEndUserId: buyer.id, code: secondCode })).toEqual({ outcome: 'ignored', reason: 'already_attributed' });
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: buyer.id } })).toMatchObject({ partnerId: r.partnerId });
  });

  it('last touch moves to the later partner until the first payment, then holds', async () => {
    const { r, secondId, secondCode } = await twoPartners('LAST_TOUCH');
    const buyer = await w.newBuyer();
    await attribute({ refereeEndUserId: buyer.id, code: r.code });
    expect(await attribute({ refereeEndUserId: buyer.id, code: secondCode })).toMatchObject({ outcome: 'attributed' });
    expect(await prisma.referralAttribution.findFirstOrThrow({ where: { refereeEndUserId: buyer.id } })).toMatchObject({ partnerId: secondId });

    await prisma.referralAttribution.updateMany({ where: { refereeEndUserId: buyer.id }, data: { firstPaidAt: new Date() } });
    expect(await attribute({ refereeEndUserId: buyer.id, code: r.code })).toEqual({ outcome: 'ignored', reason: 'already_attributed' });
  });
});
