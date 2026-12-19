/**
 * Who is asking for an update, and so which releases they may be offered and
 * download. An Application's operator chooses which of three ways it accepts:
 *
 * - `licence`: a licence key and the fingerprint of a machine that activated
 *   it. Always accepted.
 * - `account`: a signed-in end-user's token, with gated releases matched
 *   against the account's entitlements. Accepted when `releaseAccountAccess` is on.
 * - `public`: the Application key alone, ungated releases only. Accepted when
 *   `releaseDownloadAccess` is `PUBLIC`.
 *
 * A request that carries licence headers is always read as `licence`, and one
 * that carries a user token as `account`, so a caller never silently falls
 * through to the public set.
 */
import type { Application, License, Prisma } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RekeyError } from '../../lib/error.js';
import { prisma } from '../../lib/prisma.js';
import { requireUserSession } from '../../middleware/user-session.js';
import { entitlementsService } from '../billing/entitlements.service.js';
import { publicReleases } from './release-documents.js';
import { readerForDownload, readerForFeed, releasesAllowedFor } from './release-feed.js';
import {
  createDownloadToken,
  createPublicDownloadToken,
  createUserDownloadToken,
  verifyDownloadToken,
  verifyPublicDownloadToken,
  verifyUserDownloadToken,
} from './release-download-token.js';

export type ReleaseAccess =
  | { kind: 'licence'; applicationId: string; license: License; activationId: string; installId: string }
  | { kind: 'account'; applicationId: string; endUserId: string; entitledKeys: string[]; installId: string }
  | { kind: 'public'; applicationId: string; installId: string | null };

type AccessSettings = Pick<Application, 'id' | 'releaseDownloadAccess' | 'releaseAccountAccess'>;

interface DownloadTarget {
  releaseId: string;
  where: Prisma.ReleaseWhereInput;
}

const INSTALL_ID = z.string().regex(/^[A-Za-z0-9._-]{8,128}$/);

const AccessHeaders = z.object({
  'x-rekey-license-key': z.string().min(1).max(256).optional(),
  'x-rekey-machine-fingerprint': z.string().min(1).max(256).optional(),
  'x-rekey-user-token': z.string().min(1).optional(),
  'x-rekey-install-id': INSTALL_ID.optional(),
});

export const ACCESS_HEADERS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    'x-rekey-license-key': {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Licence access: the raw licence key. Send it with `X-Rekey-Machine-Fingerprint`.',
    },
    'x-rekey-machine-fingerprint': {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Licence access: the fingerprint this machine activated with through POST /licenses/verify.',
    },
    'x-rekey-user-token': {
      type: 'string',
      description: "Account access: the signed-in end-user's access token. Needs account access turned on.",
    },
    'x-rekey-install-id': {
      type: 'string',
      pattern: '^[A-Za-z0-9._-]{8,128}$',
      description:
        'Account and public access: a random id the app generates once per install and keeps. It places the ' +
        'install in a staged rollout. Without it, account access uses the account and public access gets the ' +
        'newest fully rolled out version.',
    },
  },
} as const;

export const ACCESS_REFUSALS =
  'RELEASE_DOWNLOAD_LICENSE_REQUIRED: the request carries no licence headers or user token and this Application does not ' +
  'offer releases publicly; or RELEASE_ACCOUNT_ACCESS_OFF: a user token was sent and account access is off; or ' +
  'RELEASE_LICENSE_REFUSED: the licence is unknown to this Application, revoked, expired or suspended, this ' +
  'machine has not activated it, or its device is blocked (`details.reason`).';

// The code predates account access; kept so 3.0 clients that match on it keep working.
function accessRequired(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'RELEASE_DOWNLOAD_LICENSE_REQUIRED',
    message: 'This Application offers releases only to a licence activated on the calling machine or to a signed-in account.',
    fix:
      'Send X-Rekey-License-Key and X-Rekey-Machine-Fingerprint for a machine that activated through POST ' +
      '/api/v1/licenses/verify, or X-Rekey-User-Token if the operator turned on account access. To offer ' +
      'ungated releases to anyone with the app, an operator sets releaseDownloadAccess to PUBLIC with PATCH ' +
      '/api/v1/tenant/applications/{id}/release-settings.',
  });
}

/** Entitlement keys that open a gated release: a truthy feature, or a licence entitlement the account holds. */
export async function entitledKeysFor(applicationId: string, endUserId: string, organizationId?: string): Promise<string[]> {
  const { features, entitlements } = await entitlementsService.resolveForEndUser(
    applicationId,
    endUserId,
    organizationId ? { organizationId } : undefined,
  );
  const keys = new Set(Object.entries(features).filter(([, value]) => Boolean(value)).map(([key]) => key));
  for (const e of entitlements) if (e.kind === 'LICENSE') keys.add(e.key);
  return [...keys];
}

