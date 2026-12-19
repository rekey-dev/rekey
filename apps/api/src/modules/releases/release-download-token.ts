import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';

// Each kind of link signs under its own key, so a feed link never verifies as an account link or the reverse.
const FEED_PURPOSE = 'rekey:release-download:v1';
const ACCOUNT_PURPOSE = 'rekey:release-download:account:v1';
const USER_PURPOSE = 'rekey:release-download:user:v1';
const PUBLIC_PURPOSE = 'rekey:release-download:public:v1';
const SIGNATURE_BYTES = 16;
const ID = /^[A-Za-z0-9_-]{1,40}$/;
export const DOWNLOAD_TOKEN_TTL_SECONDS = 15 * 60;

/** One release, for the machine whose licence activation read the feed. */
export interface DownloadGrant {
  releaseId: string;
  activationId: string;
}

/** One release, for a signed-in customer through one of their licences, before any machine has activated it. */
export interface AccountDownloadGrant {
  releaseId: string;
  licenseId: string;
}

function sign(purpose: string, body: string): Buffer {
  const key = createHmac('sha256', env.JWT_SECRET).update(purpose).digest();
  return createHmac('sha256', key).update(body).digest().subarray(0, SIGNATURE_BYTES);
}

function issue(purpose: string, releaseId: string, holderId: string, now: number): string {
  const expiresAt = (Math.floor(now / 1000) + DOWNLOAD_TOKEN_TTL_SECONDS).toString(36);
  const body = `${releaseId}.${holderId}.${expiresAt}`;
  return `${body}.${sign(purpose, body).toString('base64url')}`;
}

function check(purpose: string, token: string, now: number): [releaseId: string, holderId: string] | null {
  const [releaseId, holderId, expiresAt, signature, extra] = token.split('.');
  if (!releaseId || !holderId || !expiresAt || !signature || extra !== undefined) return null;
  if (!ID.test(releaseId) || !ID.test(holderId)) return null;
  const given = Buffer.from(signature, 'base64url');
  const expected = sign(purpose, `${releaseId}.${holderId}.${expiresAt}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (!(parseInt(expiresAt, 36) * 1000 > now)) return null;
  return [releaseId, holderId];
}

/**
 * A download link credential the feed hands out, so the download request
 * needs no licence key and the key never follows the redirect to storage.
 * Kept short because it travels as a path segment, which Fastify caps at 100 characters.
 *
 * @example
 * const token = createDownloadToken({ releaseId, activationId });
 */
export function createDownloadToken(grant: DownloadGrant, now = Date.now()): string {
  return issue(FEED_PURPOSE, grant.releaseId, grant.activationId, now);
}

/** The grant a token carries, or null when it is forged, malformed or expired. */
export function verifyDownloadToken(token: string, now = Date.now()): DownloadGrant | null {
  const parts = check(FEED_PURPOSE, token, now);
  return parts && { releaseId: parts[0], activationId: parts[1] };
}

/**
 * The download link a signed-in customer's account page hands out, for a
 * browser that has no licence key or machine fingerprint to send.
 *
 * @example
 * const token = createAccountDownloadToken({ releaseId, licenseId });
 */
export function createAccountDownloadToken(grant: AccountDownloadGrant, now = Date.now()): string {
  return issue(ACCOUNT_PURPOSE, grant.releaseId, grant.licenseId, now);
}

/** The grant an account download token carries, or null when it is forged, malformed or expired. */
export function verifyAccountDownloadToken(token: string, now = Date.now()): AccountDownloadGrant | null {
  const parts = check(ACCOUNT_PURPOSE, token, now);
  return parts && { releaseId: parts[0], licenseId: parts[1] };
}

/** One release, for a signed-in end-user who read the feed with account access. */
export interface UserDownloadGrant {
  releaseId: string;
  endUserId: string;
}

/** One release, for anyone holding the Application key, on an Application that offers releases publicly. */
export interface PublicDownloadGrant {
  releaseId: string;
  applicationId: string;
}

/**
 * The feed's download link for a caller who read it with account access.
 *
 * @example
 * const token = createUserDownloadToken({ releaseId, endUserId });
 */
export function createUserDownloadToken(grant: UserDownloadGrant, now = Date.now()): string {
  return issue(USER_PURPOSE, grant.releaseId, grant.endUserId, now);
}

export function verifyUserDownloadToken(token: string, now = Date.now()): UserDownloadGrant | null {
  const parts = check(USER_PURPOSE, token, now);
  return parts && { releaseId: parts[0], endUserId: parts[1] };
}

/**
 * The feed's download link for a caller who read it with public access.
 *
 * @example
 * const token = createPublicDownloadToken({ releaseId, applicationId });
 */
export function createPublicDownloadToken(grant: PublicDownloadGrant, now = Date.now()): string {
  return issue(PUBLIC_PURPOSE, grant.releaseId, grant.applicationId, now);
}

export function verifyPublicDownloadToken(token: string, now = Date.now()): PublicDownloadGrant | null {
  const parts = check(PUBLIC_PURPOSE, token, now);
  return parts && { releaseId: parts[0], applicationId: parts[1] };
}
