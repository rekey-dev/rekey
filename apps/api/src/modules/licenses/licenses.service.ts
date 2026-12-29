/**
 * Licenses, perpetual, timed, or seat-based keys for software products.
 *
 * Issuance is operator-driven (admin / API key from the customer's billing
 * webhook handler). Verification is end-user-facing: customer's software
 * calls POST /api/v1/licenses/verify with the raw key + a machine
 * fingerprint, and we either confirm + record the activation or refuse.
 *
 * Activation tracking:
 *   - PERPETUAL / TIMED:  one row per unique (license, machineFingerprint).
 *     Bounded by the holder's `max_devices` FEATURE entitlement when their
 *     plans grant one (the same cap that bounds their sessions, see
 *     modules/devices); uncapped otherwise, which is what every deployment
 *     had before the entitlement existed.
 *   - SEATS:              same shape, but verification refuses if
 *     `seatsAllowed` would be exceeded. `seatsAllowed` is what was bought and
 *     is not raised or lowered by `max_devices`.
 *
 * An activation with `releasedAt` set has given its seat back: it does not
 * count toward `seatsAllowed`, and a later verify from the same machine
 * reactivates the row in place rather than inserting a second one. Rows also
 * carry `applicationId` (denormalised from the license) so app-scoped
 * listings and erasure can address them without a join.
 */

