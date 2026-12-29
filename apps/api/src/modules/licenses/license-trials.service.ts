/**
 * Free trials of a licence plan on one machine, with no account and no card.
 *
 * A trial is its own row, never a `License`: it holds no seat, issues no key
 * and is in no sales figure. The machine gets a licence file whose policy is
 * `trial` and whose lease is the trial itself, so the app needs the network
 * once, to start it.
 *
 * The fingerprint comes from a machine its user controls, so this keeps honest
 * people to one trial each and the daily caps bound the rest.
 */

import { createHmac } from 'node:crypto';
import { isIPv6 } from 'node:net';
import type { Application, LicenseTrial, Plan, Prisma } from '@prisma/client';
import { env } from '../../config/env.js';
import { RekeyError } from '../../lib/error.js';
import { maskIp } from '../../lib/ip-mask.js';
import { hostedPortalUrl } from '../../lib/portal-origins.js';
import { prisma } from '../../lib/prisma.js';
import { plansService } from '../plans/plans.service.js';
import { isDeviceBlocked, issueTrialFile } from './license-file.service.js';
import type { LicenseFile } from '../../lib/license-file.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const NEW_TRIALS_PER_ADDRESS_A_DAY = 5;
export const NEW_TRIALS_PER_APPLICATION_A_DAY = 5000;

type TrialWithPlan = LicenseTrial & { plan: Plan };

export interface StartTrialInput {
  application: Application;
  planSlug: string;
  fingerprint: string;
  label?: string | undefined;
  /** The caller's address, or null when it cannot be tied to one person. */
  clientIp: string | null;
}

export interface StartedTrial {
  trial: { planSlug: string; startedAt: string; expiresAt: string };
  licenseFile: LicenseFile;
}

/** An IPv6 customer holds a whole network, so its network is what counts as one address. */
function addressHash(applicationId: string, ip: string): string {
  const plain = ip.replace(/^::ffff:(?=\d+\.)/i, '');
  const address = isIPv6(plain) ? maskIp(plain) : plain;
  return createHmac('sha256', env.JWT_SECRET).update(`license-trial:${applicationId}:${address}`).digest('hex');
}

function findTrial(db: Prisma.TransactionClient, applicationId: string, fingerprint: string): Promise<TrialWithPlan | null> {
  return db.licenseTrial.findUnique({
    where: { applicationId_fingerprint: { applicationId, fingerprint } },
    include: { plan: true },
  });
}

function assertOffersTrial(plan: Plan): number {
  if (plan.active && plan.kind === 'LICENSE' && plan.licenseTrialDays) return plan.licenseTrialDays;
  throw new RekeyError({
    statusCode: 400,
    code: 'LICENSE_TRIAL_NOT_OFFERED',
    message: `Plan "${plan.slug}" has no free trial without an account.`,
    fix: 'Send the slug of an active licence plan that has one. The operator sets it on a LICENSE plan with `licenseTrialDays`, or in the panel under Products and pricing.',
  });
}

function trialEnded(application: Application, trial: TrialWithPlan): RekeyError {
  const portal = trial.plan.active ? hostedPortalUrl(application) : null;
  const buyUrl = portal ? `${portal}/plans/${encodeURIComponent(trial.plan.slug)}` : null;
  return new RekeyError({
    statusCode: 403,
    code: 'LICENSE_TRIAL_ENDED',
    message: `The free trial on this machine ended on ${trial.expiresAt.toISOString().slice(0, 10)}.`,
    fix: buyUrl
      ? `A machine gets one trial per product. Offer the customer the plan at ${buyUrl}, then activate the key they get.`
      : 'A machine gets one trial per product. Offer the customer a way to buy, then activate the key they get.',
    details: { endedAt: trial.expiresAt.toISOString(), planSlug: trial.plan.slug, buyUrl },
  });
}

