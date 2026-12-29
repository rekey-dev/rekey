/**
 * An Application's subscriptions as its operator works through them: who
 * renews soon, whose trial is ending, who is leaving, who has not paid.
 */

import type { PlanKind, Prisma, SubscriptionStatus } from '@prisma/client';
import { ENTITLING_SUBSCRIPTION_STATUSES } from '@rekey.dev/shared-types';
import { prisma } from '../../lib/prisma.js';
import { subscriptionOwnPrice } from '../billing/subscription-price.js';
import { csvCell } from '../contacts/list-reads.service.js';

export const SUBSCRIPTION_VIEWS = ['live', 'renewing', 'trial_ending', 'cancelling', 'past_due', 'ended'] as const;
export type SubscriptionView = (typeof SUBSCRIPTION_VIEWS)[number];

export const SUBSCRIPTION_STATUSES = ['PENDING', 'ACTIVE', 'TRIALING', 'PAST_DUE', 'CANCELED', 'EXPIRED'] as const;

export const NEXT_EVENTS = ['renews', 'ends', 'trial_ends', 'access_ends', 'ended'] as const;
export type NextEvent = (typeof NEXT_EVENTS)[number];

export interface SubscriptionFilter {
  status?: SubscriptionStatus | undefined;
  planId?: string | undefined;
  view?: SubscriptionView | undefined;
}

export const RENEWING_WITHIN_DAYS = 30;
export const TRIAL_ENDING_WITHIN_DAYS = 7;

const DAY_MS = 86_400_000;
const EXPORT_BATCH = 1_000;
const RENEWING_PLAN_KINDS: PlanKind[] = ['SUBSCRIPTION', 'USAGE'];
const LIVE_STATUSES: SubscriptionStatus[] = [...ENTITLING_SUBSCRIPTION_STATUSES];

/**
 * A row keeps its live status after its end date passes until something reads
 * it, so the dates decide as well. `currentPeriodEnd` is an end only where no
 * provider will renew the row; elsewhere it is a renewal that may be late.
 */
function notRunOut(now: Date): Prisma.SubscriptionWhereInput[] {
  return [
    { OR: [{ cancelAt: null }, { cancelAt: { gt: now } }] },
    { OR: [{ accessEndsAt: null }, { accessEndsAt: { gt: now } }] },
    { OR: [{ providerSubId: { not: null } }, { currentPeriodEnd: null }, { currentPeriodEnd: { gt: now } }] },
  ];
}

function viewWhere(view: SubscriptionView, now: Date): Prisma.SubscriptionWhereInput {
  const live: Prisma.SubscriptionWhereInput = { status: { in: LIVE_STATUSES }, AND: notRunOut(now) };
  switch (view) {
    case 'live':
      return live;
    case 'renewing':
      return {
        ...live,
        status: 'ACTIVE',
        cancelAt: null,
        providerSubId: { not: null },
        plan: { kind: { in: RENEWING_PLAN_KINDS } },
        currentPeriodEnd: { gte: now, lte: new Date(now.getTime() + RENEWING_WITHIN_DAYS * DAY_MS) },
      };
    case 'trial_ending':
      return {
        ...live,
        status: 'TRIALING',
        trialEndsAt: { gte: now, lte: new Date(now.getTime() + TRIAL_ENDING_WITHIN_DAYS * DAY_MS) },
      };
    case 'cancelling':
      return { ...live, cancelAt: { gt: now } };
    case 'past_due':
      return { ...live, status: 'PAST_DUE' };
    case 'ended':
      return {
        OR: [
          { status: { in: ['CANCELED', 'EXPIRED'] } },
          {
            status: { in: LIVE_STATUSES },
            OR: [
              { cancelAt: { lte: now } },
              { accessEndsAt: { lte: now } },
              { providerSubId: null, currentPeriodEnd: { lte: now } },
            ],
          },
        ],
      };
  }
}

function filterWhere(applicationId: string, filter: SubscriptionFilter, now: Date): Prisma.SubscriptionWhereInput {
  return {
    applicationId,
    AND: [
      ...(filter.status ? [{ status: filter.status }] : []),
      ...(filter.planId ? [{ planId: filter.planId }] : []),
      ...(filter.view ? [viewWhere(filter.view, now)] : []),
    ],
  };
}

function viewOrder(view: SubscriptionView | undefined): Prisma.SubscriptionOrderByWithRelationInput {
  if (view === 'renewing') return { currentPeriodEnd: 'asc' };
  if (view === 'trial_ending') return { trialEndsAt: 'asc' };
  if (view === 'cancelling') return { cancelAt: 'asc' };
  return { createdAt: 'desc' };
}

const SELECT = {
  id: true,
  status: true,
  provider: true,
  providerSubId: true,
  currency: true,
  unitAmount: true,
  currentPeriodEnd: true,
  trialEndsAt: true,
  cancelAt: true,
  canceledAt: true,
  accessEndsAt: true,
  pastDueAccessEndsAt: true,
  createdAt: true,
  endUser: { select: { id: true, email: true } },
  plan: { select: { id: true, slug: true, name: true, kind: true, interval: true } },
} satisfies Prisma.SubscriptionSelect;

type Row = Prisma.SubscriptionGetPayload<{ select: typeof SELECT }>;

