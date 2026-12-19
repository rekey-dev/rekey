/**
 * Issuing offline licence files: at activation (a successful verify) and on
 * refresh. A licence that is revoked, expired, suspended or no longer holds a
 * seat on the machine, or a machine an operator blocked, gets no new file, so
 * the lease is the longest a device keeps working after it loses the licence.
 */

import type { License } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { hashLicenseKey } from '../../lib/license-keys.js';
import { getActiveLicenseFileKeySet } from '../../lib/license-file-keys.js';
import { licenseFileTimestamp, signLicenseFile, type LicenseFile } from '../../lib/license-file.js';
import { entitlementsService } from '../billing/entitlements.service.js';
import { inactiveReason } from './license-seat-release.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const LICENSE_FILE_LEASE_DAYS = 14;
export const LICENSE_FILE_GRACE_DAYS = 7;
/** Licence policies do not exist yet; every file names this one until they do. */
const DEFAULT_POLICY = 'default';

export type LicenseRefreshResult =
  | { ok: true; licenseFile: LicenseFile }
  | {
      ok: false;
      reason:
        | 'unknown'
        | 'wrong_application'
        | 'revoked'
        | 'expired'
        | 'suspended'
        | 'not_activated'
        | 'device_blocked';
    };

function earliest(a: Date, b: Date | null): Date {
  return b !== null && b < a ? b : a;
}

/** An operator blocked this fingerprint in the application, under any end user. */
export async function isDeviceBlocked(applicationId: string, fingerprint: string): Promise<boolean> {
  const blocked = await prisma.device.findFirst({
    where: { applicationId, fingerprint, status: 'BLOCKED' },
    select: { id: true },
  });
  return blocked !== null;
}

/**
 * Sign a file binding `license` to one machine, valid for the lease and never
 * past the licence's own expiry.
 *
 * @example
 * const file = await issueLicenseFile(license, 'machine-1');
 */
export async function issueLicenseFile(
  license: Pick<License, 'id' | 'applicationId' | 'endUserId' | 'organizationId' | 'expiresAt'>,
  fingerprint: string,
  now: Date = new Date(),
): Promise<LicenseFile> {
  const { features } = license.organizationId
    ? await entitlementsService.resolveGrants(license.applicationId, '', { organizationId: license.organizationId })
    : await entitlementsService.resolveGrants(license.applicationId, license.endUserId);
  const leaseUntil = earliest(new Date(now.getTime() + LICENSE_FILE_LEASE_DAYS * DAY_MS), license.expiresAt);
  const graceUntil = earliest(new Date(leaseUntil.getTime() + LICENSE_FILE_GRACE_DAYS * DAY_MS), license.expiresAt);
  return signLicenseFile(
    {
      licenseId: license.id,
      applicationId: license.applicationId,
      subject: license.organizationId ? `org:${license.organizationId}` : `user:${license.endUserId}`,
      fingerprint,
      policy: DEFAULT_POLICY,
      entitlements: features,
      issuedAt: licenseFileTimestamp(now),
      leaseUntil: licenseFileTimestamp(leaseUntil),
      graceUntil: licenseFileTimestamp(graceUntil),
      updatesUntil: null,
    },
    await getActiveLicenseFileKeySet(),
  );
}

/**
 * A new file for a machine that already holds a seat. Same refusals as verify,
 * plus `not_activated` when the machine never activated or gave its seat back,
 * and `device_blocked` when an operator blocked it. Unlike verify it never
 * takes a seat.
 */
export async function refreshLicenseFile(input: {
  applicationId: string;
  rawKey: string;
  machineFingerprint: string;
}): Promise<LicenseRefreshResult> {
  const license = await prisma.license.findUnique({ where: { keyHash: hashLicenseKey(input.rawKey) } });
  if (!license) return { ok: false, reason: 'unknown' };
  if (license.applicationId !== input.applicationId) return { ok: false, reason: 'wrong_application' };
  const inactive = inactiveReason(license);
  if (inactive) return { ok: false, reason: inactive };
  if (license.organizationId === null) {
    const holder = await prisma.endUser.findUnique({ where: { id: license.endUserId }, select: { bannedAt: true } });
    if (holder?.bannedAt) return { ok: false, reason: 'suspended' };
  }
  const seat = await prisma.licenseActivation.findFirst({
    where: { licenseId: license.id, machineFingerprint: input.machineFingerprint, releasedAt: null },
    select: { id: true },
  });
  if (!seat) return { ok: false, reason: 'not_activated' };
  if (await isDeviceBlocked(license.applicationId, input.machineFingerprint)) {
    return { ok: false, reason: 'device_blocked' };
  }
  await prisma.licenseActivation.update({ where: { id: seat.id }, data: { lastSeenAt: new Date() } });
  return { ok: true, licenseFile: await issueLicenseFile(license, input.machineFingerprint) };
}