async function assertUnderDailyCap(
  tx: Prisma.TransactionClient,
  where: Prisma.LicenseTrialWhereInput,
  cap: number,
  who: string,
  now: Date,
): Promise<void> {
  const recent = { ...where, startedAt: { gt: new Date(now.getTime() - DAY_MS) } };
  if ((await tx.licenseTrial.count({ where: recent })) < cap) return;
  const oldest = await tx.licenseTrial.findFirst({ where: recent, orderBy: { startedAt: 'asc' }, select: { startedAt: true } });
  const freesAt = (oldest?.startedAt ?? now).getTime() + DAY_MS;
  throw new RekeyError({
    statusCode: 429,
    code: 'LICENSE_TRIAL_LIMIT_REACHED',
    message: `${who} has started ${cap} trials in the last 24 hours, which is the most allowed.`,
    fix: 'Try again after the Retry-After time. Machines that already started a trial are not affected.',
    retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now.getTime()) / 1000)),
  });
}

async function createTrial(input: StartTrialInput, plan: Plan, days: number, now: Date): Promise<TrialWithPlan> {
  const applicationId = input.application.id;
  const ipHash = input.clientIp === null ? null : addressHash(applicationId, input.clientIp);
  return prisma.$transaction(async (tx) => {
    // One new trial at a time per Application, so a burst cannot pass a cap
    // together or start two trials for one machine.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`license-trial:${applicationId}`}, 0))`;
    const started = await findTrial(tx, applicationId, input.fingerprint);
    if (started) return started;
    if (ipHash !== null) {
      await assertUnderDailyCap(tx, { applicationId, ipHash }, NEW_TRIALS_PER_ADDRESS_A_DAY, 'This network address', now);
    }
    await assertUnderDailyCap(tx, { applicationId }, NEW_TRIALS_PER_APPLICATION_A_DAY, 'This product', now);
    return tx.licenseTrial.create({
      data: {
        applicationId,
        planId: plan.id,
        fingerprint: input.fingerprint,
        label: input.label ?? null,
        ipHash,
        startedAt: now,
        expiresAt: new Date(now.getTime() + days * DAY_MS),
      },
      include: { plan: true },
    });
  });
}

/**
 * Start this machine's trial, or hand back the one it already has with the
 * same end date, whichever plan is asked for. Once it has ended this refuses
 * for good with `LICENSE_TRIAL_ENDED`.
 *
 * @example
 * const { trial, licenseFile } = await startLicenseTrial({ application, planSlug: 'pro', fingerprint, clientIp });
 */
export async function startLicenseTrial(input: StartTrialInput, now: Date = new Date()): Promise<StartedTrial> {
  const { application, fingerprint } = input;
  if (await isDeviceBlocked(application.id, fingerprint)) {
    throw new RekeyError({
      statusCode: 403,
      code: 'DEVICE_BLOCKED',
      message: 'This machine has been blocked from the product.',
      fix: 'Ask the customer to contact support. An operator can unblock the machine in the panel.',
    });
  }
  let trial = await findTrial(prisma, application.id, fingerprint);
  if (!trial) {
    const plan = await plansService.getBySlug(application.id, input.planSlug);
    trial = await createTrial(input, plan, assertOffersTrial(plan), now);
  }
  if (trial.expiresAt <= now) throw trialEnded(application, trial);
  return {
    trial: {
      planSlug: trial.plan.slug,
      startedAt: trial.startedAt.toISOString(),
      expiresAt: trial.expiresAt.toISOString(),
    },
    licenseFile: await issueTrialFile(trial, now, application),
  };
}

/**
 * An Application's machine trials, newest first.
 *
 * @example
 * const { items, total } = await listLicenseTrials(applicationId, { take: 20, skip: 0 });
 */
export async function listLicenseTrials(
  applicationId: string,
  page: { take: number; skip: number },
): Promise<{
  items: Array<{ id: string; planSlug: string; machineFingerprint: string; label: string | null; startedAt: Date; expiresAt: Date }>;
  total: number;
}> {
  const where = { applicationId };
  const [rows, total] = await Promise.all([
    prisma.licenseTrial.findMany({
      where,
      include: { plan: { select: { slug: true } } },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      ...page,
    }),
    prisma.licenseTrial.count({ where }),
  ]);
  return {
    total,
    items: rows.map((r) => ({
      id: r.id,
      planSlug: r.plan.slug,
      machineFingerprint: r.fingerprint,
      label: r.label,
      startedAt: r.startedAt,
      expiresAt: r.expiresAt,
    })),
  };
}
