/**
 * Razorpay ProviderModule (docs/specs/billing-provider-modules.md, P2).
 *
 * Bundles what used to be spread across razorpay.routes.ts (offline
 * HMAC-SHA256 verification, event id) and razorpay.handler.ts
 * (the 7-event dispatch switch) into one descriptor. Every mapping is a
 * straight port, CI's razorpay-webhook suite pins the behavior through the
 * legacy alias URL.
 *
 * Application scoping is the URL slug (Razorpay events do NOT echo our app
 * id reliably); the signing secret that validates the request is that app's
 * own, so the slug is trustworthy. Local rows match by the Razorpay object
 * id stored at checkout in `metadata.checkoutSessionId` OR by
 * `providerSubId` once persisted, the events carry `checkoutSessionId` so
 * the shared appliers keep that OR-match.
 *
 * Credential JSON keys (`keyId`, `keySecret`, `webhookSecret`) match the
 * stored encrypted blobs exactly, zero data migration (see
 * RazorpayCredentials in credentials.service.ts).
 */

import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { CHECKOUT_BROWSER_ORIGINS } from '@rekey.dev/shared-types';
import { RekeyError } from '../../../../../lib/error.js';
import { RAZORPAY_SUPPORTED_CURRENCIES, razorpayWebhookAmount } from '../../razorpay-money.js';
import type {
  AppRef,
  DomainBillingEvent,
  ProviderModule,
  RawWebhookReq,
  TranslateCtx,
  VerifyCtx,
  VerifyResult,
} from '../../module-types.js';

interface RzpSubscriptionEntity {
  id: string;
  status?: string;
  current_end?: number | null;
  paid_count?: number;
  plan_id?: string;
}

interface RzpPaymentEntity {
  id: string;
  amount?: number;
  currency?: string;
  description?: string | null;
}

interface RzpPaymentLinkEntity {
  id: string;
}

interface RzpOrderEntity {
  id: string;
  amount?: number;
  amount_paid?: number;
  notes?: Record<string, string> | unknown[] | null;
}

interface RzpRefundEntity {
  id: string;
  payment_id?: string;
  amount?: number;
  currency?: string;
}

interface RazorpayEventPayload {
  event?: string;
  created_at?: number;
  payload?: {
    subscription?: { entity?: RzpSubscriptionEntity };
    payment?: { entity?: RzpPaymentEntity };
    payment_link?: { entity?: RzpPaymentLinkEntity };
    order?: { entity?: RzpOrderEntity };
    refund?: { entity?: RzpRefundEntity };
    dispute?: { entity?: RzpRefundEntity };
  };
}

/** Timing-safe hex-digest compare. Returns false on any length mismatch. */
function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function resolveApplication(req: RawWebhookReq): AppRef {
  // Slug-scoped only, Razorpay payloads carry nothing to scope credentials
  // by, so a slug-less request is unverifiable → unauthenticated.
  if (req.params.slug) return { slug: req.params.slug };
  throw new RekeyError({
    statusCode: 401,
    code: 'WEBHOOK_APPLICATION_UNRESOLVED',
    message: 'Razorpay webhook URL carries no application slug.',
    fix: 'Point Razorpay at the per-application endpoint (…/webhooks/billing/razorpay/<appSlug>).',
  });
}

async function verify(req: RawWebhookReq, creds: Record<string, string>, _ctx: VerifyCtx): Promise<VerifyResult> {
  const sig = req.headers['x-razorpay-signature'];
  if (typeof sig !== 'string') {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_MISSING',
      message: 'Missing x-razorpay-signature header.',
      fix: 'Razorpay sets this automatically; for tests sign the raw body with HMAC-SHA256(secret).',
    };
  }
  // Offline HMAC-SHA256 hex over the exact raw bytes with the app's own
  // webhook secret (BYO, per-application, no global fallback).
  const expected = createHmac('sha256', creds.webhookSecret ?? '').update(req.rawBody).digest('hex');
  if (!safeEqualHex(expected, sig)) {
    return {
      ok: false,
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Razorpay webhook signature is invalid.',
      fix: 'Check the webhook secret matches what Razorpay shows for this endpoint.',
    };
  }
  return { ok: true };
}

/**
 * Razorpay has no event id in the body, so the idempotency key is DERIVED from
 * the body, a digest of the exact bytes the signature covers, plus the two
 * identifying fields, so the key is readable in a log.
 *
 * `x-razorpay-event-id` is deliberately ignored, and this is a security
 * property rather than a preference. The HMAC at `verify` is computed over the
 * raw body only; the header sits outside it, and Razorpay's scheme carries no
 * timestamp for `verify` to bound. So one captured signed body, replayed with a
 * fresh header id, passed verification and got a brand-new
 * `UNIQUE(applicationId, provider, providerEventId)` slot every time, an
 * unlimited supply of "new" events out of one recording. That is a delivery
 * vehicle, not a corner case: it is how a stale `subscription.activated` is
 * re-presented after a cancellation.
 *
 * The cost is that two genuinely distinct deliveries with byte-identical
 * bodies collapse into one event. Razorpay's own retries are exactly that and
 * SHOULD collapse; two distinct events differ in `created_at`, the payment id,
 * or the subscription state they carry.
 */
