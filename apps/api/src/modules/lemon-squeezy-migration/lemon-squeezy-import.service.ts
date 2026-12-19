/**
 * Lemon Squeezy licence-key import, in the two steps the subscription import
 * uses (billing/import.service.ts): a dry run records per key what would
 * happen, an apply writes it.
 *
 * Neither step stores the vendor's Lemon Squeezy API key or a raw licence key.
 * The apply reads Lemon Squeezy again with the key sent for it, and writes a
 * row only when the key it reads hashes to what the preview recorded, so it
 * never writes what the operator did not see.
 *
 * Each licence keeps its original string (only its SHA-256 is stored, exactly
 * as for a key Rekey mints), its activation limit as `seatsAllowed`, its expiry
 * and status, and every current instance as an activation whose fingerprint is
 * the instance's `instance_id`. Customers become end-users matched by email,
 * created without a password and unverified when new, exactly as the other
 * imports create them. Nothing here sends an email.
 *
 * Running it again changes nothing: a key already imported into this
 * Application is `skip_exists`, and the key hash is unique, so two applies
 * racing cannot write one key twice.
 */

import type { Application, LicenseKind, LicenseStatus, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { RekeyError } from '../../lib/error.js';
import { hashLicenseKey, importedLicenseKeyPrefix } from '../../lib/license-keys.js';
import { assertEndUserQuota } from '../../lib/tenant-limits.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { applicationRolesService } from '../application-roles/application-roles.service.js';
import { enqueueEvent, kickDeliveries } from '../webhooks/webhook.service.js';
import { readLemonSqueezyLicences, type LemonSqueezyLicence } from './lemon-squeezy-api.js';

export type LemonSqueezyImportOutcome =
  | 'create'
  | 'skip_exists'
  | 'skip_conflict'
  | 'skip_invalid'
  | 'skip_unverified_holder'
  | 'error';

const UNVERIFIED_HOLDER_REASON =
  'An account with this address can sign in but has never confirmed the address, so it may belong to someone else.';
const UNVERIFIED_HOLDER_HINT =
  'Once the address is confirmed (its owner signs in by emailed link or resets the password), run a new dry run.';

/**
 * An account at the buyer's address that someone can sign in to without ever
 * having proved the mailbox. Whoever registered it first may not be the buyer:
 * holding the licence would let them see its machines and free their seats.
 * An unverified account with no way in (one an import created) is only reached
 * by proving the mailbox, so it may hold the licence.
 */
async function isUnverifiedWithSignIn(endUserId: string): Promise<boolean> {
  const row = await prisma.endUser.findUniqueOrThrow({
    where: { id: endUserId },
    select: {
      emailVerified: true,
      passwordHash: true,
      _count: {
        select: { oauthIdentities: true, webauthnCredentials: true, refreshTokens: { where: { revokedAt: null } } },
      },
    },
  });
  if (row.emailVerified) return false;
  const c = row._count;
  return row.passwordHash !== null || c.oauthIdentities > 0 || c.webauthnCredentials > 0 || c.refreshTokens > 0;
}

/** The longest key the licence routes accept. */
const MAX_KEY_LENGTH = 256;
const MAX_LABEL_LENGTH = 120;

interface PlannedItem {
  externalId: string;
  keyHash: string;
  keyPrefix: string;
  email: string | null;
  outcome: LemonSqueezyImportOutcome;
  endUserId: string | null;
  detail: Record<string, unknown>;
}

/** What the licence becomes in Rekey. */
export function licenceTerms(l: LemonSqueezyLicence, now: Date): {
  kind: LicenseKind;
  status: LicenseStatus;
  seatsAllowed: number | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
} {
  const revoked = l.disabled || l.status === 'disabled';
  // An expired key with no date (its subscription ended) still has to stop
  // validating, and Rekey decides expiry from the date alone.
  const expiresAt = l.expiresAt ?? (l.status === 'expired' ? (l.updatedAt ?? now) : null);
  const seatsAllowed = l.activationLimit !== null && l.activationLimit > 0 ? l.activationLimit : null;
  return {
    kind: seatsAllowed !== null ? 'SEATS' : expiresAt !== null ? 'TIMED' : 'PERPETUAL',
    status: revoked ? 'REVOKED' : expiresAt !== null && expiresAt <= now ? 'EXPIRED' : 'ACTIVE',
    seatsAllowed,
    expiresAt,
    revokedAt: revoked ? (l.updatedAt ?? now) : null,
  };
}

async function planItem(application: Application, l: LemonSqueezyLicence): Promise<PlannedItem> {
  const usableKey = l.key !== '' && l.key.length <= MAX_KEY_LENGTH;
  const keyHash = hashLicenseKey(l.key);
  const base = {
    externalId: l.id,
    keyHash,
    keyPrefix: usableKey ? importedLicenseKeyPrefix(l.key) : '',
    email: l.email,
    endUserId: null,
  };
  if (!usableKey) {
    return { ...base, outcome: 'skip_invalid', detail: { reason: `The key is empty or longer than ${MAX_KEY_LENGTH} characters.` } };
  }
  if (l.email === null || !l.email.includes('@')) {
    return { ...base, outcome: 'skip_invalid', detail: { reason: 'No customer email, so there is nobody to hold the licence.' } };
  }

  const existing = await prisma.license.findUnique({ where: { keyHash }, select: { applicationId: true } });
  if (existing?.applicationId === application.id) {
    return { ...base, outcome: 'skip_exists', detail: { reason: 'Already imported into this Application.' } };
  }
  if (existing) {
    return {
      ...base,
      outcome: 'skip_conflict',
      detail: {
        reason: 'A licence outside this Application already uses this key.',
        hint: 'A key can live in one Application. Import each store into one Application only.',
      },
    };
  }

  const endUser = await prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: application.id, email: l.email } },
    select: { id: true, erasedAt: true },
  });
  // Matching a tombstone would rebuild the person an erasure removed.
  if (endUser?.erasedAt) {
    return { ...base, outcome: 'skip_invalid', detail: { reason: 'That end-user was erased.' } };
  }
  if (endUser && (await isUnverifiedWithSignIn(endUser.id))) {
    return {
      ...base,
      outcome: 'skip_unverified_holder',
      endUserId: endUser.id,
      detail: { reason: UNVERIFIED_HOLDER_REASON, hint: UNVERIFIED_HOLDER_HINT },
    };
  }
  const terms = licenceTerms(l, new Date());
  return {
    ...base,
    outcome: 'create',
    endUserId: endUser?.id ?? null,
    detail: {
      endUser: endUser ? 'match' : 'create',
      kind: terms.kind,
      status: terms.status,
      seatsAllowed: terms.seatsAllowed,
      expiresAt: terms.expiresAt?.toISOString() ?? null,
      instances: l.instances.length,
    },
  };
}

