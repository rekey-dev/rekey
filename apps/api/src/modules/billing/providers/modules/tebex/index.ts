/**
 * Tebex ProviderModule.
 *
 * Application scoping is the URL slug: Tebex events carry nothing Rekey can
 * scope credentials by before the signature is checked, and the endpoint
 * secret that verifies the request is that Application's own.
 *
 * Tebex has no sandbox. Test Mode is a store-wide switch that adds a payment
 * method which always succeeds and creates real records and real webhooks, so
 * a credential's mode here is the operator's label and nothing in the key or
 * the event can confirm it.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isPrivateAddress, normalizeIp } from '../../../../../lib/client-ip.js';
import { RekeyError } from '../../../../../lib/error.js';
import { asObject, asText } from '../../tebex-payment.js';
import { mappedPackageId } from '../../tebex.js';
import type { AppRef, ProviderModule, RawWebhookReq, VerifyResult } from '../../module-types.js';
import { translateTebexEvent } from './translate.js';

/** The two addresses Tebex's webhook documentation says it sends from. */
export const TEBEX_WEBHOOK_ADDRESSES: ReadonlySet<string> = new Set(['18.209.80.3', '54.87.231.232']);

function resolveApplication(req: RawWebhookReq): AppRef {
  if (req.params.slug) return { slug: req.params.slug };
  throw new RekeyError({
    statusCode: 401,
    code: 'WEBHOOK_APPLICATION_UNRESOLVED',
    message: 'Tebex webhook URL carries no application slug.',
    fix: 'Point the Tebex webhook endpoint at the per-application URL (…/webhooks/billing/tebex/<appSlug>).',
  });
}

/**
 * Tebex's signature: HMAC-SHA256, keyed with the endpoint secret, over the
 * lower-case hex SHA-256 of the raw body. `rawBody` is the body as UTF-8 text,
 * which re-encodes to the bytes Tebex sent for any JSON body.
 *
 * @example
 * tebexSignature('{"id":"1"}', 'secret'); // 64 hex characters
 */
export function tebexSignature(rawBody: string, secret: string): string {
  const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
  return createHmac('sha256', secret).update(bodyHash).digest('hex');
}

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The signature is the authentication. The source address is checked as well
 * when Rekey can vouch for it, never instead: an unvouched address (behind a
 * proxy Rekey cannot identify) is the proxy's, and says nothing about the
 * sender. Nor does a private one, which is a proxy that forwards no address.
 */
async function verify(req: RawWebhookReq, creds: Record<string, string>): Promise<VerifyResult> {
  const header = req.headers['x-signature'];
  if (typeof header !== 'string' || header === '') {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_MISSING',
      message: 'Missing X-Signature header.',
      fix: 'Tebex sets this on every webhook. For a test, send the HMAC-SHA256 of the hex SHA-256 of the raw body, keyed with the endpoint secret.',
    };
  }
  if (!sameHex(tebexSignature(req.rawBody, creds.webhookSecret ?? ''), header.trim().toLowerCase())) {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Tebex webhook signature is invalid.',
      fix: 'Check that the webhook secret saved in Rekey is the one Tebex shows under Developers → Webhooks → Endpoints.',
    };
  }
  if (req.clientIp && !isPrivateAddress(req.clientIp) && !TEBEX_WEBHOOK_ADDRESSES.has(normalizeIp(req.clientIp))) {
    return {
      ok: false,
      code: 'WEBHOOK_SOURCE_ADDRESS_REFUSED',
      message: `The webhook came from ${normalizeIp(req.clientIp)}, and Tebex sends webhooks only from 18.209.80.3 and 54.87.231.232.`,
      fix:
        'If the API runs behind a proxy, set API_PROXY_SECRET and API_PROXY_HOPS so it reads the sender from X-Forwarded-For rather than taking the proxy for the sender (see docs/rate-limits.md). ' +
        'If Tebex has published another address, nothing else is accepted until Rekey adds it.',
    };
  }
  return { ok: true };
}

function extractEventId(payload: unknown, req?: RawWebhookReq): string {
  const id = asText(asObject(payload)?.id);
  if (id !== null) return id;
  return `tebex_${createHash('sha256').update(req?.rawBody ?? '').digest('hex')}`;
}

export const tebexModule: ProviderModule = {
  name: 'tebex',
  display: {
    label: 'Tebex',
    docsUrl: 'https://docs.tebex.io/developers/webhooks/overview',
    defaultCountries: [],
    // Tebex publishes no currency list, and a store charges in the one
    // currency it was set up with. The operator lists that one.
    supportedCurrencies: 'all-sellable',
    preselectedCurrencies: ['USD'],
    priority: 120,
  },
  capabilities: {
    checkout: true,
    oneTime: true,
    captureStep: false,
    // Endpoints are added in the Tebex panel; there is no API for it.
    autoWebhookRegister: false,
    // `recurring-payment.renewed` carries the next payment date.
    periodRotationEvents: true,
    onlineVerify: false,
    // Tebex documents no trial on a recurring payment.
    trials: false,
    // The refund call takes no amount: a payment is refunded whole. No refund
    // window is documented.
    refunds: { partial: false, windowDays: null },
    // A buyer can apply a Tebex coupon or gift card at checkout, which Rekey
    // never priced, so a lower amount is not a valid charge for the plan.
    chargesExactPrice: true,
  },
  credentialSchema: [
    {
      key: 'projectId',
      label: 'Project ID',
      secret: false,
      help: 'Tebex panel → Developers → API Keys (creator.tebex.io/developers/api-keys).',
    },
    {
      key: 'privateKey',
      label: 'Private key',
      secret: true,
      help: 'Tebex panel → Developers → API Keys. It gives full access to the store; rotate it there if it leaks.',
    },
    {
      key: 'publicToken',
      label: 'Public token',
      secret: false,
      placeholder: 'abcd-…',
      help: 'Tebex panel → Developers → API Keys. Four characters and a dash, then the rest.',
      pattern: { regex: '^[A-Za-z0-9]{3,12}-[A-Za-z0-9]+$', message: 'A Tebex public token is letters and digits, a dash, then more letters and digits.' },
    },
    {
      key: 'webhookSecret',
      label: 'Webhook secret',
      secret: true,
      help: 'Tebex panel → Developers → Webhooks → Endpoints, shown for the endpoint whose URL is this Application\'s Tebex webhook URL.',
      webhookRole: 'secret',
    },
  ],
  mappedProduct: mappedPackageId,
  webhook: {
    resolveApplication,
    verify,
    extractEventId,
    extractEventType(payload: unknown): string {
      return asText(asObject(payload)?.type) ?? 'unknown';
    },
    acknowledgement(payload: unknown): Record<string, unknown> | null {
      const event = asObject(payload);
      const id = asText(event?.id);
      return asText(event?.type) === 'validation.webhook' && id !== null ? { id } : null;
    },
    translate: translateTebexEvent,
  },
};

export default tebexModule;
