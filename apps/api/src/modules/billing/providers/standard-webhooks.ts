/**
 * Verification of a webhook signed by the Standard Webhooks scheme
 * (https://www.standardwebhooks.com, the spec at
 * https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md).
 *
 * The sender signs `${webhook-id}.${webhook-timestamp}.${raw body}` with
 * HMAC-SHA256, keyed with the base64 bytes after `whsec_`, and sends one or
 * more space-separated `v1,<base64>` signatures. More than one is how a sender
 * rotates its secret: it signs with the old and the new key while both are
 * live, so either stored secret verifies.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { VerifyResult } from './module-types.js';

/** The spec's recommended tolerance, in both directions. */
export const STANDARD_WEBHOOK_TOLERANCE_SECONDS = 300;

const SECRET_PREFIX = 'whsec_';

function header(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The HMAC key a `whsec_` secret stands for. */
function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, 'base64');
}

/**
 * The `v1,<base64>` signature of one message.
 *
 * @example
 * standardWebhookSignature('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_1', 1700000000, '{}'); // 'v1,…'
 */
export function standardWebhookSignature(secret: string, id: string, timestamp: number, rawBody: string): string {
  const mac = createHmac('sha256', secretKey(secret)).update(`${id}.${timestamp}.${rawBody}`, 'utf8').digest('base64');
  return `v1,${mac}`;
}

/** The shortest HMAC key the Standard Webhooks spec issues. Anything shorter is refused, not checked. */
const MIN_SECRET_BYTES = 24;

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Check one delivery: the three headers are present, the timestamp is within
 * the tolerance of `now`, and one of the signatures is the one `secret` makes.
 * `label` names the sender in the messages.
 *
 * @example
 * verifyStandardWebhook({ rawBody, headers }, creds.webhookSecret, 'Dodo Payments');
 */
export function verifyStandardWebhook(
  req: { rawBody: string; headers: Record<string, string | string[] | undefined> },
  secret: string,
  label: string,
  now: Date = new Date(),
): VerifyResult {
  const id = header(req.headers, 'webhook-id');
  const timestamp = header(req.headers, 'webhook-timestamp');
  const signatures = header(req.headers, 'webhook-signature');
  if (id === null || timestamp === null || signatures === null) {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_MISSING',
      message: 'Missing webhook-id, webhook-timestamp or webhook-signature header.',
      fix: `${label} sets all three on every webhook. For a test, sign "<id>.<timestamp>.<raw body>" with the endpoint secret as the Standard Webhooks spec describes.`,
    };
  }
  if (secretKey(secret).length < MIN_SECRET_BYTES) {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: `The stored ${label} signing secret is too short to verify with.`,
      fix: `Paste the whole whsec_ secret from the ${label} dashboard into the provider settings.`,
    };
  }
  const sentAt = /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isFinite(sentAt) || Math.abs(now.getTime() / 1000 - sentAt) > STANDARD_WEBHOOK_TOLERANCE_SECONDS) {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_STALE',
      message: `The webhook timestamp is more than ${STANDARD_WEBHOOK_TOLERANCE_SECONDS / 60} minutes from the server's clock.`,
      fix: `A replayed or delayed delivery is refused; ${label} retries with a fresh timestamp. If every delivery is refused, check the server clock.`,
    };
  }
  const expected = standardWebhookSignature(secret, id, sentAt, req.rawBody);
  const matched = signatures.split(' ').some((candidate) => candidate.startsWith('v1,') && sameText(candidate, expected));
  if (!matched) {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: `${label} webhook signature is invalid.`,
      fix: `Check that the webhook secret saved in Rekey is the signing secret ${label} shows for this endpoint.`,
    };
  }
  return { ok: true };
}