function tally(items: Array<{ outcome: string }>): Record<string, number> {
  return items.reduce<Record<string, number>>((acc, i) => {
    acc[i.outcome] = (acc[i.outcome] ?? 0) + 1;
    return acc;
  }, {});
}

/** The end-user who holds an imported licence: the one with this address, or a new one. */
async function resolveHolder(application: Application, email: string, runId: string, actorId: string): Promise<string> {
  const existing = await prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: application.id, email } },
    select: { id: true, erasedAt: true },
  });
  if (existing?.erasedAt) {
    throw new RekeyError({
      statusCode: 409,
      code: 'END_USER_ERASED',
      message: 'That address belongs to an erased end-user.',
      fix: 'An erasure cannot be undone. Leave this key out of the import.',
    });
  }
  // Checked again here: the account may have been registered since the preview.
  if (existing && (await isUnverifiedWithSignIn(existing.id))) {
    throw new RekeyError({
      statusCode: 409,
      code: 'IMPORT_HOLDER_UNVERIFIED',
      message: UNVERIFIED_HOLDER_REASON,
      fix: UNVERIFIED_HOLDER_HINT,
    });
  }
  if (existing) return existing.id;

  await assertEndUserQuota(application.tenantId);
  const role = await applicationRolesService.getDefault(application.id);
  let deliveryIds: string[] = [];
  try {
    const created = await prisma.$transaction(async (tx) => {
      const row = await tx.endUser.create({
        data: {
          applicationId: application.id,
          email,
          passwordHash: null,
          emailVerified: false,
          role: role.name,
          createdVia: 'import',
          metadata: { importedFrom: 'lemonsqueezy', importRunId: runId },
        },
        select: { id: true, email: true, emailVerified: true, role: true, createdAt: true },
      });
      deliveryIds = await enqueueEvent(tx, {
        applicationId: application.id,
        type: 'user.created',
        data: {
          user: {
            id: row.id,
            email: row.email,
            emailVerified: row.emailVerified,
            role: row.role,
            createdAt: row.createdAt.toISOString(),
            metadata: null,
          },
          via: 'import:lemonsqueezy',
        },
      });
      return row;
    });
    kickDeliveries(deliveryIds);
    void recordSecurityEvent({
      type: 'end_user.created_by_import',
      actorType: 'operator',
      actorId,
      applicationId: application.id,
      metadata: { endUserId: created.id, provider: 'lemonsqueezy', importRunId: runId },
    });
    return created.id;
  } catch (e) {
    // The same customer on two keys in one run, or a sign-up racing the run.
    if ((e as { code?: string }).code !== 'P2002') throw e;
    return resolveHolder(application, email, runId, actorId);
  }
}