/** What happens to a subscription next, and when. Null for one with nothing scheduled. */
function nextEventOf(row: Row, now: Date): { event: NextEvent; at: Date | null } | null {
  const ends = [row.cancelAt, row.accessEndsAt, row.providerSubId === null ? row.currentPeriodEnd : null].filter(
    (d): d is Date => d !== null && d <= now,
  );
  if (row.status === 'CANCELED' || row.status === 'EXPIRED') {
    return { event: 'ended', at: row.canceledAt ?? row.cancelAt ?? row.currentPeriodEnd };
  }
  if (row.status === 'PENDING') return null;
  if (ends.length > 0) return { event: 'ended', at: new Date(Math.min(...ends.map((d) => d.getTime()))) };
  if (row.cancelAt !== null) return { event: 'ends', at: row.cancelAt };
  if (row.status === 'TRIALING') return row.trialEndsAt === null ? null : { event: 'trial_ends', at: row.trialEndsAt };
  if (row.status === 'PAST_DUE') {
    return row.pastDueAccessEndsAt === null ? null : { event: 'access_ends', at: row.pastDueAccessEndsAt };
  }
  if (row.currentPeriodEnd === null) return null;
  if (row.providerSubId === null) return { event: 'ends', at: row.currentPeriodEnd };
  return RENEWING_PLAN_KINDS.includes(row.plan.kind) ? { event: 'renews', at: row.currentPeriodEnd } : null;
}

const iso = (date: Date | null): string | null => date?.toISOString() ?? null;

function toDto(row: Row, now: Date) {
  const next = nextEventOf(row, now);
  return {
    id: row.id,
    endUserId: row.endUser.id,
    endUserEmail: row.endUser.email,
    plan: row.plan,
    status: row.status,
    price: subscriptionOwnPrice(row),
    provider: row.provider,
    nextEvent: next?.event ?? null,
    nextEventAt: iso(next?.at ?? null),
    currentPeriodEnd: iso(row.currentPeriodEnd),
    trialEndsAt: iso(row.trialEndsAt),
    cancelAt: iso(row.cancelAt),
    canceledAt: iso(row.canceledAt),
    createdAt: row.createdAt.toISOString(),
  };
}

export type OperatorSubscription = ReturnType<typeof toDto>;

/**
 * One page of an Application's subscriptions. The dated views come soonest
 * first; everything else newest first.
 *
 * @example
 *   const { items, total } = await listApplicationSubscriptions(application.id, { view: 'renewing' }, { take: 25, skip: 0 });
 */
export async function listApplicationSubscriptions(
  applicationId: string,
  filter: SubscriptionFilter,
  page: { take: number; skip: number },
  now: Date = new Date(),
): Promise<{ items: OperatorSubscription[]; total: number }> {
  const where = filterWhere(applicationId, filter, now);
  const [rows, total] = await Promise.all([
    prisma.subscription.findMany({
      where,
      select: SELECT,
      orderBy: [viewOrder(filter.view), { id: 'desc' }],
      ...page,
    }),
    prisma.subscription.count({ where }),
  ]);
  return { items: rows.map((row) => toDto(row, now)), total };
}

export const SUBSCRIPTION_CSV_COLUMNS = [
  'id',
  'createdAt',
  'customerEmail',
  'plan',
  'status',
  'currency',
  'amount',
  'nextEvent',
  'nextEventAt',
  'currentPeriodEnd',
  'trialEndsAt',
  'cancelAt',
  'canceledAt',
  'provider',
  'providerSubscriptionId',
] as const;

/**
 * Subscriptions oldest first, read in batches. `amount` is in the currency's
 * smallest unit, and empty with `currency` for one with no price of its own.
 *
 * @example
 *   const { csv, count } = await exportSubscriptionsCsv(application.id, { view: 'cancelling' });
 */
export async function exportSubscriptionsCsv(
  applicationId: string,
  filter: SubscriptionFilter = {},
  now: Date = new Date(),
): Promise<{ csv: string; count: number }> {
  const where = filterWhere(applicationId, filter, now);
  const lines: string[] = [SUBSCRIPTION_CSV_COLUMNS.join(',')];
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.subscription.findMany({
      where,
      select: SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: EXPORT_BATCH,
      ...(cursor !== undefined && { cursor: { id: cursor }, skip: 1 }),
    });
    for (const row of batch) {
      const s = toDto(row, now);
      const cells: Record<(typeof SUBSCRIPTION_CSV_COLUMNS)[number], unknown> = {
        id: s.id,
        createdAt: s.createdAt,
        customerEmail: s.endUserEmail,
        plan: s.plan.slug,
        status: s.status,
        currency: s.price?.currency.toUpperCase(),
        amount: s.price?.amount,
        nextEvent: s.nextEvent,
        nextEventAt: s.nextEventAt,
        currentPeriodEnd: s.currentPeriodEnd,
        trialEndsAt: s.trialEndsAt,
        cancelAt: s.cancelAt,
        canceledAt: s.canceledAt,
        provider: s.provider,
        providerSubscriptionId: row.providerSubId,
      };
      lines.push(SUBSCRIPTION_CSV_COLUMNS.map((c) => csvCell(cells[c])).join(','));
    }
    if (batch.length < EXPORT_BATCH) break;
    cursor = batch.at(-1)!.id;
  }
  return { csv: `${lines.join('\r\n')}\r\n`, count: lines.length - 1 };
}