/**
 * The access a feed, Tauri or download request has. Throws when the request
 * may not read releases at all.
 *
 * @example
 * const access = await releaseAccessFor(req, reply, req.application!);
 */
export async function releaseAccessFor(req: FastifyRequest, reply: FastifyReply, application: AccessSettings): Promise<ReleaseAccess> {
  const headers = AccessHeaders.parse(req.headers);
  const licenseKey = headers['x-rekey-license-key'];
  const fingerprint = headers['x-rekey-machine-fingerprint'];
  if (licenseKey !== undefined || fingerprint !== undefined) {
    if (licenseKey === undefined || fingerprint === undefined) {
      throw new RekeyError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Licence access needs both X-Rekey-License-Key and X-Rekey-Machine-Fingerprint.',
        fix: 'Send both headers, or neither to use account or public access.',
      });
    }
    const reader = await readerForFeed({ applicationId: application.id, licenseKey, machineFingerprint: fingerprint });
    return { kind: 'licence', applicationId: application.id, ...reader, installId: fingerprint };
  }
  if (headers['x-rekey-user-token'] !== undefined) {
    if (!application.releaseAccountAccess) {
      throw new RekeyError({
        statusCode: 403,
        code: 'RELEASE_ACCOUNT_ACCESS_OFF',
        message: 'This Application does not offer releases to signed-in accounts.',
        fix:
          'An operator turns on account access with PATCH /api/v1/tenant/applications/{id}/release-settings ' +
          '{ "releaseAccountAccess": true }, or the app sends licence headers instead.',
      });
    }
    await requireUserSession(req, reply);
    const endUserId = req.endUser!.id;
    // The end-user view unions personal plans with team plans, so an active team never hides a personal one.
    const entitledKeys = await entitledKeysFor(application.id, endUserId);
    return { kind: 'account', applicationId: application.id, endUserId, entitledKeys, installId: headers['x-rekey-install-id'] ?? endUserId };
  }
  if (application.releaseDownloadAccess === 'PUBLIC') {
    return { kind: 'public', applicationId: application.id, installId: headers['x-rekey-install-id'] ?? null };
  }
  throw accessRequired();
}

/** The releases this access may be offered or download. Published only, so a draft or withdrawn release reaches nobody. */
export function releasesAllowedTo(access: ReleaseAccess): Prisma.ReleaseWhereInput & { applicationId: string } {
  if (access.kind === 'licence') return releasesAllowedFor(access.license);
  if (access.kind === 'public') return publicReleases(access.applicationId);
  return {
    applicationId: access.applicationId,
    status: 'PUBLISHED',
    OR: [{ entitlementKey: null }, { entitlementKey: { in: access.entitledKeys } }],
  };
}

/** A download link token for one release, bound to who read the feed. */
export function downloadTokenFor(access: ReleaseAccess, releaseId: string): string {
  if (access.kind === 'licence') return createDownloadToken({ releaseId, activationId: access.activationId });
  if (access.kind === 'account') return createUserDownloadToken({ releaseId, endUserId: access.endUserId });
  return createPublicDownloadToken({ releaseId, applicationId: access.applicationId });
}

/**
 * The release a download token names, if whoever it was issued to may still
 * download it. A licence is checked again as of now. An account is checked
 * for still existing, not being banned, and still holding the release's
 * entitlement. A public link is refused once the operator turns public access off.
 */
export async function releaseForDownloadToken(application: AccessSettings, token: string): Promise<DownloadTarget | null> {
  const licence = verifyDownloadToken(token);
  if (licence) {
    const reader = await readerForDownload(application.id, licence);
    return { releaseId: licence.releaseId, where: releasesAllowedFor(reader.license) };
  }
  const anyone = verifyPublicDownloadToken(token);
  if (anyone && anyone.applicationId === application.id && application.releaseDownloadAccess === 'PUBLIC') {
    return { releaseId: anyone.releaseId, where: publicReleases(application.id) };
  }
  return releaseForUserDownloadToken(application, token);
}

/** The release an account-access link names, while account access is on and the account may still sign in. */
export async function releaseForUserDownloadToken(application: AccessSettings, token: string): Promise<DownloadTarget | null> {
  const user = verifyUserDownloadToken(token);
  if (user) {
    if (!application.releaseAccountAccess) return null;
    const endUser = await prisma.endUser.findFirst({
      where: { id: user.endUserId, applicationId: application.id, bannedAt: null },
      select: { id: true },
    });
    if (!endUser) return null;
    const entitledKeys = await entitledKeysFor(application.id, endUser.id);
    const where = releasesAllowedTo({ kind: 'account', applicationId: application.id, endUserId: endUser.id, entitledKeys, installId: endUser.id });
    return { releaseId: user.releaseId, where };
  }
  return null;
}
