/**
 * Lemon Squeezy's License API (activate, validate, deactivate) answered from
 * Rekey's licences, in Lemon Squeezy's own request and response shapes, so an
 * app that shipped against it changes its base URL and nothing else.
 *
 * ## Instances
 *
 * Lemon Squeezy names an activation by an `instance_id` it generates; Rekey
 * names one by a machine fingerprint the client chooses. Here the instance id
 * IS the fingerprint: activate mints a UUID and records the activation under
 * it, and an import records each Lemon Squeezy instance under its original
 * `instance_id`. So an instance activated before the move keeps validating
 * with the id the app already stored, and one activated after it is an
 * ordinary Rekey activation that the panel, the seat limit and the holder's
 * device list all see.
 *
 * ## Enumeration
 *
 * A key that does not exist and a key that belongs to another Application get
 * the same 404 after the same single lookup, as `POST /licenses/verify` does
 * for an unknown key.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { License } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { hashLicenseKey } from '../../lib/license-keys.js';
import { licensesService } from '../licenses/licenses.service.js';
import { inactiveReason } from '../licenses/license-seat-release.js';
import { subscriptionLapsed } from '../licenses/licence-ends-with-subscription.js';

export type LemonSqueezyAction = 'activate' | 'validate' | 'deactivate';

/** The flag each action's body leads with. */
const FLAG = { activate: 'activated', validate: 'valid', deactivate: 'deactivated' } as const;

const MAX_KEY_LENGTH = 256;
const MAX_INSTANCE_LENGTH = 256;
const MAX_LABEL_LENGTH = 120;

/** Lemon Squeezy's documented error messages, word for word. */
const ERROR = {
  keyNotFound: 'license_key not found.',
  instanceNotFound: 'instance_id not found.',
  disabled: 'This license key is disabled.',
  expired: 'This license key is expired.',
  limitReached: 'This license key has reached the activation limit.',
} as const;

export interface LemonSqueezyReply {
  status: 200 | 400 | 404 | 422;
  body: Record<string, unknown>;
}

export interface LemonSqueezyRequest {
  applicationId: string;
  action: LemonSqueezyAction;
  body: Record<string, unknown>;
}

interface ImportedFrom {
  licenseKeyId?: number | null;
  storeId?: number | null;
  customerId?: number | null;
  customerName?: string | null;
  orderId?: number | null;
  orderItemId?: number | null;
  productId?: number | null;
  productName?: string | null;
  variantId?: number | null;
  variantName?: string | null;
}

/** Lemon Squeezy writes microseconds: `2021-01-24T14:15:07.000000Z`. */
function lsDate(d: Date): string {
  return d.toISOString().replace('Z', '000Z');
}

/**
 * Lemon Squeezy's `license_key.id` is an integer, and a typed client fails to
 * parse anything else. A key Rekey minted has none, so it gets a stable one
 * derived from its licence id.
 */
function numericLicenseId(license: License): number {
  return Number.parseInt(createHash('sha256').update(license.id).digest('hex').slice(0, 12), 16);
}

function importedFrom(license: License): ImportedFrom {
  const meta = license.metadata;
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const ls = (meta as Record<string, unknown>).lemonSqueezy;
  return ls !== null && typeof ls === 'object' && !Array.isArray(ls) ? (ls as ImportedFrom) : {};
}

async function describe(license: License, rawKey: string): Promise<{ license_key: Record<string, unknown>; meta: Record<string, unknown> }> {
  const [usage, holder] = await Promise.all([
    prisma.licenseActivation.count({ where: { licenseId: license.id, releasedAt: null } }),
    prisma.endUser.findUnique({ where: { id: license.endUserId }, select: { email: true, erasedAt: true } }),
  ]);
  const from = importedFrom(license);
  const inactive = inactiveReason(license);
  return {
    license_key: {
      id: from.licenseKeyId ?? numericLicenseId(license),
      status: inactive === 'revoked' ? 'disabled' : inactive ?? (usage > 0 ? 'active' : 'inactive'),
      key: rawKey,
      activation_limit: license.seatsAllowed,
      activation_usage: usage,
      created_at: lsDate(license.createdAt),
      expires_at: license.expiresAt ? lsDate(license.expiresAt) : null,
    },
    // Lemon Squeezy documents every one of these as set. Where Rekey has no
    // value, 0 and '' keep a client that parses them as int and string working.
    meta: {
      store_id: from.storeId ?? 0,
      order_id: from.orderId ?? 0,
      order_item_id: from.orderItemId ?? 0,
      product_id: from.productId ?? 0,
      product_name: from.productName ?? '',
      variant_id: from.variantId ?? 0,
      variant_name: from.variantName ?? '',
      customer_id: from.customerId ?? 0,
      customer_name: from.customerName ?? '',
      customer_email: holder && holder.erasedAt === null ? holder.email : '',
    },
  };
}

