/**
 * Dodo Payments ProviderModule.
 *
 * Application scoping is the URL slug, and the endpoint secret that verifies
 * the request is that Application's own. Signatures follow Standard Webhooks
 * (https://docs.dodopayments.com/developer-resources/webhooks): `webhook-id`
 * is signed with the body, so it is the idempotency key, and a captured
 * delivery cannot be presented again under a new id.
 */

import { createHash } from 'node:crypto';
import { RekeyError } from '../../../../../lib/error.js';
import { verifyStandardWebhook } from '../../standard-webhooks.js';
import type { AppRef, ProviderModule, RawWebhookReq, VerifyResult } from '../../module-types.js';
import { translateDodoEvent } from './translate.js';

const LABEL = 'Dodo Payments';

function resolveApplication(req: RawWebhookReq): AppRef {
  if (req.params.slug) return { slug: req.params.slug };
  throw new RekeyError({
    statusCode: 401,
    code: 'WEBHOOK_APPLICATION_UNRESOLVED',
    message: 'Dodo Payments webhook URL carries no application slug.',
    fix: 'Point the Dodo Payments webhook endpoint at the per-application URL (…/webhooks/billing/dodo/<appSlug>).',
  });
}

/** How long Dodo keeps signing with the old secret after a rotation. */
const PREVIOUS_SECRET_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * The current secret first, then the previous one until its server-stamped
 * expiry. A forgotten previous secret, possibly the leaked one, must not
 * verify forever, so a missing or unreadable expiry refuses it.
 */
async function verify(req: RawWebhookReq, creds: Record<string, string>): Promise<VerifyResult> {
  const current = verifyStandardWebhook(req, creds.webhookSecret ?? '', LABEL);
  const previous = creds.previousWebhookSecret;
  const expiresAt = Date.parse(creds.previousWebhookSecretExpiresAt ?? '');
  if (current.ok || current.code !== 'WEBHOOK_SIGNATURE_INVALID' || !previous || !(Date.now() < expiresAt)) return current;
  const old = verifyStandardWebhook(req, previous, LABEL);
  return old.ok ? old : current;
}

/** A newly saved previous secret gets a fresh expiry; an unchanged one keeps the stored expiry. */
function stampPreviousSecretExpiry(
  creds: Record<string, string>,
  stored: Record<string, unknown> | null,
  now: Date,
): Record<string, string> {
  const previous = creds.previousWebhookSecret;
  if (!previous) return creds;
  if (stored?.previousWebhookSecret !== previous) {
    return { ...creds, previousWebhookSecretExpiresAt: new Date(now.getTime() + PREVIOUS_SECRET_LIFETIME_MS).toISOString() };
  }
  const kept = stored.previousWebhookSecretExpiresAt;
  return { ...creds, previousWebhookSecretExpiresAt: typeof kept === 'string' ? kept : '' };
}

function extractEventId(_payload: unknown, req?: RawWebhookReq): string {
  const id = req?.headers['webhook-id'];
  if (typeof id === 'string' && id !== '') return id.slice(0, 200);
  return `dodo_${createHash('sha256').update(req?.rawBody ?? '').digest('hex')}`;
}

/** `whsec_` and at least 24 bytes of base64 key: a shorter key is one anyone could sign with. */
const WEBHOOK_SECRET_PATTERN = {
  prefix: 'whsec_',
  regex: '^whsec_[A-Za-z0-9+/]{32,}={0,2}$',
  message: 'A Dodo Payments webhook signing secret is whsec_ followed by the base64 key Dodo shows; paste it whole.',
};

export const dodoModule: ProviderModule = {
  name: 'dodo',
  display: {
    label: LABEL,
    docsUrl: 'https://docs.dodopayments.com/developer-resources/webhooks',
    defaultCountries: [],
    // Dodo charges in many currencies; what one account sells is the operator's statement.
    supportedCurrencies: 'all-sellable',
    preselectedCurrencies: ['USD'],
    priority: 110,
  },
  capabilities: {
    checkout: true,
    oneTime: true,
    captureStep: false,
    // Endpoints are added in the Dodo dashboard.
    autoWebhookRegister: false,
    // `subscription.renewed` carries the next billing date.
    periodRotationEvents: true,
    onlineVerify: false,
    // Not wired yet: a trial converts with no first payment to hold to the price.
    trials: false,
    refunds: { partial: true, windowDays: 30 },
    // A Dodo discount code or purchasing-power price lowers what is paid
    // below the price Rekey registered, which is not a valid charge for it.
    chargesExactPrice: true,
    registersEveryPrice: true,
  },
  credentialSchema: [
    {
      key: 'apiKey',
      label: 'API key',
      secret: true,
      help: 'Dodo dashboard → Developer → API Keys. A test-mode key works only in test mode, a live key only in live mode.',
    },
    {
      key: 'webhookSecret',
      label: 'Webhook signing secret',
      secret: true,
      placeholder: 'whsec_…',
      help: "Dodo dashboard → Developer → Webhooks, shown for the endpoint whose URL is this product's Dodo Payments webhook URL.",
      pattern: WEBHOOK_SECRET_PATTERN,
      webhookRole: 'secret',
    },
    {
      key: 'previousWebhookSecret',
      label: 'Previous webhook signing secret',
      secret: true,
      optional: true,
      placeholder: 'whsec_…',
      help: 'Only while rotating: the old secret, which Dodo still signs with for 24 hours. Accepted for 24 hours after you save it, then ignored.',
      pattern: WEBHOOK_SECRET_PATTERN,
    },
  ],
  stampCredentials: stampPreviousSecretExpiry,
  webhook: {
    resolveApplication,
    verify,
    extractEventId,
    extractEventType(payload: unknown): string {
      const type = (payload as { type?: unknown } | null)?.type;
      return typeof type === 'string' && type !== '' ? type.slice(0, 100) : 'unknown';
    },
    translate: translateDodoEvent,
  },
};

export default dodoModule;