async function writeLicence(application: Application, l: LemonSqueezyLicence, endUserId: string, runId: string): Promise<string> {
  const now = new Date();
  const terms = licenceTerms(l, now);
  return prisma.$transaction(async (tx) => {
    const license = await tx.license.create({
      data: {
        applicationId: application.id,
        endUserId,
        kind: terms.kind,
        status: terms.status,
        keyPrefix: importedLicenseKeyPrefix(l.key),
        keyHash: hashLicenseKey(l.key),
        seatsAllowed: terms.seatsAllowed,
        expiresAt: terms.expiresAt,
        revokedAt: terms.revokedAt,
        ...(l.createdAt !== null && { createdAt: l.createdAt }),
        metadata: {
          importRunId: runId,
          lemonSqueezy: {
            licenseKeyId: Number(l.id),
            storeId: l.storeId,
            customerId: l.customerId,
            customerName: l.name,
            orderId: l.orderId,
            orderItemId: l.orderItemId,
            productId: l.productId,
            productName: l.productName,
            variantId: l.variantId,
            variantName: l.variantName,
          },
        } satisfies Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    if (l.instances.length > 0) {
      await tx.licenseActivation.createMany({
        data: l.instances.map((i) => ({
          applicationId: application.id,
          licenseId: license.id,
          machineFingerprint: i.id,
          label: i.name === '' ? null : i.name.slice(0, MAX_LABEL_LENGTH),
          firstSeenAt: i.createdAt ?? now,
          lastSeenAt: i.updatedAt ?? i.createdAt ?? now,
        })),
        skipDuplicates: true,
      });
    }
    return license.id;
  });
}

async function applyItems(
  application: Application,
  runId: string,
  licences: Map<string, LemonSqueezyLicence>,
  actorId: string,
): Promise<{ imported: number; failed: number }> {
  const items = await prisma.lemonSqueezyImportItem.findMany({
    where: { runId, outcome: 'create' },
    orderBy: { id: 'asc' },
  });
  let imported = 0;
  let failed = 0;
  for (const item of items) {
    try {
      const l = licences.get(item.externalId);
      if (!l || l.email === null) throw new Error('The key is no longer in Lemon Squeezy.');
      if (hashLicenseKey(l.key) !== item.keyHash) throw new Error('The key changed in Lemon Squeezy since the preview.');
      if (l.email !== item.email) throw new Error("The customer's email is not the one the preview recorded.");
      const endUserId = await resolveHolder(application, l.email, runId, actorId);
      const licenseId = await writeLicence(application, l, endUserId, runId);
      await prisma.lemonSqueezyImportItem.update({ where: { id: item.id }, data: { endUserId, licenseId, email: l.email } });
      imported++;
    } catch (err) {
      // One bad row must not abandon the rest.
      failed++;
      const duplicate = (err as { code?: string }).code === 'P2002';
      await prisma.lemonSqueezyImportItem.update({
        where: { id: item.id },
        data: {
          outcome: 'error',
          detail: {
            reason: duplicate ? 'The key was imported by another run meanwhile.' : (err as Error).message.slice(0, 500),
          },
        },
      });
    }
  }
  return { imported, failed };
}

function runNotFound(runId: string): RekeyError {
  return new RekeyError({
    statusCode: 404,
    code: 'IMPORT_RUN_NOT_FOUND',
    message: `Import run "${runId}" not found for this Application.`,
    fix: 'List recent Lemon Squeezy import runs to find one.',
  });
}

export const lemonSqueezyImportService = {
  /**
   * Read Lemon Squeezy and record what an apply would do with every key.
   * Writes no licence and no end-user.
   *
   * @example
   *   const { runId } = await lemonSqueezyImportService.dryRun({ application, apiKey, startedBy: operator.id });
   */
  async dryRun(args: {
    application: Application;
    apiKey: string;
    storeId?: number | undefined;
    startedBy: string;
  }): Promise<{ runId: string; counts: Record<string, number> }> {
    const licences = await readLemonSqueezyLicences(args.apiKey, args.storeId);
    const planned: PlannedItem[] = [];
    const seen = new Set<string>();
    for (const l of licences) {
      const item = await planItem(args.application, l);
      // A page boundary that moved mid-read can return one key twice.
      if (seen.has(item.externalId) || seen.has(item.keyHash)) continue;
      seen.add(item.externalId).add(item.keyHash);
      planned.push(item);
    }
    const counts = { ...tally(planned), total: planned.length };
    const run = await prisma.$transaction(async (tx) => {
      const row = await tx.lemonSqueezyImportRun.create({
        data: { applicationId: args.application.id, startedBy: args.startedBy, storeId: args.storeId ?? null, counts },
      });
      await tx.lemonSqueezyImportItem.createMany({
        data: planned.map((p) => ({
          runId: row.id,
          applicationId: args.application.id,
          externalId: p.externalId,
          keyHash: p.keyHash,
          keyPrefix: p.keyPrefix,
          email: p.email,
          outcome: p.outcome,
          endUserId: p.endUserId,
          detail: p.detail as Prisma.InputJsonValue,
        })),
      });
      return row;
    });
    return { runId: run.id, counts };
  },

  /**
   * Write the `create` rows of a previewed run. Reads Lemon Squeezy again and
   * writes a key only if it still hashes to what the preview recorded. A row
   * that fails is marked `error` and the run carries on.
   *
   * @example
   *   const { imported, failed } = await lemonSqueezyImportService.apply({ application, runId, apiKey, actorId });
   */
  async apply(args: {
    application: Application;
    runId: string;
    apiKey: string;
    actorId: string;
  }): Promise<{ imported: number; failed: number }> {
    const run = await prisma.lemonSqueezyImportRun.findFirst({
      where: { id: args.runId, applicationId: args.application.id },
    });
    if (!run) throw runNotFound(args.runId);
    if (run.status !== 'ready') {
      throw new RekeyError({
        statusCode: 409,
        code: 'IMPORT_RUN_NOT_READY',
        message: `That run is "${run.status}", not "ready".`,
        fix: 'Start a new dry run. Keys already imported show as skip_exists and are left alone.',
      });
    }

    // Read before claiming, so Lemon Squeezy being down leaves the run ready.
    const licences = new Map((await readLemonSqueezyLicences(args.apiKey, run.storeId ?? undefined)).map((l) => [l.id, l]));

    const claimed = await prisma.lemonSqueezyImportRun.updateMany({
      where: { id: run.id, status: 'ready' },
      data: { status: 'applying' },
    });
    if (claimed.count !== 1) {
      throw new RekeyError({
        statusCode: 409,
        code: 'IMPORT_RUN_NOT_READY',
        message: 'That run was already being applied.',
        fix: 'Reload the run to see what landed.',
      });
    }

    let result: { imported: number; failed: number };
    try {
      result = await applyItems(args.application, run.id, licences, args.actorId);
    } catch (err) {
      // A crashed apply cannot be resumed: a new dry run sees what landed as
      // skip_exists and offers the rest again.
      await prisma.lemonSqueezyImportRun
        .update({
          where: { id: run.id },
          data: { status: 'failed', error: (err as Error).message.slice(0, 500), completedAt: new Date() },
        })
        .catch(() => undefined);
      throw err;
    }

    await prisma.lemonSqueezyImportRun.update({
      where: { id: run.id },
      data: {
        status: 'applied',
        counts: { ...(run.counts as Record<string, number>), ...result },
        completedAt: new Date(),
      },
    });
    void recordSecurityEvent({
      type: 'app.licenses_imported',
      actorType: 'operator',
      actorId: args.actorId,
      applicationId: args.application.id,
      metadata: { importRunId: run.id, provider: 'lemonsqueezy', ...result },
    });
    return result;
  },
};
