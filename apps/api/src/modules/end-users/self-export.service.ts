import { prisma } from '../../lib/prisma.js';
import { rateLimitedAfter } from '../../lib/rate-limit.js';
import { subscriptionOwnPrice } from '../billing/subscription-price.js';

export const SELF_EXPORTS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export const SELF_EXPORT_EVENT = 'end_user.data_exported';

const SESSIONS_CAP = 1000;
const DEVICES_CAP = 1000;
const ROWS_CAP = 5000;

const iso = (date: Date | null): string | null => date?.toISOString() ?? null;

/**
 * Refuse with 429 once this person has downloaded their data five times within
 * the hour. Counted from the security log, which holds one event a download,
 * so the limit is the same on every API instance.
 */
export async function assertSelfExportAllowed(applicationId: string, endUserId: string): Promise<void> {
  const now = Date.now();
  const recent = await prisma.securityEvent.findMany({
    where: {
      applicationId,
      subjectEndUserId: endUserId,
      type: SELF_EXPORT_EVENT,
      actorType: 'end_user',
      createdAt: { gt: new Date(now - HOUR_MS) },
    },
    orderBy: { createdAt: 'desc' },
    take: SELF_EXPORTS_PER_HOUR,
    select: { createdAt: true },
  });
  const oldest = recent[SELF_EXPORTS_PER_HOUR - 1];
  if (oldest) throw rateLimitedAfter(oldest.createdAt.getTime() + HOUR_MS - now, SELF_EXPORTS_PER_HOUR);
}

/**
 * What an end user may download about themselves. Every select is an explicit
 * list: no password hash, token hash, licence key, two-factor secret or
 * passkey key, and nothing written for the operator's eyes only (the
 * `metadata` of a subscription, payment or licence).
 */
export async function buildSelfExport(applicationId: string, endUserId: string) {
  const mine = { applicationId, endUserId };
  const [account, sessions, devices, licenses, subscriptions, payments, memberships] = await Promise.all([
    prisma.endUser.findUniqueOrThrow({
      where: { id: endUserId },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        role: true,
        metadata: true,
        profile: true,
        lastSignedInAt: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.refreshToken.findMany({
      where: { endUserId },
      select: {
        id: true,
        userAgent: true,
        ip: true,
        clientPlatform: true,
        clientOs: true,
        clientBrowser: true,
        clientAppVersion: true,
        country: true,
        createdAt: true,
        expiresAt: true,
        revokedAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: SESSIONS_CAP,
    }),
    prisma.device.findMany({
      where: mine,
      select: {
        id: true,
        fingerprint: true,
        label: true,
        status: true,
        firstSeenAt: true,
        lastSeenAt: true,
        lastSeenIp: true,
        releasedAt: true,
      },
      orderBy: { firstSeenAt: 'desc' },
      take: DEVICES_CAP,
    }),
    prisma.license.findMany({
      where: mine,
      select: {
        id: true,
        kind: true,
        status: true,
        keyPrefix: true,
        seatsAllowed: true,
        expiresAt: true,
        revokedAt: true,
        createdAt: true,
        plan: { select: { slug: true, name: true } },
        activations: {
          select: {
            id: true,
            machineFingerprint: true,
            label: true,
            appVersion: true,
            os: true,
            firstSeenAt: true,
            lastSeenAt: true,
            releasedAt: true,
          },
          orderBy: { firstSeenAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: ROWS_CAP,
    }),
    prisma.subscription.findMany({
      where: mine,
      select: {
        id: true,
        status: true,
        provider: true,
        currentPeriodEnd: true,
        cancelAt: true,
        canceledAt: true,
        createdAt: true,
        currency: true,
        unitAmount: true,
        plan: { select: { slug: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: ROWS_CAP,
    }),
    prisma.payment.findMany({
      where: mine,
      select: {
        id: true,
        subscriptionId: true,
        amount: true,
        currency: true,
        status: true,
        description: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: ROWS_CAP,
    }),
    prisma.organizationMembership.findMany({
      where: { endUserId, organization: { applicationId } },
      select: { role: true, createdAt: true, organization: { select: { id: true, name: true, slug: true } } },
      orderBy: { createdAt: 'desc' },
      take: ROWS_CAP,
    }),
  ]);

  return {
    exportVersion: 1,
    exportedAt: new Date().toISOString(),
    notes: [
      'Amounts are whole numbers in the smallest unit of their currency, such as cents.',
      `Newest first, at most ${SESSIONS_CAP} sessions, ${DEVICES_CAP} devices and ${ROWS_CAP} of everything else.`,
      'Passwords, sign-in tokens and full licence keys are never included.',
    ],
    account: {
      ...account,
      lastSignedInAt: iso(account.lastSignedInAt),
      createdAt: account.createdAt.toISOString(),
      updatedAt: account.updatedAt.toISOString(),
    },
    sessions: sessions.map((s) => ({
      ...s,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      revokedAt: iso(s.revokedAt),
    })),
    devices: devices.map((d) => ({
      ...d,
      firstSeenAt: d.firstSeenAt.toISOString(),
      lastSeenAt: d.lastSeenAt.toISOString(),
      releasedAt: iso(d.releasedAt),
    })),
    licenses: licenses.map((l) => ({
      ...l,
      expiresAt: iso(l.expiresAt),
      revokedAt: iso(l.revokedAt),
      createdAt: l.createdAt.toISOString(),
      activations: l.activations.map((a) => ({
        ...a,
        firstSeenAt: a.firstSeenAt.toISOString(),
        lastSeenAt: a.lastSeenAt.toISOString(),
        releasedAt: iso(a.releasedAt),
      })),
    })),
    subscriptions: subscriptions.map(({ currency, unitAmount, ...s }) => ({
      ...s,
      price: subscriptionOwnPrice({ currency, unitAmount }),
      currentPeriodEnd: iso(s.currentPeriodEnd),
      cancelAt: iso(s.cancelAt),
      canceledAt: iso(s.canceledAt),
      createdAt: s.createdAt.toISOString(),
    })),
    payments: payments.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
    organizations: memberships.map((m) => ({ ...m.organization, role: m.role, joinedAt: m.createdAt.toISOString() })),
  };
}