function extractEventId(payload: unknown, req?: RawWebhookReq): string {
  const e = payload as RazorpayEventPayload;
  const bodyDigest = createHash('sha256')
    .update(req?.rawBody ?? '')
    .digest('hex');
  return `rzp_${e.event ?? 'unknown'}_${e.created_at ?? ''}_${bodyDigest}`;
}

/**
 * The razorpay.handler.ts dispatch switch (incl. the payment_link.paid
 * one-time path), plus `order.paid` for the checkout page's one-time Orders,
 * translated to normalized domain events. Everything else → null (logged + acked
 * upstream). All events carry `checkoutSessionId` so the appliers keep the
 * bespoke metadata-OR-providerSubId row matching, and payment events set
 * `requireLocalSubscription`, the bespoke handler never wrote an unlinked
 * Payment for an unmatched Razorpay event.
 */
function translate(payload: unknown, ctx: TranslateCtx): DomainBillingEvent[] | null {
  const event = payload as RazorpayEventPayload;
  const applicationId = ctx.applicationId;
  if (!applicationId) {
    // Slug-scoped provider: translation outside the pipeline has no app to
    // target. Never guess.
    ctx.log.error({ eventType: event.event }, 'razorpay translate without a route-resolved application');
    return [];
  }
  const providerEventId = ctx.providerEventId ?? extractEventId(payload);
  const sub = event.payload?.subscription?.entity;
  const payment = event.payload?.payment?.entity;

  switch (event.event) {
    // PENDING → ACTIVE, persist providerSubId (= the Razorpay sub id stored
    // in metadata.checkoutSessionId at checkout), mirror current_end,
    // provision the first period (anchor 'initial' so the first charged
    // event collides with it instead of double-granting).
    case 'subscription.activated':
    case 'subscription.authenticated': {
      if (!sub) {
        ctx.log.warn({ eventId: providerEventId }, 'subscription.activated without subscription entity');
        return [];
      }
      return [
        {
          type: 'checkout.completed',
          providerEventId,
          applicationId,
          checkoutSessionId: sub.id,
          providerSubscriptionId: sub.id,
          ...(sub.current_end ? { currentPeriodEnd: new Date(sub.current_end * 1000) } : {}),
          raw: payload,
        },
      ];
    }
    // SUCCEEDED Payment + ensure ACTIVE + mirror current_end (all in one
    // transaction, applier-side) + recover dunning + (re)provision.
    // firstPeriod when paid_count <= 1, the first charge pays for the SAME
    // period the activation already provisioned.
    case 'subscription.charged': {
      if (!sub || !payment) {
        ctx.log.warn({ eventId: providerEventId }, 'subscription.charged missing subscription/payment entity');
        return [];
      }
      return [
        {
          type: 'payment.succeeded',
          providerEventId,
          applicationId,
          providerPaymentId: payment.id,
          providerSubscriptionId: sub.id,
          checkoutSessionId: sub.id,
          requireLocalSubscription: true,
          amount: razorpayWebhookAmount(payment.currency ?? 'INR', payment.amount),
          currency: payment.currency ?? 'INR',
          description: payment.description ?? null,
          firstPeriod: (sub.paid_count ?? 1) <= 1,
          ...(sub.current_end ? { currentPeriodEnd: new Date(sub.current_end * 1000) } : {}),
          ...(typeof sub.plan_id === 'string' && sub.plan_id !== '' && { providerPriceId: sub.plan_id }),
          raw: payload,
        },
      ];
    }
    case 'subscription.cancelled': {
      if (!sub) return [];
      return [
        {
          type: 'subscription.canceled',
          providerEventId,
          applicationId,
          providerSubscriptionId: sub.id,
          checkoutSessionId: sub.id,
          status: 'CANCELED',
          canceledAt: new Date((event.created_at ?? Math.floor(Date.now() / 1000)) * 1000),
          raw: payload,
        },
      ];
    }
    // Razorpay subscriptions run a finite total_count; `completed` fires
    // once all cycles are charged. A natural end, not a cancellation,
    // status EXPIRED emits no outbound lifecycle event (the mirror applier
    // only closes any lingering dunning case).
    case 'subscription.completed': {
      if (!sub) return [];
      return [
        {
          type: 'subscription.canceled',
          providerEventId,
          applicationId,
          providerSubscriptionId: sub.id,
          checkoutSessionId: sub.id,
          status: 'EXPIRED',
          raw: payload,
        },
      ];
    }
    // halted = retries exhausted; pending = a charge failed, Razorpay
    // retrying. Both → PAST_DUE + dunning. When the event carries the
    // failed charge, payment.failed records it (FAILED row + PAST_DUE in
    // one transaction + recordPaymentFailure); the trailing status mirror
    // is then a no-op echo (ensureCaseOpen bumps no counter). Without a
    // payment entity the mirror alone flips the status and opens the case.
    case 'subscription.halted':
    case 'subscription.pending': {
      if (!sub) return [];
      const events: DomainBillingEvent[] = [];
      if (payment) {
        events.push({
          type: 'payment.failed',
          providerEventId,
          applicationId,
          providerPaymentId: payment.id,
          providerSubscriptionId: sub.id,
          checkoutSessionId: sub.id,
          requireLocalSubscription: true,
          amount: razorpayWebhookAmount(payment.currency ?? 'INR', payment.amount),
          currency: payment.currency ?? 'INR',
          description: payment.description ?? null,
          raw: payload,
        });
      }
      events.push({
        type: 'subscription.past_due',
        providerEventId,
        applicationId,
        providerSubscriptionId: sub.id,
        checkoutSessionId: sub.id,
        status: 'PAST_DUE',
        raw: payload,
      });
      return events;
    }
    // One-off purchase (CREDIT pack / perpetual license) via a Payment
    // Link. The local row was created at checkout with
    // metadata.checkoutSessionId = payment-link id; there is no provider
    // subscription. firstPeriod pins the single-period provision to the
    // 'initial' anchor so replays grant nothing twice.
    case 'payment_link.paid': {
      const link = event.payload?.payment_link?.entity;
      if (!link || !payment) {
        ctx.log.warn({ eventId: providerEventId }, 'payment_link.paid missing payment_link/payment entity');
        return [];
      }
      return [
        {
          type: 'payment.succeeded',
          providerEventId,
          applicationId,
          providerPaymentId: payment.id,
          providerSubscriptionId: null,
          checkoutSessionId: link.id,
          requireLocalSubscription: true,
          amount: razorpayWebhookAmount(payment.currency ?? 'INR', payment.amount),
          currency: payment.currency ?? 'INR',
          description: payment.description ?? null,
          firstPeriod: true,
          raw: payload,
        },
      ];
    }
    // One-off purchase on the Rekey checkout page, paid through an Order
    // (createEmbeddedCheckout). It completes exactly like a Stripe one-time
    // session: the completion carries its charge. Razorpay also fires
    // `order.paid` for the order behind every Payment Link; only orders Rekey
    // marked `rekey_checkout: embedded` are taken here, and a Payment Link's
    // purchase is left to `payment_link.paid`.
    case 'order.paid': {
      const order = event.payload?.order?.entity;
      if (!order || !payment) {
        ctx.log.warn({ eventId: providerEventId }, 'order.paid missing order/payment entity');
        return [];
      }
      if (!isEmbeddedOrder(order)) return null;
      if (typeof order.amount !== 'number' || order.amount_paid !== order.amount) {
        ctx.log.warn({ eventId: providerEventId, orderId: order.id }, 'order.paid for an order not paid in full, not fulfilled');
        return [];
      }
      return [
        {
          type: 'checkout.completed',
          providerEventId,
          applicationId,
          checkoutSessionId: order.id,
          providerSubscriptionId: null,
          payment: {
            providerPaymentId: payment.id,
            amount: razorpayWebhookAmount(payment.currency, payment.amount),
            currency: payment.currency ?? null,
            description: payment.description ?? null,
          },
          raw: payload,
        },
      ];
    }
    // A refund's outcome. Razorpay answers a refund request `pending` and
    // reports how it ended here; `refund.created` adds nothing the refund
    // route has not recorded already.
    case 'refund.processed':
    case 'refund.failed': {
      const refund = event.payload?.refund?.entity;
      if (!refund?.payment_id) {
        ctx.log.warn({ eventId: providerEventId }, `${event.event} without a refund entity naming its payment`);
        return [];
      }
      const currency = refund.currency ?? 'INR';
      return [
        {
          type: 'payment.refunded',
          providerEventId,
          applicationId,
          providerPaymentId: refund.payment_id,
          providerRefundId: refund.id,
          refundStatus: event.event === 'refund.processed' ? 'succeeded' : 'failed',
          providerSubscriptionId: null,
          amount: razorpayWebhookAmount(currency, refund.amount),
          currency,
          description: null,
          raw: payload,
        },
      ];
    }
    // The bank decided against the seller. Created, won and under-review disputes move no money here.
    case 'payment.dispute.lost': {
      const dispute = event.payload?.dispute?.entity;
      const paymentId = dispute?.payment_id ?? event.payload?.payment?.entity?.id;
      if (!dispute?.id || !paymentId) {
        ctx.log.warn({ eventId: providerEventId }, 'payment.dispute.lost without a dispute naming its payment');
        return [];
      }
      const currency = dispute.currency ?? 'INR';
      return [
        {
          type: 'payment.refunded',
          providerEventId,
          applicationId,
          providerPaymentId: paymentId,
          providerRefundId: `dispute:${dispute.id}`,
          chargeback: true,
          disputeLost: true,
          providerSubscriptionId: null,
          amount: razorpayWebhookAmount(currency, dispute.amount),
          currency,
          description: null,
          raw: payload,
        },
      ];
    }
    default:
      return null;
  }
}

