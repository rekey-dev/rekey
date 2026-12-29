import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import {
  emailCancellation,
  emailRefund,
  emailTrialEnding,
  processYearlyRenewalReminders,
} from '../src/modules/billing/customer-billing-emails.js';
import { emailService } from '../src/modules/email/email.service.js';
import { EMAIL_EVENTS } from '../src/modules/email/events.js';
import { brandFromApplication } from '../src/modules/email/defaults/brand.js';
import { defaultTemplate } from '../src/modules/email/defaults/index.js';

const DAY = 86_400_000;

describe('a customer is told about their own billing', () => {
  let appId: string;
  let endUserId: string;
  let monthly: string;
  let yearly: string;
  let sent: MockInstance<typeof emailService.dispatch>;
  const prices: Record<string, string> = {};

  beforeEach(async () => {
    const tag = Math.random().toString(36).slice(2, 10);
    const tenant = await prisma.tenant.create({ data: { name: `T ${tag}`, ownerEmail: `owner-${tag}@example.com` } });
    const application = await prisma.application.create({ data: {
        tenantId: tenant.id,
        name: 'Pixel Forge',
        slug: `pf-${tag}`,
        publicKey: `rp_pub_pf-${tag}_abcdef123456`,
        authConfig: { mfa: 'optional', methods: ['password'], tokenAlg: 'HS256' },
        billingConfig: {},
      }, });
    appId = application.id;
    endUserId = (await prisma.endUser.create({ data: { applicationId: appId, email: `buyer-${tag}@example.com` } })).id;
    monthly = (await prisma.plan.create({ data: { applicationId: appId, slug: 'pro', name: 'Pro', kind: 'SUBSCRIPTION', interval: 'MONTH' } })).id;
    yearly = (await prisma.plan.create({ data: { applicationId: appId, slug: 'pro-yearly', name: 'Pro Yearly', kind: 'SUBSCRIPTION', interval: 'YEAR' } })).id;
    for (const planId of [monthly, yearly]) {
      prices[planId] = (await prisma.planPrice.create({ data: { applicationId: appId, planId, currency: 'USD', amount: 9900 } })).id;
    }
    sent = vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'sent' } as never);
  });

  afterEach(() => sent?.mockRestore());

  const sub = (planId: string, data: Record<string, unknown> = {}) =>
    prisma.subscription.create({
      data: { applicationId: appId, endUserId, planId, status: 'ACTIVE', provider: 'stripe', providerSubId: `sub_${Math.random()}`, currency: 'USD', unitAmount: 9900, planPriceId: prices[planId]!, ...data },
    });
  const mails = (key: string) => sent.mock.calls.map(([a]) => a as unknown as { eventKey: string; variables: Record<string, string> }).filter((a) => a.eventKey === key);

  it('a scheduled cancellation says when access ends; an immediate one says it has ended', async () => {
    const scheduled = await sub(monthly, { cancelAt: new Date('2027-01-03T00:00:00Z') });
    expect(await emailCancellation(scheduled.id)).toBe(true);
    expect(mails('billing_subscription_canceled')[0]!.variables).toMatchObject({
      planName: 'Pro',
      accessEnds: 'You keep access until January 3, 2027, and you will not be charged again.',
    });
    await prisma.subscription.update({ where: { id: scheduled.id }, data: { status: 'CANCELED' } });
    await emailCancellation(scheduled.id);
    expect(mails('billing_subscription_canceled')[1]!.variables.accessEnds).toBe('Your access has ended, and you will not be charged again.');
  });

  it('one refund is emailed once, whoever reports it first, and a later refund is emailed again', async () => {
    const s = await sub(monthly);
    const payment = await prisma.payment.create({
      data: { applicationId: appId, endUserId, subscriptionId: s.id, amount: 9900, currency: 'USD', status: 'SUCCEEDED', providerPaymentId: 'in_1' },
    });
    expect(await emailRefund(payment.id, { amount: 4000, currency: 'USD', total: 4000 })).toBe(true);
    expect(await emailRefund(payment.id, { amount: 4000, currency: 'USD', total: 4000 })).toBe(false);
    expect(await emailRefund(payment.id, { amount: 5900, currency: 'USD', total: 9900 })).toBe(true);
    expect(mails('billing_refund_issued').map((m) => m.variables.amount)).toEqual(['$40.00', '$59.00']);
  });

  it('a trial about to convert names the date and the charge', async () => {
    const s = await sub(monthly, { status: 'TRIALING', trialEndsAt: new Date('2027-02-01T00:00:00Z') });
    expect(await emailTrialEnding(s.id)).toBe(true);
    expect(mails('billing_trial_ending')[0]!.variables).toMatchObject({
      trialEndsOn: 'February 1, 2027',
      whatHappens: 'Your card will then be charged $99.00 and your plan continues. To stop that, cancel before then.',
    });
  });

  it('a yearly plan is reminded once per renewal date, a week out; monthly and cancelling plans are not', async () => {
    const soon = new Date(Date.now() + 5 * DAY);
    const due = await sub(yearly, { currentPeriodEnd: soon });
    await sub(monthly, { currentPeriodEnd: soon });
    const other = await prisma.endUser.create({ data: { applicationId: appId, email: `other-${Math.random()}@example.com` } });
    await prisma.subscription.create({
      data: { applicationId: appId, endUserId: other.id, planId: yearly, status: 'ACTIVE', provider: 'stripe', providerSubId: 'sub_c', currentPeriodEnd: soon, cancelAt: soon, currency: 'USD', unitAmount: 9900, planPriceId: prices[yearly]! },
    });
    expect(await processYearlyRenewalReminders()).toBe(1);
    expect(await processYearlyRenewalReminders()).toBe(0);
    expect(mails('billing_renewal_reminder')).toHaveLength(1);
    expect(mails('billing_renewal_reminder')[0]!.variables).toMatchObject({ planName: 'Pro Yearly', amount: '$99.00' });

    await prisma.subscription.update({ where: { id: due.id }, data: { currentPeriodEnd: new Date(soon.getTime() + 365 * DAY) } });
    expect(await processYearlyRenewalReminders()).toBe(0);
  });

  it('every one of the four has default text that uses only its declared variables', () => {
    for (const key of ['billing_trial_ending', 'billing_subscription_canceled', 'billing_refund_issued', 'billing_renewal_reminder'] as const) {
      const tpl = defaultTemplate(key, brandFromApplication({ name: 'Pixel Forge', portalBranding: {} }));
      const used = new Set([...`${tpl.subject} ${tpl.html}`.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!));
      for (const name of used) expect(EMAIL_EVENTS[key].variables as readonly string[], `${key}: ${name}`).toContain(name);
    }
  });
});