import { randomBytes } from 'node:crypto';
import type { Application, EndUser, License, LicenseActivation, LicenseKind, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { generateLicenseKey, hashLicenseKey } from '../../lib/license-keys.js';
import { decryptJson, encryptJson } from '../../lib/secrets.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import { devicesService } from '../devices/devices.service.js';
import { reportedAppDetails, type AppDetails } from './app-details.js';
import { inactiveReason, releaseSeat } from './license-seat-release.js';
import { subscriptionLapsed } from './licence-ends-with-subscription.js';

/** The metadata key a licence revoked by a refund carries: the refunded payment's id. */
const REFUNDED_PAYMENT_KEY = 'revokedForRefundOf';

function metadataObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * The payment whose refund revoked this licence, or null when no refund did.
 *
 * @example
 * refundedPaymentOf(licence); // 'pay_1'
 */
export function refundedPaymentOf(license: Pick<License, 'metadata' | 'revokedAt'>): string | null {
  if (license.revokedAt === null) return null;
  const id = metadataObject(license.metadata)[REFUNDED_PAYMENT_KEY];
  return typeof id === 'string' ? id : null;
}

export type PublicLicense = Omit<License, 'keyHash'>;

export interface RotateKeyResult {
  license: PublicLicense;
  /** Freshly minted raw key. Show ONCE, only the hash is stored. */
  rawKey: string;
  /**
   * Activations invalidated by the rotation. Rotating discards the previous
   * key's hash, so any machine activated under the OLD key must re-verify with
   * the new one. For org-pooled licenses provisioned by a subscription this is
   * normally 0 (the original key was never delivered), but we surface it so the
   * operator can warn the team when a key was already in circulation.
   */
  activationsReset: number;
}

function assertIssuable(input: Pick<IssueInput, 'kind' | 'expiresAt' | 'seatsAllowed'>): void {
  if (input.kind === 'TIMED' && !input.expiresAt) {
    throw new RekeyError({
      statusCode: 400,
      code: 'LICENSE_EXPIRES_AT_REQUIRED',
      message: 'TIMED licenses must include `expiresAt`.',
      fix: 'Pass an ISO-8601 future date, or use kind=PERPETUAL.',
    });
  }
  if (input.kind === 'SEATS' && (!input.seatsAllowed || input.seatsAllowed < 1)) {
    throw new RekeyError({
      statusCode: 400,
      code: 'LICENSE_SEATS_REQUIRED',
      message: 'SEATS licenses must include `seatsAllowed >= 1`.',
      fix: 'Pass `seatsAllowed`, or use kind=PERPETUAL / TIMED.',
    });
  }
}

function redactLicense(l: License): PublicLicense {
  const { keyHash, ...rest } = l;
  return rest;
}

/**
 * A licence as its holder sees it. Picked field by field rather than spread,
 * so a column added to `License` later does not reach end-users by default:
 * `keyHash` is a credential verifier and `metadata` is the operator's notes.
 */
export type EndUserLicense = Pick<
  License,
  | 'id'
  | 'applicationId'
  | 'endUserId'
  | 'organizationId'
  | 'planId'
  | 'kind'
  | 'status'
  | 'keyPrefix'
  | 'entitlementKey'
  | 'expiresAt'
  | 'updatesUntil'
  | 'seatsAllowed'
  | 'createdAt'
  | 'updatedAt'
  | 'revokedAt'
>;

const END_USER_LICENSE_SELECT = {
  id: true,
  applicationId: true,
  endUserId: true,
  organizationId: true,
  planId: true,
  kind: true,
  status: true,
  keyPrefix: true,
  entitlementKey: true,
  expiresAt: true,
  updatesUntil: true,
  seatsAllowed: true,
  createdAt: true,
  updatedAt: true,
  revokedAt: true,
} as const satisfies Record<keyof EndUserLicense, true>;

/**
 * A licence as its holder sees it: the same columns their list returns, so the
 * operator's `metadata` stays off the self surface.
 */
export function toEndUserLicense(license: PublicLicense): EndUserLicense {
  const keys = Object.keys(END_USER_LICENSE_SELECT) as (keyof EndUserLicense)[];
  return Object.fromEntries(keys.map((key) => [key, license[key]])) as EndUserLicense;
}

/** How many licences `include=licenses` carries: the first page at the maximum size. */
export const SELF_LICENSE_INCLUDE_LIMIT = 100;

export interface IssueInput {
  application: Application;
  endUser: EndUser;
  kind: LicenseKind;
  planId?: string | undefined;
  /** Beneficiary org: pools the license/seats to a team (owner+beneficiary). */
  organizationId?: string | undefined;
  expiresAt?: Date | undefined;
  /** The last release date this licence may install. Omitted means every release. */
  updatesUntil?: Date | undefined;
  seatsAllowed?: number | undefined;
  /**
   * Which of the plan's LICENSE entitlements this licence is for.
   *
   * A plan may carry more than one (`@@unique([planId, kind, key])` permits
   * `LICENSE:a` and `LICENSE:b`). Part of the licence's pool identity, so two
   * such rows cannot resolve to one licence and overwrite each other.
   */
  entitlementKey?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** What caused the issue, for the `license.issued` webhook. Defaults to `operator`. */
  source?: 'operator' | 'purchase' | undefined;
}

/** What a licence webhook says about the licence. Never the key. */
function licenseWebhookData(license: License): Record<string, unknown> {
  return {
    id: license.id,
    endUserId: license.endUserId,
    organizationId: license.organizationId,
    planId: license.planId,
    kind: license.kind,
    status: license.status,
    seatsAllowed: license.seatsAllowed,
    expiresAt: license.expiresAt,
    updatesUntil: license.updatesUntil,
    keyPrefix: license.keyPrefix,
    batchId: license.batchId,
  };
}

export interface IssueResult {
  license: PublicLicense;
  /** Raw key. Show ONCE. */
  rawKey: string;
}

export interface VerifyInput extends AppDetails {
  applicationId: string;
  rawKey: string;
  machineFingerprint: string;
  label?: string | undefined;
}

export interface VerifyResult {
  /** True if the license is valid + activation recorded. */
  ok: boolean;
  license?: PublicLicense;
  /** When `ok=false`, why. */
  reason?:
    | 'unknown'
    | 'revoked'
    | 'expired'
    | 'seats_exhausted'
    | 'suspended'
    | 'wrong_application';
}

export interface DeactivateInput {
  applicationId: string;
  rawKey: string;
  machineFingerprint: string;
}

export type DeactivateResult =
  /** The seat was given back (or was already free, idempotent). */
  | { ok: true; released: boolean }
  /** Same reasons as verify, minus seat exhaustion: releasing never needs a seat. */
  | { ok: false; reason: 'unknown' | 'wrong_application' | 'revoked' | 'expired' };

/**
 * Replace a licence's key and clear its activations in one transaction, so
 * the returned raw key is the only valid one and seat counts start clean.
 * Machines activated with the old key must activate again with the new one.
 */
async function replaceKey(license: License): Promise<RotateKeyResult> {
  const { raw, hash, prefix } = generateLicenseKey();
  const ciphertext = encryptJson(raw);
  const updated = await prisma.$transaction(async (tx) => {
    const cleared = await tx.licenseActivation.deleteMany({ where: { licenseId: license.id } });
    const row = await tx.license.update({
      where: { id: license.id },
      data: {
        keyPrefix: prefix,
        keyHash: hash,
        keyCopy: { upsert: { create: { ciphertext }, update: { ciphertext } } },
      },
    });
    return { row, activationsReset: cleared.count };
  });
  return { license: redactLicense(updated.row), rawKey: raw, activationsReset: updated.activationsReset };
}

async function issueBatchRows(
  tx: Prisma.TransactionClient,
  input: IssueInput & { label?: string | undefined },
  batchId: string,
  keys: ReadonlyArray<{ hash: string; prefix: string }>,
  rawByHash: ReadonlyMap<string, string>,
): Promise<{ rows: License[]; deliveryIds: string[] }> {
  const rows = await tx.license.createManyAndReturn({
    data: keys.map((k) => ({
      applicationId: input.application.id,
      endUserId: input.endUser.id,
      kind: input.kind,
      keyPrefix: k.prefix,
      keyHash: k.hash,
      batchId,
      ...(input.label !== undefined && { batchLabel: input.label }),
      ...(input.planId !== undefined && { planId: input.planId }),
      ...(input.expiresAt !== undefined && { expiresAt: input.expiresAt }),
      ...(input.updatesUntil !== undefined && { updatesUntil: input.updatesUntil }),
      ...(input.seatsAllowed !== undefined && { seatsAllowed: input.seatsAllowed }),
      ...(input.metadata !== undefined && { metadata: input.metadata as never }),
    })),
  });
  await tx.licenseKeyCopy.createMany({
    data: rows.map((row) => ({ licenseId: row.id, ciphertext: encryptJson(rawByHash.get(row.keyHash)!) })),
  });
  const deliveryIds = await enqueueEvent(tx, {
    applicationId: input.application.id,
    type: 'license.batch_issued',
    data: {
      batch: { id: batchId, label: input.label ?? null, count: rows.length, endUserId: input.endUser.id, kind: input.kind },
      licenseIds: rows.map((row) => row.id),
    },
  });
  return { rows, deliveryIds };
}

export interface LicenceFilter {
  endUserId?: string | undefined;
  batchId?: string | undefined;
  /** The holder's email (any part), the start of a key, a whole key, or a batch's label. */
  search?: string | undefined;
}

function licenceWhere(applicationId: string, filter: LicenceFilter = {}): Prisma.LicenseWhereInput {
  const search = filter.search?.trim();
  return {
    applicationId,
    ...(filter.endUserId !== undefined && { endUserId: filter.endUserId }),
    ...(filter.batchId !== undefined && { batchId: filter.batchId }),
    ...(search && {
      OR: [
        { keyPrefix: { startsWith: search.slice(0, 13) } },
        { keyHash: hashLicenseKey(search) },
        { endUser: { email: { contains: search, mode: 'insensitive' } } },
        { batchLabel: { contains: search, mode: 'insensitive' } },
      ],
    }),
  };
}

/**
 * What the Application knows about this machine, in one read: whether an
 * operator blocked its fingerprint under any end user, and the holder's own
 * Device row for it. The activation is pointed at that row when it is not yet,
 * so the seat list and the device list agree about which machine is which.
 */
async function machineOnLicence(
  license: Pick<License, 'id' | 'applicationId' | 'endUserId'>,
  machineFingerprint: string,
  linked: boolean,
): Promise<{ blocked: boolean }> {
  const devices = await prisma.device.findMany({
    where: {
      applicationId: license.applicationId,
      fingerprint: machineFingerprint,
      OR: [{ endUserId: license.endUserId }, { status: 'BLOCKED' }],
    },
    select: { id: true, endUserId: true, status: true },
  });
  const own = devices.find((d) => d.endUserId === license.endUserId);
  if (own && !linked) {
    await prisma.licenseActivation.updateMany({
      where: { licenseId: license.id, machineFingerprint, deviceId: null },
      data: { deviceId: own.id },
    });
  }
  return { blocked: devices.some((d) => d.status === 'BLOCKED') };
}

export const licensesService = {
  async listForApplication(
    applicationId: string,
    opts?: LicenceFilter & { take?: number; skip?: number },
  ): Promise<PublicLicense[]> {
    const rows = await prisma.license.findMany({
      where: licenceWhere(applicationId, opts),
      orderBy: { createdAt: 'desc' },
      ...(opts?.take !== undefined ? { take: opts.take } : {}),
      ...(opts?.skip !== undefined ? { skip: opts.skip } : {}),
    });
    return rows.map(redactLicense);
  },

  /** Total licenses on this Application that match the filter, ignoring take/skip. */
  async countForApplication(applicationId: string, filter?: LicenceFilter): Promise<number> {
    return prisma.license.count({ where: licenceWhere(applicationId, filter) });
  },

  /**
   * How many computers are using each licence now, keyed by licence id. A
   * licence nobody has activated is absent.
   *
   * @example
   * const inUse = await licensesService.computersInUse(['lic_1']); // Map { 'lic_1' => 2 }
   */
  async computersInUse(licenseIds: readonly string[]): Promise<Map<string, number>> {
    if (licenseIds.length === 0) return new Map();
    const rows = await prisma.licenseActivation.groupBy({
      by: ['licenseId'],
      where: { licenseId: { in: [...licenseIds] }, releasedAt: null },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.licenseId, r._count._all]));
  },

  /** Licenses pooled to an org (beneficiary). Seats are shared by the team. */
  async listForOrganization(applicationId: string, organizationId: string): Promise<PublicLicense[]> {
    const rows = await prisma.license.findMany({
      where: { applicationId, organizationId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map(redactLicense);
  },

  /**
   * The licences a signed-in end-user holds, newest first: every licence
   * issued to them (personal, and any they bought for a team), plus, with
   * `organizationId`, every licence pooled to that organization whoever
   * bought it. The caller decides whether the organization applies and has
   * confirmed membership (see `billingSubjectOrganization`).
   */
  async listForEndUser(
    applicationId: string,
    endUserId: string,
    opts: { organizationId?: string; take: number; skip: number },
  ): Promise<{ items: EndUserLicense[]; total: number }> {
    const where = {
      applicationId,
      OR: [{ endUserId }, ...(opts.organizationId ? [{ organizationId: opts.organizationId }] : [])],
    };
    const [items, total] = await Promise.all([
      prisma.license.findMany({
        where,
        select: END_USER_LICENSE_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: opts.take,
        skip: opts.skip,
      }),
      prisma.license.count({ where }),
    ]);
    return { items, total };
  },

  async issue(input: IssueInput): Promise<IssueResult> {
    assertIssuable(input);

    const { raw, hash, prefix } = generateLicenseKey();
    const data: Prisma.LicenseUncheckedCreateInput = {
      applicationId: input.application.id,
      endUserId: input.endUser.id,
      kind: input.kind,
      keyPrefix: prefix,
      keyHash: hash,
      keyCopy: { create: { ciphertext: encryptJson(raw) } },
      ...(input.planId !== undefined && { planId: input.planId }),
      ...(input.organizationId !== undefined && { organizationId: input.organizationId }),
      ...(input.expiresAt !== undefined && { expiresAt: input.expiresAt }),
      ...(input.updatesUntil !== undefined && { updatesUntil: input.updatesUntil }),
      ...(input.seatsAllowed !== undefined && { seatsAllowed: input.seatsAllowed }),
      ...(input.entitlementKey !== undefined && { entitlementKey: input.entitlementKey }),
      ...(input.metadata !== undefined && { metadata: input.metadata as never }),
    };
    const { license, deliveryIds } = await prisma.$transaction(async (tx) => {
      const created = await tx.license.create({ data });
      const ids = await enqueueEvent(tx, {
        applicationId: input.application.id,
        type: 'license.issued',
        data: { license: licenseWebhookData(created), source: input.source ?? 'operator' },
      });
      return { license: created, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    return { license: redactLicense(license), rawKey: raw };
  },

  /**
   * Issue `count` licences to one holder in one go, each with its own key: a
   * reseller's order, or a site licence handed out key by key. They share a
   * `batchId`, so they can be listed, exported and revoked together.
   *
   * @example
   * const { batchId, issued } = await licensesService.issueBatch({ application, endUser, kind: 'PERPETUAL', count: 25, label: 'Acme reseller' });
   */
  async issueBatch(input: IssueInput & { count: number; label?: string | undefined }): Promise<{ batchId: string; issued: IssueResult[] }> {
    assertIssuable(input);
    const batchId = `lb_${randomBytes(12).toString('base64url')}`;
    const keys = Array.from({ length: input.count }, () => generateLicenseKey());
    const rawByHash = new Map(keys.map((k) => [k.hash, k.raw]));
    const { rows, deliveryIds } = await prisma.$transaction(async (tx) => issueBatchRows(tx, input, batchId, keys, rawByHash));
    kickDeliveries(deliveryIds);
    return { batchId, issued: rows.map((row) => ({ license: redactLicense(row), rawKey: rawByHash.get(row.keyHash)! })) };
  },

  /**
   * Revoke every licence of a batch that is still active. Returns how many
   * that was; a batch already revoked answers 0.
   *
   * @example
   * await licensesService.revokeBatch(applicationId, 'lb_abc'); // { revoked: 25, total: 25 }
   */
  async revokeBatch(applicationId: string, batchId: string): Promise<{ revoked: number; total: number }> {
    const total = await prisma.license.count({ where: { applicationId, batchId } });
    if (total === 0) {
      throw new RekeyError({
        statusCode: 404,
        code: 'LICENSE_BATCH_NOT_FOUND',
        message: `No licence batch "${batchId}" in this application.`,
        fix: 'List licenses and read `batchId` from one of the batch.',
      });
    }
    const { count, deliveryIds } = await prisma.$transaction(async (tx) => {
      const changed = await tx.license.updateMany({
        where: { applicationId, batchId, revokedAt: null },
        data: { status: 'REVOKED', revokedAt: new Date() },
      });
      if (changed.count === 0) return { count: 0, deliveryIds: [] as string[] };
      const ids = await enqueueEvent(tx, {
        applicationId,
        type: 'license.batch_revoked',
        data: { batch: { id: batchId }, revoked: changed.count },
      });
      return { count: changed.count, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    return { revoked: count, total };
  },

  /**
   * Change when a licence ends or how many computers it covers, keeping its
   * key. A new end date in the future brings an expired licence back.
   * Lowering the computers below those in use removes nobody: it stops new
   * ones until enough are removed.
   *
   * @example
   * await licensesService.update(app.id, licence.id, { expiresAt: null, seatsAllowed: 5 });
   */
  async update(
    applicationId: string,
    licenseId: string,
    change: { expiresAt?: Date | null | undefined; seatsAllowed?: number | undefined; updatesUntil?: Date | null | undefined },
  ): Promise<PublicLicense> {
    const license = await prisma.license.findUnique({ where: { id: licenseId } });
    if (!license || license.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'LICENSE_NOT_FOUND',
        message: `License "${licenseId}" not found in this application.`,
        fix: 'List licenses to see what exists.',
      });
    }
    if (license.revokedAt !== null || license.status === 'REVOKED') {
      throw new RekeyError({
        statusCode: 409,
        code: 'LICENSE_REVOKED',
        message: 'A revoked licence cannot be changed.',
        fix: 'Issue a new licence for this customer with POST /api/v1/tenant/applications/:id/licenses.',
      });
    }
    if (change.seatsAllowed !== undefined && license.kind !== 'SEATS') {
      throw new RekeyError({
        statusCode: 400,
        code: 'LICENSE_SEATS_NOT_APPLICABLE',
        message: `Only a SEATS licence has a number of computers of its own; this one is ${license.kind}.`,
        fix: 'Leave `seatsAllowed` out. A PERPETUAL or TIMED licence follows the customer\'s `max_devices` entitlement.',
      });
    }
    if (change.expiresAt === null && license.kind === 'TIMED') {
      throw new RekeyError({
        statusCode: 400,
        code: 'LICENSE_EXPIRES_AT_REQUIRED',
        message: 'A TIMED licence needs an end date.',
        fix: 'Send `expiresAt` as a date, or issue a PERPETUAL licence instead.',
      });
    }
    const expiresAt = change.expiresAt === undefined ? license.expiresAt : change.expiresAt;
    const { updated, deliveryIds } = await prisma.$transaction(async (tx) => {
      const row = await tx.license.update({
        where: { id: license.id },
        data: {
          ...(change.expiresAt !== undefined && { expiresAt }),
          ...(change.seatsAllowed !== undefined && { seatsAllowed: change.seatsAllowed }),
          ...(change.updatesUntil !== undefined && { updatesUntil: change.updatesUntil }),
          status: expiresAt !== null && expiresAt <= new Date() ? 'EXPIRED' : 'ACTIVE',
        },
      });
      const ids = await enqueueEvent(tx, {
        applicationId,
        type: 'license.updated',
        data: {
          license: licenseWebhookData(row),
          changed: [
            ...(change.expiresAt !== undefined ? ['expiresAt'] : []),
            ...(change.seatsAllowed !== undefined ? ['seatsAllowed'] : []),
            ...(change.updatesUntil !== undefined ? ['updatesUntil'] : []),
          ],
        },
      });
      return { updated: row, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    return redactLicense(updated);
  },

  /**
   * Revoke a licence: verify answers `revoked` and no new licence file is
   * issued. Idempotent.
   *
   * @example
   * await licensesService.revoke(applicationId, licenseId);
   * await licensesService.revoke(applicationId, licenseId, { db: tx, refundedPaymentId: 'pay_1' });
   */
  async revoke(
    applicationId: string,
    licenseId: string,
    opts: {
      /** Join the caller's transaction. */
      db?: Prisma.TransactionClient;
      /** The refunded payment that bought the licence. Recorded on it, so buying again issues a new one. */
      refundedPaymentId?: string;
    } = {},
  ): Promise<PublicLicense> {
    const db = opts.db ?? prisma;
    const license = await db.license.findUnique({ where: { id: licenseId } });
    if (!license || license.applicationId !== applicationId) {
      throw new RekeyError({
        statusCode: 404,
        code: 'LICENSE_NOT_FOUND',
        message: `License "${licenseId}" not found in this application.`,
        fix: 'List licenses to see what exists.',
      });
    }
    if (license.revokedAt) return redactLicense(license);
    const write = async (tx: Prisma.TransactionClient): Promise<{ updated: License; deliveryIds: string[] }> => {
      const updated = await tx.license.update({
        where: { id: license.id },
        data: {
          status: 'REVOKED',
          revokedAt: new Date(),
          ...(opts.refundedPaymentId !== undefined && {
            metadata: { ...metadataObject(license.metadata), [REFUNDED_PAYMENT_KEY]: opts.refundedPaymentId } as Prisma.InputJsonObject,
          }),
        },
      });
      const deliveryIds = await enqueueEvent(tx, {
        applicationId,
        type: 'license.revoked',
        data: { license: licenseWebhookData(updated), reason: opts.refundedPaymentId !== undefined ? 'refund' : 'operator' },
      });
      return { updated, deliveryIds };
    };
    // Inside the caller's transaction the rows are not committed yet, so the
    // poller sends them; on our own they go out at once.
    if (opts.db) return redactLicense((await write(opts.db)).updated);
    const { updated, deliveryIds } = await prisma.$transaction(write);
    kickDeliveries(deliveryIds);
    return redactLicense(updated);
  },

  /**
   * Mint a fresh raw key for an existing **org-pooled** license and return it
   * ONCE, the delivery path for keys auto-issued during provisioning.
   *
   * Why this exists: an org-beneficiary subscription provisions exactly one
   * license pooled to the org (see entitlements.service `provision`), but the
   * provisioner stores only the hash and discards the raw key, so the team can
   * never obtain a key to call `licenses/verify`. Reading a stored key back is
   * impossible by design (hash-only). Rotation is the safe delivery: it mints a
   * new key, resets the hash, and hands the raw value over once.
   *
   * Scoped to org-pooled licenses (`organizationId` set) so this stays an
   * org-billing operation and can never be used to silently re-key a personal
   * license out from under its holder.
   *
   * Rotating invalidates any prior activations (the old key's hash is gone); we
   * clear the activation rows so SEATS counting stays accurate and report how
   * many were reset.
   */
  async rotateKeyForOrganization(
    applicationId: string,
    organizationId: string,
    licenseId: string,
  ): Promise<RotateKeyResult> {
    const license = await prisma.license.findUnique({ where: { id: licenseId } });
    if (
      !license ||
      license.applicationId !== applicationId ||
      license.organizationId !== organizationId
    ) {
      throw new RekeyError({
        statusCode: 404,
        code: 'LICENSE_NOT_FOUND',
        message: `Org-pooled license "${licenseId}" not found for this organization.`,
        fix: 'List the org billing summary to see its pooled licenses.',
      });
    }
    if (license.status === 'REVOKED' || license.revokedAt !== null) {
      throw new RekeyError({
        statusCode: 409,
        code: 'LICENSE_REVOKED',
        message: 'Cannot rotate the key of a revoked license.',
        fix: 'Provision a new subscription for the org, or issue a fresh license.',
      });
    }

    return replaceKey(license);
  },

  /**
   * Mint a fresh raw key for a licence its holder asked for from their own
   * account, and return it ONCE. A licence a purchase provisioned is stored
   * hash-only and its first key is shown to nobody, so this is how the buyer
   * gets a key to type into the app; it is also how they replace a lost one.
   * The caller has already decided the end-user may manage this licence.
   *
   * @example
   * const { rawKey } = await licensesService.replaceKeyForHolder(license);
   */
  async replaceKeyForHolder(license: License): Promise<RotateKeyResult> {
    if (license.status === 'REVOKED' || license.revokedAt !== null) {
      throw new RekeyError({
        statusCode: 409,
        code: 'LICENSE_REVOKED',
        message: 'This licence was revoked, so it cannot get a new key.',
        fix: 'Buy the plan again, or ask the application\'s support for a new licence.',
      });
    }
    return replaceKey(license);
  },

  /**
   * The licence's current key, read back for its holder. Nothing changes: the
   * key keeps working and every machine stays activated. Null when no copy
   * was kept (a licence issued before copies existed, or one whose key was
   * imported), and when the copy is not of the current key.
   *
   * @example
   * const rawKey = await licensesService.currentKey(license); // 'rl_lic_…' or null
   */
  async currentKey(license: Pick<License, 'id' | 'keyHash'>): Promise<string | null> {
    const copy = await prisma.licenseKeyCopy.findUnique({ where: { licenseId: license.id } });
    if (!copy) return null;
    let raw: unknown;
    try {
      raw = decryptJson(copy.ciphertext);
    } catch {
      return null;
    }
    return typeof raw === 'string' && hashLicenseKey(raw) === license.keyHash ? raw : null;
  },

  /**
   * Verify a license by raw key + record an activation.
   *
   * Returns `ok: false` (no exception) for the common "invalid license"
   * cases, the customer's software loops on this and we don't want a
   * 404 to confuse it. Operators see the failure reason.
   */
  async verify(input: VerifyInput): Promise<VerifyResult> {
    return (await this.verifyOnMachine(input)).result;
  },

  /**
   * `verify`, plus whether an operator blocked this machine. A blocked machine
   * keeps its seat and its `ok`, and is refused a licence file by the caller.
   *
   * @example
   * const { result, deviceBlocked } = await licensesService.verifyOnMachine(input);
   */
  async verifyOnMachine(input: VerifyInput): Promise<{ result: VerifyResult; deviceBlocked: boolean }> {
    const refused = (result: VerifyResult) => ({ result, deviceBlocked: false });
    const license = await prisma.license.findUnique({
      where: { keyHash: hashLicenseKey(input.rawKey) },
    });
    if (!license) return refused({ ok: false, reason: 'unknown' });
    if (license.applicationId !== input.applicationId) {
      return refused({ ok: false, reason: 'wrong_application' });
    }
    if (license.status === 'REVOKED' || license.revokedAt !== null) {
      return refused({ ok: false, reason: 'revoked', license: redactLicense(license) });
    }
    // A licence key is a credential of its own, used without a session, so the
    // holder's ban has to be checked here too or banned users keep activating
    // machines. `suspended` says no more than that: the reason stays with the
    // operator. An org-pooled licence belongs to the organization, not to the
    // member it was issued through, so one member's ban does not suspend it.
    if (license.organizationId === null) {
      const holder = await prisma.endUser.findUnique({
        where: { id: license.endUserId },
        select: { bannedAt: true },
      });
      if (holder?.bannedAt) return refused({ ok: false, reason: 'suspended', license: redactLicense(license) });
    }
    if (license.expiresAt !== null && license.expiresAt <= new Date()) {
      // Mark EXPIRED on the way through if not already.
      if (license.status !== 'EXPIRED') {
        await prisma.license.update({ where: { id: license.id }, data: { status: 'EXPIRED' } });
      }
      return refused({ ok: false, reason: 'expired', license: redactLicense(license) });
    }

    if (await subscriptionLapsed(license)) {
      return refused({ ok: false, reason: 'expired', license: redactLicense(license) });
    }

    const reported = {
      ...(input.label !== undefined && { label: input.label }),
      ...reportedAppDetails(input),
    };

    // A machine that already holds its seat takes none, so the cap decides
    // nothing for it and neither does the lock: one UPDATE confirms the seat
    // is still held and records the visit. A release that commits first leaves
    // no row to match, and the locked path below then decides as it always has.
    const held = await prisma.licenseActivation.updateManyAndReturn({
      where: { licenseId: license.id, machineFingerprint: input.machineFingerprint, releasedAt: null },
      data: { lastSeenAt: new Date(), ...reported },
      select: { deviceId: true },
    });
    const heldSeat = held[0];
    if (heldSeat !== undefined) {
      const machine = await machineOnLicence(license, input.machineFingerprint, heldSeat.deviceId !== null);
      return { result: { ok: true, license: redactLicense(license) }, deviceBlocked: machine.blocked };
    }

    // The cap for this license. SEATS licenses carry their own; the other
    // kinds borrow the holder's `max_devices` entitlement, when any. Resolved
    // BEFORE the transaction for the reason devicesService.maxDevicesFor
    // documents: the entitlement union reads through the global client, and
    // doing that while holding a transaction's connection is how a pool
    // deadlocks under load. Org-pooled licenses (`organizationId` set) have no
    // single end-user to resolve for and stay uncapped unless SEATS.
    let cap: number | null = null;
    if (license.kind === 'SEATS' && license.seatsAllowed !== null) {
      cap = license.seatsAllowed;
    } else if (license.organizationId === null) {
      cap = await devicesService.maxDevicesFor(license.applicationId, license.endUserId);
    }

    // Atomic seat allocation + activation upsert.
    //
    // Reading the seat count outside a transaction before inserting the
    // activation row let two concurrent verify() calls for the same SEATS
    // license on different machines both pass the count check, over-issuing
    // by `concurrency - 1` seats. A row-level lock on the license row for the
    // duration of the count+upsert serialises every concurrent verify against
    // the same license. Verifications across different licenses are
    // independent and proceed in parallel.
    //
    // The seat re-check inside the transaction is the authoritative one.
    // It still skips when an activation row already exists for this
    // machine, repeat verify from a previously-active machine never
    // consumes a new seat.
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM licenses WHERE id = ${license.id} FOR UPDATE`;

      if (cap !== null) {
        const existing = await tx.licenseActivation.findUnique({
          where: {
            licenseId_machineFingerprint: {
              licenseId: license.id,
              machineFingerprint: input.machineFingerprint,
            },
          },
        });
        // A released activation holds no seat, so it is "not existing" for
        // the count and needs a free seat to come back.
        if (!existing || existing.releasedAt !== null) {
          const used = await tx.licenseActivation.count({
            where: { licenseId: license.id, releasedAt: null },
          });
          if (used >= cap) {
            return { kind: 'seats_exhausted' as const };
          }
        }
      }

      await tx.licenseActivation.upsert({
        where: {
          licenseId_machineFingerprint: {
            licenseId: license.id,
            machineFingerprint: input.machineFingerprint,
          },
        },
        create: {
          applicationId: license.applicationId,
          licenseId: license.id,
          machineFingerprint: input.machineFingerprint,
          ...reported,
        },
        update: {
          lastSeenAt: new Date(),
          // Reactivate in place if this machine had released its seat.
          releasedAt: null,
          ...reported,
        },
      });
      return { kind: 'ok' as const };
    });

    if (result.kind === 'seats_exhausted') {
      return refused({ ok: false, reason: 'seats_exhausted', license: redactLicense(license) });
    }
    // Outside the seat transaction because it is not part of the seat
    // decision; a retry after a failure here finds the seat already held and
    // links again.
    const machine = await machineOnLicence(license, input.machineFingerprint, false);
    return { result: { ok: true, license: redactLicense(license) }, deviceBlocked: machine.blocked };
  },

  /**
   * Give a seat back from the machine that holds it, the customer's software
   * calling "deactivate this install" before a re-image, or on uninstall.
   *
   * Same deterministic-body contract as `verify`: an invalid key is `ok:
   * false` + reason, never an HTTP error, so a client can call it from an
   * uninstaller without try/catch. Releasing is idempotent and never needs a
   * seat, so `seats_exhausted` cannot occur here. A revoked or expired license
   * is refused rather than silently "released": there is nothing to give back,
   * and the client should learn the license is dead.
   */
  async deactivate(input: DeactivateInput): Promise<DeactivateResult> {
    const license = await prisma.license.findUnique({
      where: { keyHash: hashLicenseKey(input.rawKey) },
    });
    if (!license) return { ok: false, reason: 'unknown' };
    if (license.applicationId !== input.applicationId) return { ok: false, reason: 'wrong_application' };
    const inactive = inactiveReason(license);
    if (inactive) return { ok: false, reason: inactive };
    return { ok: true, released: await releaseSeat(license, { machineFingerprint: input.machineFingerprint }, 'client') };
  },

  /**
   * Operator-side seat release by activation id. Idempotent. Scoped to
   * (application, license) so an id from elsewhere 404s.
   */
  async releaseActivation(args: {
    applicationId: string;
    licenseId: string;
    activationId: string;
  }): Promise<LicenseActivation> {
    const activation = await prisma.licenseActivation.findUnique({ where: { id: args.activationId } });
    if (
      !activation ||
      activation.licenseId !== args.licenseId ||
      activation.applicationId !== args.applicationId
    ) {
      throw new RekeyError({
        statusCode: 404,
        code: 'LICENSE_ACTIVATION_NOT_FOUND',
        message: `Activation "${args.activationId}" not found on that license in this application.`,
        fix: 'List the license\'s activations to see what exists.',
      });
    }
    if (activation.releasedAt !== null) return activation;
    const { released, deliveryIds } = await prisma.$transaction(async (tx) => {
      const row = await tx.licenseActivation.update({
        where: { id: activation.id },
        data: { releasedAt: new Date() },
      });
      const license = await tx.license.findUniqueOrThrow({ where: { id: row.licenseId } });
      const ids = await enqueueEvent(tx, {
        applicationId: args.applicationId,
        type: 'license.deactivated',
        data: {
          license: { id: license.id, endUserId: license.endUserId, kind: license.kind },
          machineFingerprint: row.machineFingerprint,
          releasedBy: 'operator',
        },
      });
      return { released: row, deliveryIds: ids };
    });
    kickDeliveries(deliveryIds);
    return released;
  },
};