function field(body: Record<string, unknown>, name: string, max: number): string | null {
  const v = body[name];
  return typeof v === 'string' && v !== '' && v.length <= max ? v : null;
}

/** Why a licence that exists cannot be used right now, in Lemon Squeezy's words. */
async function refusal(license: License): Promise<string | null> {
  const inactive = inactiveReason(license);
  if (inactive === 'revoked') return ERROR.disabled;
  if (inactive === 'expired') return ERROR.expired;
  if (await subscriptionLapsed(license)) return ERROR.expired;
  // The holder's ban stops the key, as it does on POST /licenses/verify. An
  // organization's licence is not stopped by one member's ban.
  if (license.organizationId === null) {
    const holder = await prisma.endUser.findUnique({ where: { id: license.endUserId }, select: { bannedAt: true } });
    if (holder?.bannedAt) return ERROR.disabled;
  }
  return null;
}

function instanceBody(a: { machineFingerprint: string; label: string | null; firstSeenAt: Date }): Record<string, unknown> {
  return { id: a.machineFingerprint, name: a.label ?? '', created_at: lsDate(a.firstSeenAt) };
}

/**
 * Answer one License API call.
 *
 * @example
 *   const { status, body } = await answerLemonSqueezy({ applicationId, action: 'validate', body: req.body });
 *   reply.status(status).send(body);
 */
export async function answerLemonSqueezy(req: LemonSqueezyRequest): Promise<LemonSqueezyReply> {
  const flag = FLAG[req.action];
  const fail = (status: 400 | 404 | 422, error: string, extra: Record<string, unknown> = {}): LemonSqueezyReply => ({
    status,
    body: { [flag]: false, error, ...extra },
  });

  const rawKey = field(req.body, 'license_key', MAX_KEY_LENGTH);
  if (rawKey === null) return fail(422, 'The license_key field is required.');
  const instanceName = field(req.body, 'instance_name', MAX_INSTANCE_LENGTH);
  if (req.action === 'activate' && instanceName === null) return fail(422, 'The instance_name field is required.');
  const instanceId = field(req.body, 'instance_id', MAX_INSTANCE_LENGTH);
  if (req.action === 'deactivate' && instanceId === null) return fail(422, 'The instance_id field is required.');

  const found = await prisma.license.findUnique({ where: { keyHash: hashLicenseKey(rawKey) } });
  if (!found || found.applicationId !== req.applicationId) return fail(404, ERROR.keyNotFound);
  const license = found;

  const refused = await refusal(license);
  if (refused !== null) return fail(400, refused, await describe(license, rawKey));

  if (req.action === 'activate') {
    const fingerprint = randomUUID();
    const result = await licensesService.verify({
      applicationId: req.applicationId,
      rawKey,
      machineFingerprint: fingerprint,
      label: instanceName!.slice(0, MAX_LABEL_LENGTH),
    });
    if (!result.ok) {
      const error =
        result.reason === 'seats_exhausted' ? ERROR.limitReached : result.reason === 'expired' ? ERROR.expired : ERROR.disabled;
      return fail(400, error, await describe(license, rawKey));
    }
    const activation = await prisma.licenseActivation.findUniqueOrThrow({
      where: { licenseId_machineFingerprint: { licenseId: license.id, machineFingerprint: fingerprint } },
    });
    const described = await describe(license, rawKey);
    return {
      status: 200,
      body: { activated: true, error: null, license_key: described.license_key, instance: instanceBody(activation), meta: described.meta },
    };
  }

  const activation =
    instanceId === null
      ? null
      : await prisma.licenseActivation.findFirst({
          where: { licenseId: license.id, machineFingerprint: instanceId, releasedAt: null },
        });
  if (instanceId !== null && activation === null) {
    return fail(404, ERROR.instanceNotFound, await describe(license, rawKey));
  }

  if (req.action === 'validate') {
    if (activation) {
      await prisma.licenseActivation.update({ where: { id: activation.id }, data: { lastSeenAt: new Date() } });
    }
    const described = await describe(license, rawKey);
    return {
      status: 200,
      body: {
        valid: true,
        error: null,
        license_key: described.license_key,
        instance: activation ? instanceBody(activation) : null,
        meta: described.meta,
      },
    };
  }

  const released = await licensesService.deactivate({
    applicationId: req.applicationId,
    rawKey,
    machineFingerprint: instanceId!,
  });
  // Only a revocation or expiry landing since the checks above gets here.
  if (!released.ok) {
    return released.reason === 'expired' ? fail(400, ERROR.expired) : released.reason === 'revoked' ? fail(400, ERROR.disabled) : fail(404, ERROR.keyNotFound);
  }
  return { status: 200, body: { deactivated: true, error: null, ...(await describe(license, rawKey)) } };
}