function isEmbeddedOrder(order: RzpOrderEntity): boolean {
  const notes = order.notes;
  return notes !== null && typeof notes === 'object' && !Array.isArray(notes) && notes.rekey_checkout === 'embedded';
}

export const razorpayModule: ProviderModule = {
  name: 'razorpay',
  display: {
    label: 'Razorpay',
    docsUrl: 'https://razorpay.com/docs/webhooks/',
    // Suggested only, the panel pre-fills "IN" here. `pickProvider` reads the
    // stored row, so India routes to Razorpay only once an operator saves it.
    defaultCountries: ['IN'],
    // Other currencies need international payments activated on the account.
    supportedCurrencies: [...RAZORPAY_SUPPORTED_CURRENCIES],
    preselectedCurrencies: ['INR'],
    priority: 100,
  },
  capabilities: {
    checkout: true,
    // No per-checkout trial on Subscriptions; the plan would need its own
    // intro cycle. Declared false so the discovery contract stays uniform.
    trials: false,
    oneTime: true,
    captureStep: false,
    // No webhook-registration API surface on the provider class, the panel
    // sends operators to the Razorpay dashboard to paste the secret
    // manually (registerWebhook is undefined on RealRazorpayProvider, so
    // auto-config 400s with BILLING_WEBHOOK_AUTOCONFIG_UNSUPPORTED).
    autoWebhookRegister: false,
    // subscription.charged carries the new current_end, the period rotates
    // off the provider's own event, no local advance needed.
    periodRotationEvents: true,
    onlineVerify: false,
    // Razorpay states this cliff as "6 months" and never as a day count, so
    // 180 is an APPROXIMATION here, close enough to warn an operator early,
    // never precise enough to refuse on. Razorpay itself is the authority and
    // answers "Normal refund is not possible for a payment which is more than
    // 6 months old."
    refunds: { partial: true, windowDays: 180 },
    // A Payment Link's amount is ours to set, so a one-off discount is simply
    // a smaller amount. Subscriptions bill straight off the plan: the only
    // discount surface is an Offer (`offer_id`), which is created in the
    // Razorpay dashboard rather than through the API and is not per-checkout,
    // and `addons` only ever ADD to a cycle. Nothing here can take an ad-hoc
    // discount off one period, so the coupon is refused instead.
    discounts: { oneTime: true, recurring: false },
    // Standard Checkout's modal, opened from the page on a subscription or an
    // Order. Never Custom Checkout, which puts card fields in our DOM.
    embeddedCheckout: { recurring: true, oneTime: true },
  },
  browser: CHECKOUT_BROWSER_ORIGINS.razorpay!,
  credentialSchema: [
    {
      key: 'keyId',
      label: 'Key ID',
      secret: false,
      placeholder: 'rzp_live_… / rzp_test_…',
      help: 'Razorpay Dashboard → Settings → API Keys.',
      pattern: { prefix: 'rzp_', message: 'Razorpay `keyId` must start with `rzp_` (live or test).' },
    },
    {
      key: 'keySecret',
      label: 'Key secret',
      secret: true,
      help: 'Shown once when the key pair is generated.',
    },
    {
      key: 'webhookSecret',
      label: 'Webhook secret',
      secret: true,
      help: 'The secret you chose when creating the webhook in Razorpay Dashboard → Settings → Webhooks.',
      webhookRole: 'secret',
    },
  ],
  detectMode(creds) {
    // Razorpay key ids are self-describing; see the Stripe module for why an
    // unrecognised shape is `null` rather than 'test'.
    const keyId = creds.keyId ?? '';
    if (keyId.startsWith('rzp_live_')) return 'live';
    if (keyId.startsWith('rzp_test_')) return 'test';
    return null;
  },
  webhook: {
    resolveApplication,
    verify,
    extractEventId,
    extractEventType(payload: unknown): string {
      return (payload as RazorpayEventPayload).event ?? 'unknown';
    },
    translate,
  },
};

export default razorpayModule;
