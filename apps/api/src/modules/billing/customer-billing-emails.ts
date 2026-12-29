/**
 * The four emails a paying customer is owed about their own money: a trial
 * about to convert, a cancellation they asked for, a refund, and a yearly
 * renewal a week out. Each is an ordinary product email: the seller can edit
 * it or switch it off under Email, and nothing here blocks the change it
 * reports.
 */

import type { FastifyBaseLogger } from 'fastify';
import { formatMoney } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { hostedPortalUrl } from '../../lib/portal-origins.js';
import { applicationEmailScope, mayMailUnattended } from '../email/auth-email-caps.js';
import { emailService } from '../email/email.service.js';
import type { EmailEventKey } from '../email/events.js';

/** How far ahead of a yearly renewal the reminder is sent. */
export const RENEWAL_REMINDER_LEAD_DAYS = 7;

const DAY_MS = 86_400_000;

const plainDate = (d: Date): string =>
  d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

async function subscriptionFacts(subscriptionId: string) {
  return prisma.subscription.findUnique({
    where: { id: subscriptionId },
    include: {
      application: true,
      endUser: { select: { email: true } },
      plan: { select: { name: true, interval: true } },
      planPrice: { select: { amount: true, currency: true } },
    },
  });
}

type Facts = NonNullable<Awaited<ReturnType<typeof subscriptionFacts>>>;

function priceOf(sub: Facts): string {
  const amount = sub.unitAmount ?? sub.planPrice?.amount ?? null;
  const currency = sub.currency ?? sub.planPrice?.currency ?? null;
  return amount === null || currency === null ? '' : formatMoney(amount, currency);
}

async function send(
  sub: Facts,
  eventKey: EmailEventKey,
  variables: Record<string, string>,
  log?: FastifyBaseLogger,
): Promise<boolean> {
  const to = sub.endUser.email;
  try {
    if (!(await mayMailUnattended(applicationEmailScope(sub.application), to))) return false;
    const outcome = await emailService.dispatch({
      application: sub.application,
      eventKey,
      to,
      variables: { userEmail: to, planName: sub.plan.name, portalUrl: hostedPortalUrl(sub.application) ?? '', ...variables } as never,
    });
    return outcome.kind === 'sent';
  } catch (err) {
    log?.warn({ err, subscriptionId: sub.id, eventKey }, 'customer billing email not sent');
    return false;
  }
}

/**
 * Tell a customer their plan was cancelled and when access ends. Call after
 * the cancellation has committed; never throws.
 *
 * @example
 * await emailCancellation(sub.id, request.log);
 */
export async function emailCancellation(subscriptionId: string, log?: FastifyBaseLogger): Promise<boolean> {
  const sub = await subscriptionFacts(subscriptionId).catch(() => null);
  if (!sub) return false;
  const ends = sub.status === 'CANCELED' ? null : sub.cancelAt;
  return send(
    sub,
    'billing_subscription_canceled',
    {
      accessEnds: ends ? `You keep access until ${plainDate(ends)}, and you will not be charged again.` : 'Your access has ended, and you will not be charged again.',
    },
    log,
  );
}

/**
 * Tell a customer a refund is on its way. Call after the refund has
 * committed, and not for a chargeback; never throws. `total` is the payment's
 * refunded total after this refund: the operator's request and the provider's
 * webhook both report the same refund, and only the first to claim that total
 * sends.
 *
 * @example
 * await emailRefund(payment.id, { amount: 1900, currency: 'USD', total: 1900 }, request.log);
 */
export async function emailRefund(
  paymentId: string,
  refund: { amount: number; currency: string; total: number },
  log?: FastifyBaseLogger,
): Promise<boolean> {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { subscriptionId: true } }).catch(() => null);
  if (!payment?.subscriptionId) return false;
  const claimed = await prisma.$executeRaw`UPDATE payments
         SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
           || jsonb_build_object('refundEmailedTotal', ${refund.total}::int)
       WHERE id = ${paymentId}
         AND COALESCE((metadata ->> 'refundEmailedTotal')::int, 0) < ${refund.total}`.catch(() => 0);
  if (claimed !== 1) return false;
  const sub = await subscriptionFacts(payment.subscriptionId).catch(() => null);
  if (!sub) return false;
  return send(sub, 'billing_refund_issued', { amount: formatMoney(refund.amount, refund.currency) }, log);
}

/**
 * Tell a customer their trial is about to end and what it will cost. Call
 * after the trial-ending claim has committed; never throws.
 *
 * @example
 * await emailTrialEnding(sub.id, app.log);
 */
export async function emailTrialEnding(subscriptionId: string, log?: FastifyBaseLogger): Promise<boolean> {
  const sub = await subscriptionFacts(subscriptionId).catch(() => null);
  if (!sub?.trialEndsAt || sub.status !== 'TRIALING') return false;
  const price = priceOf(sub);
  const willCharge = sub.cancelAt === null && sub.provider !== null;
  return send(
    sub,
    'billing_trial_ending',
    {
      trialEndsOn: plainDate(sub.trialEndsAt),
      whatHappens: willCharge
        ? `Your card will then be charged${price ? ` ${price}` : ''} and your plan continues. To stop that, cancel before then.`
        : 'Your access ends then unless you choose a plan.',
    },
    log,
  );
}

/**
 * Remind every customer on a yearly plan whose renewal is within the lead
 * time, once per renewal date. Returns how many were reminded. Registered on
 * an interval in app.ts; safe to run on several replicas.
 *
 * @example
 * await processYearlyRenewalReminders(100, app.log);
 */
export async function processYearlyRenewalReminders(limit = 100, log?: FastifyBaseLogger): Promise<number> {
  const now = new Date();
  const horizon = new Date(now.getTime() + RENEWAL_REMINDER_LEAD_DAYS * DAY_MS);
  const due = await prisma.$queryRaw<Array<{ id: string; renewsAt: Date }>>`
    SELECT s.id, s.current_period_end AS "renewsAt"
      FROM subscriptions s
      JOIN plans p ON p.id = s.plan_id
     WHERE s.status = 'ACTIVE'
       AND s.cancel_at IS NULL
       AND s.provider IS NOT NULL
       AND p.kind = 'SUBSCRIPTION'
       AND p.interval = 'YEAR'
       AND s.current_period_end > ${now}
       AND s.current_period_end <= ${horizon}
       AND COALESCE(s.metadata ->> 'renewalReminderFor', '') <> to_char(s.current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD')
     ORDER BY s.current_period_end
     LIMIT ${limit}`;
  let reminded = 0;
  for (const row of due) {
    const day = row.renewsAt.toISOString().slice(0, 10);
    const claimed = await prisma.$executeRaw`UPDATE subscriptions
         SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
           || jsonb_build_object('renewalReminderFor', ${day}::text)
       WHERE id = ${row.id}
         AND status = 'ACTIVE'
         AND cancel_at IS NULL
         AND COALESCE(metadata ->> 'renewalReminderFor', '') <> ${day}`;
    if (claimed !== 1) continue;
    const sub = await subscriptionFacts(row.id).catch(() => null);
    if (!sub) continue;
    const price = priceOf(sub);
    if (await send(sub, 'billing_renewal_reminder', { renewsOn: plainDate(row.renewsAt), amount: price || 'the price of your plan' }, log)) {
      reminded += 1;
    }
  }
  return reminded;
}
