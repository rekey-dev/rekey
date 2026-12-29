/**
 * ProviderModule, the self-describing billing-provider contract
 * (docs/specs/billing-provider-modules.md).
 *
 * One provider = one module under `providers/modules/<name>/` implementing
 * this descriptor. The static registry (`registry.ts`) derives everything
 * else from it: the provider-name enum, the generic webhook pipeline route,
 * and (P3/P4) the generic credentials service + discovery endpoints.
 *
 * The OUTBOUND side (`BillingProvider`, ./types.ts) predates this contract and
 * is untouched by it: providers are still constructed by the switch in
 * providers/index.ts. This file is the INBOUND half only, webhook
 * verification and event translation, which the three bespoke route/handler
 * pairs previously each solved differently.
 */

import type { Plan } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { CheckoutBrowserOrigins } from '@rekey.dev/shared-types';

/**
 * A named reason a plan cannot currently be bought through one provider.
 *
 * Shaped like `RekeyError` on purpose, and carried rather than thrown: this
 * describes a plan the operator is looking at, not a request that failed, and
 * the same value has to survive a trip through JSON to the panel.
 */
export interface PlanCheckoutBlocker {
  code: string;
  message: string;
  fix: string;
}

/**
 * One credential input field. The generic credentials service (P3) builds
 * its zod schema from these; the panel (P4) renders the form from them.
 * `key` MUST match the JSON key stored in the encrypted credential blob
 * today, the whole point is zero data migration.
 */
export interface CredentialField {
  key: string;
  label: string;
  /** true → password input in the panel, never echoed by any API response. */
  secret: boolean;
  optional?: boolean;
  placeholder?: string;
  help?: string;
  /** Shape validation ('sk_', 'whsec_', 'rzp_'…) with an operator-readable message. */
  pattern?: { prefix?: string; regex?: string; message: string };
  /**
   * Marks the field that makes inbound webhooks verifiable, a signing
   * secret (Stripe/Razorpay) or a provider-side webhook id (PayPal).
   * Unifies the webhookSecret-vs-webhookId divergence for
   * `hasWebhookConfigured` and the pipeline's 503 gate.
   *
   * AT MOST ONE field per module may carry this (registry-integrity test
   * enforces it, the pipeline's gate checks a single field by design).
   * `optional` on the same field refers to the initial credential save
   * only; an empty webhookRole field still 503s inbound webhooks until set.
   */
  webhookRole?: 'secret' | 'id';
}

/**
 * The slice of an inbound webhook request a module may read. `payload` is
 * the JSON-parsed body; `rawBody` is the exact bytes for HMAC verification
 * (any reserialization breaks the signature).
 */
export interface RawWebhookReq {
  rawBody: string;
  headers: Record<string, string | string[] | undefined>;
  params: { provider?: string; slug?: string };
  payload: unknown;
  /**
   * The sender's address when lib/client-ip.ts can vouch for it, else null.
   * Behind a proxy that is not identified, the socket peer is the proxy, so
   * an address check must treat null as "unknown", never as a mismatch.
   */
  clientIp?: string | null;
}

/**
 * Signature-verification outcome. A failure carries the error envelope
 * fields the pipeline turns into a 401, modules never touch the reply.
 */
export type VerifyResult =
  | { ok: true }
  /**
   * `statusCode` defaults to 401 (the signature did not check out). A module
   * whose verification is ONLINE sets 503 when the failure was its inability
   * to REACH the provider, a different fact, and one the provider must be
   * told correctly or it will disable the endpoint for our outage.
   */
  | { ok: false; statusCode?: number; code: string; message: string; fix?: string };

/**
 * Application scoping reference. Normalizes the divergence: Stripe resolves
 * from the URL slug (falling back to payload `metadata.applicationId`),
 * Razorpay/PayPal from the URL slug. The pipeline resolves either to an
 * Application row.
 */
export type AppRef = { applicationId: string } | { slug: string };

/**
 * Local subscription statuses (mirrors the Prisma enum literals). Declared
 * here so modules/appliers don't depend on the generated client's enum
 * export shape.
 */
export type LocalSubscriptionStatus =
  | 'ACTIVE'
  | 'TRIALING'
  | 'PAST_DUE'
  | 'CANCELED'
  | 'EXPIRED'
  | 'PENDING';

interface DomainEventBase {
  /** Provider's event id, the idempotency key stored in `webhook_events`. */
  providerEventId: string;
  /**
   * The Application this event targets. For Stripe this comes from payload
   * `metadata.applicationId` (the historical scoping model, see
   * webhooks/AGENTS.md); for slug-scoped providers it's the route-resolved
   * application.
   */
  applicationId: string;
  /** The full provider payload, for metadata/debugging. Never re-verified. */
  raw: unknown;
}

export interface CheckoutCompletedEvent extends DomainEventBase {
  type: 'checkout.completed';
  /** Provider checkout-session id, matches local `metadata.checkoutSessionId`. */
  checkoutSessionId: string;
  providerSubscriptionId: string | null;
  /**
   * Period anchor carried by the provider's activation payload (Razorpay
   * `current_end`). `undefined` = leave the column untouched (Stripe/PayPal
   * activations don't carry one); written in the same update as the
   * ACTIVE flip.
   */
  currentPeriodEnd?: Date;
  /**
   * Whether the activation provisions the subscription's FIRST period
   * (anchor 'initial'). Default true, the historical checkout semantics.
   * PayPal's ACTIVATED port sets false so a reactivation provisions against
   * the CURRENT period anchor exactly as the bespoke handler did (for a
   * fresh activation `currentPeriodEnd` is null and both spellings anchor
   * 'initial').
   */
  firstPeriod?: boolean;
  /**
   * The email address the provider collected from the payer. Read only for a
   * guest checkout, to decide whose purchase it is. The provider asked for it
   * and did not prove the payer owns it.
   */
  payerEmail?: string;
  /**
   * The charge this completion settled, when the completion payload carries
   * it. Present for ONE-TIME checkouts (Stripe `mode: 'payment'`, where the
   * session reports `payment_intent`, `amount_total` and `payment_status`);
   * absent for recurring ones, whose money arrives on a separate invoice
   * event.
   *
   * It exists because one-time revenue had no `Payment` row anywhere. Stripe
   * emits no invoice for `mode: 'payment'`, and the deployment's webhook
   * registration subscribes to invoice events only, so a completed credit
   * pack granted the credits and recorded no payment at all. Rather than
   * subscribe `payment_intent.succeeded` (which also fires for every invoice
   * payment, carries no link back to the local row, and would have to be
   * de-duplicated against `invoice.paid`), the completion event that already
   * routes to the right subscription carries the charge.
   */
  payment?: {
    providerPaymentId: string;
    /** Smallest currency unit, passed through UNVALIDATED, see `safeAmount`. */
    amount: number | null | undefined;
    currency: string | null;
    description: string | null;
    /**
     * The provider's id for the product or price charged, when the payment
     * names exactly one. The charge must then be for a price of the plan the
     * checkout was opened for, so a payment for some other product the buyer
     * could pay with Rekey's metadata attached does not complete it.
     */
    providerPriceId?: string;
    /**
     * Every product the payment paid for, by the provider's id, for a provider
     * whose plans can be mapped to a product (see `ProviderModule.mappedProduct`).
     */
    providerProductIds?: string[];
    /** The tax inside `amount`, when the provider worked it out. */
    taxAmount?: number;
  };
}

/**
 * A one-time order the buyer approved but the provider does NOT capture
 * automatically (PayPal Orders v2, capabilities.captureStep). The applier
 * captures via the module's provider, then completes fulfillment (ACTIVE +
 * provision). Kept separate from `checkout.completed` because capture is a
 * provider API call and may legitimately leave the row PENDING.
 */
export interface CheckoutApprovedEvent extends DomainEventBase {
  type: 'checkout.approved';
  /** Provider order id, matches local `metadata.checkoutSessionId`. */
  checkoutSessionId: string;
  /** Registry name of the emitting module, for the capture provider lookup. */
  provider: string;
}

/**
 * A checkout the buyer finished whose delayed payment then failed (Stripe
 * `checkout.session.async_payment_failed`, a bank debit that bounced). The
 * applier closes the checkout and gives its reservations back; nothing was
 * activated, so nothing is revoked.
 */
export interface CheckoutPaymentFailedEvent extends DomainEventBase {
  type: 'checkout.payment_failed';
  /** Provider checkout-session id, matches the CheckoutSession row. */
  checkoutSessionId: string;
  /** The provider subscription the session created, which the applier cancels. Null for a one-time session. */
  providerSubscriptionId: string | null;
}

interface PaymentEventBase extends DomainEventBase {
  providerPaymentId: string;
  providerSubscriptionId: string | null;
  /**
   * Additional local-row matcher: providers whose checkout stored the
   * provider object id in `metadata.checkoutSessionId` (Razorpay, the
   * subscription id for recurring plans, the payment-link id for one-offs)
   * set this so events match rows that predate `providerSubId` persistence.
   * The appliers OR it with the `providerSubId` match; absent (Stripe,
   * PayPal) the lookup is exactly the historical `providerSubId`-only query.
   */
  checkoutSessionId?: string;
  /**
   * When true, the applier records nothing unless a local subscription
   * matched (Razorpay's historical posture, its bespoke handler dropped
   * unmatched events instead of writing an unlinked Payment row). Absent
   * (Stripe, PayPal) an unmatched payment is still recorded, unlinked.
   */
  requireLocalSubscription?: boolean;
  /**
   * Raw amount in the smallest currency unit, passed through UNVALIDATED,
   * the applier's `safeAmount` gate (finite/integer/≥0/≤cap) decides whether
   * to record or log-and-drop, preserving the poisoned-row protections.
   */
  amount: number | null | undefined;
  /**
   * The amount as the provider wrote it, for a provider that does not report
   * the smallest unit (PayPal sends "12.34"). Quoted in the billing log when
   * `amount` cannot be recorded; absent, `amount` itself is quoted.
   */
  reportedAmount?: string;
  currency: string | null;
  description: string | null;
  /**
   * The provider's id for the price this charge bills: the Stripe price id of
   * the invoice's subscription lines, the Razorpay plan id of the charged
   * subscription. Set only when the payload names exactly one. The applier
   * still records a succeeded payment whose id is not the one registered for
   * the subscription's price, and flags it on the webhook receipt; absent,
   * nothing is compared.
   */
  providerPriceId?: string;
}

export interface PaymentSucceededEvent extends PaymentEventBase {
  type: 'payment.succeeded';
  /** When the provider sent this, by its clock. A failure sent before it is stale once this is applied. */
  providerObservedAt?: Date;
  /** The provider's own page for this charge (invoice or receipt), shown to the payer as their receipt. */
  receiptUrl?: string;
  /** What the provider took off this charge, in `currency`'s smallest unit. Absent when it does not say. */
  discountAmount?: number;
  /** Rekey's coupon that came off this charge, for a coupon that comes off renewals too. */
  discountCouponId?: string;
  /** The tax inside `amount`, when the provider worked it out. */
  taxAmount?: number;
  /**
   * True when this payment pays for the subscription's FIRST period (Stripe
   * `billing_reason: subscription_create`, Razorpay `paid_count <= 1`). The
   * entitlements provision then anchors on 'initial' so it collides with the
   * checkout-time grant instead of double-granting (webhooks don't arrive in
   * order).
   */
  firstPeriod: boolean;
  /**
   * The charge came from a change to a running subscription (Stripe
   * `billing_reason: subscription_update`), so the applier reads the plan it is
   * on now before judging it.
   */
  subscriptionChanged?: true;
  /**
   * The charge only settles part of a period already provisioned: every line
   * is a proration. It grants no credits of its own; the plan change did.
   */
  prorationOnly?: true;
  /**
   * New period anchor carried on the charge itself (Razorpay `current_end`).
   * `undefined` = leave the column untouched. Written INSIDE the payment
   * transaction (a committed charge must never be stranded from its period
   * change), before the post-commit re-provision reads the row back, so the
   * renewal grant anchors on the NEW period, as the bespoke handler did.
   */
  currentPeriodEnd?: Date;
  /**
   * What makes this renewal's grant its own, for a provider whose payment does
   * not carry the period it pays for (Dodo Payments: the payment and the
   * subscription's new billing date arrive in separate, unordered events).
   * The entitlements anchor on it instead of the mirrored `currentPeriodEnd`,
   * which may not have moved yet. Unset: anchor on the period as before.
   */
  periodRef?: string;
  /**
   * The payment belongs to a subscription whose checkout has not been applied
   * yet (Stripe's first invoice can arrive before `checkout.session.completed`
   * or `async_payment_succeeded`). When no local subscription matches, the
   * applier throws instead of filing it as unapplied, so the event answers 500
   * and the provider redelivers it after the checkout lands.
   */
  deferUntilLinked?: boolean;
}

export interface PaymentFailedEvent extends PaymentEventBase {
  type: 'payment.failed';
  /** When the provider sent this, by its clock. See `SubscriptionStatusEvent.providerObservedAt`. */
  providerObservedAt?: Date;
}

/**
 * Money returned against a recorded payment. `amount` is THIS refund; a
 * provider that reports a running total instead (Stripe's
 * `charge.amount_refunded`) sets `refundedTotal`, which the applier takes as
 * the new cumulative figure rather than adding to it.
 */
export interface PaymentRefundedEvent extends PaymentEventBase {
  type: 'payment.refunded';
  refundedTotal?: number;
  /** The provider's id for this one refund, when the payload names it. A refund id is recorded once. */
  providerRefundId?: string;
  /** How far this one refund has got. Absent means it went through. */
  refundStatus?: ProviderRefund['status'];
  /**
   * The money was taken back by a chargeback or a reversal, not refunded by
   * anyone. Recorded like a refund, and it ends nothing the payment bought.
   */
  chargeback?: true;
  /**
   * With `chargeback`: the provider has decided the dispute against the
   * seller, so the money is not coming back. A full one ends what the payment
   * bought, as a full refund does. A reversal that can still be overturned
   * leaves this unset.
   */
  disputeLost?: true;
  /**
   * Every refund the payload lists against the payment (Stripe's
   * `charge.refunds`). Each is recorded under its own id. When
   * `refundedTotal` is larger than they add up to, the rest is recorded as one
   * more refund with no id.
   */
  refunds?: ProviderRefund[];
}

/** One refund as a provider's payload lists it. */
export interface ProviderRefund {
  providerRefundId: string;
  /** Smallest currency unit, passed through UNVALIDATED like every event amount. */
  amount: number | null | undefined;
  status?: 'pending' | 'succeeded' | 'failed';
}

/**
 * Subscription status mirror. The `status` field is AUTHORITATIVE, appliers
 * key every DB write, outbound emission, and dunning call off it; the event
 * `type` only picks the applier. This is deliberate: Stripe's
 * `customer.subscription.updated` can map to local statuses (EXPIRED,
 * PENDING) that have no first-class domain event, and dropping those would
 * change the absolute-mirror behavior the July-audit tests pin. Translate
 * buckets them under the nearest lifecycle type (EXPIRED → canceled,
 * PENDING → past_due); appliers emit outbound events only for
 * ACTIVE/CANCELED/PAST_DUE statuses, exactly as before.
 *
 * `currentPeriodEnd`/`cancelAt`/`canceledAt`: `undefined` = leave the column
 * untouched; `null`/value = write it. (subscription.updated writes all
 * three, absolute; subscription.deleted writes only canceledAt.)
 */
export interface SubscriptionStatusEvent extends DomainEventBase {
  type: 'subscription.activated' | 'subscription.canceled' | 'subscription.past_due';
  providerSubscriptionId: string;
  /** See PaymentEventBase.checkoutSessionId, same OR-matcher, same rules. */
  checkoutSessionId?: string;
  /**
   * Absent = leave the status column untouched and mirror only the timestamp
   * fields. The one use is a cancellation SCHEDULED for a future date by a
   * sender whose payload does not say what the subscription's status is now:
   * inventing ACTIVE for it would resurrect a PAST_DUE row, announce a
   * reactivation and close its dunning case as recovered. Every hosted
   * module knows the real status and sets it.
   */
  status?: LocalSubscriptionStatus;
  /** The one provider price the subscription bills, when the payload names it. A price of another plan moves the local row. */
  providerPriceId?: string;
  currentPeriodEnd?: Date | null;
  /**
   * When the trial ends, for a subscription the provider is running a trial
   * on. Mirrored so the panel can say "trial ends in 4 days" and so a
   * converted trial stays reportable, the status moves to ACTIVE, and
   * without the date nothing records that the customer arrived via a trial.
   */
  trialEndsAt?: Date | null;
  cancelAt?: Date | null;
  canceledAt?: Date | null;
  /**
   * True when `canceledAt` is the SENDER's clock (an external event's
   * `occurredAt` or `effectiveAt`) rather than Rekey's receipt time. Only a
   * sender-dated cancellation can be ordered against a sender-dated
   * activation; comparing two different clocks could refuse a genuine one.
   */
  canceledAtFromSender?: boolean;
  /**
   * The event is for a subscription whose checkout is Rekey's but has not
   * been applied yet. When no local subscription matches, the applier throws
   * instead of dropping it, so the provider redelivers it after the checkout
   * lands. Without it, a cancellation that arrives before the first payment
   * is lost and the payment then activates a subscription the provider ended.
   */
  deferUntilLinked?: boolean;
  /**
   * When the provider observed the state this event carries, by its own clock,
   * for a provider that redelivers old snapshots out of order (Dodo Payments
   * retries the original body for up to 37 hours). An event older than the
   * last one applied to the subscription is stale and changes nothing, so a
   * retried `on_hold` cannot undo a recovery. Unset: no ordering, as before.
   */
  providerObservedAt?: Date;
}

/**
 * Advance the local billing period by one plan interval (calendar-aware).
 * First-class replacement for the PayPal-only `advanceBillingPeriod`
 * workaround, providers that never emit a period-rotation event
 * (capabilities.periodRotationEvents: false) translate their renewal
 * payment into this. Stripe doesn't need it (subscription.updated carries
 * the new `current_period_end` directly).
 */
export interface SubscriptionPeriodAdvancedEvent extends DomainEventBase {
  type: 'subscription.period_advanced';
  providerSubscriptionId: string;
  /**
   * When set, the rotation is PAYMENT-DERIVED (PayPal: a renewal sale, not
   * a native period event) and the applier applies the renewal gate the
   * bespoke handler had: advance only if this provider payment id is not
   * yet recorded (a replayed sale must not advance twice) AND a prior
   * SUCCEEDED payment exists for the subscription (the first sale funds the
   * period the activation already provisioned). Absent → unconditional
   * advance, the original P1 contract.
   */
  providerPaymentId?: string;
}

/**
 * A subscription sold somewhere Rekey did not run the checkout: the
 * activate-or-create event.
 *
 * Every other event here names a row Rekey already holds, matched by a
 * checkout session it issued or a provider subscription id it stored. A
 * billing system Rekey never called has neither, so its activation has to
 * carry what a checkout would have established: who bought (by end-user id,
 * or by email, which the applier creates when unknown), which plan, and the
 * sender's own subscription id so later status events find the row.
 *
 * Applied through `subscriptionGrantsService` with the provider bound onto
 * the row, so the status mirror and the payment appliers work on it exactly
 * as they do on a Stripe subscription. Posting it again is safe: a replay
 * changes nothing, a later `currentPeriodEnd` is a renewal, a PAST_DUE row
 * recovers, and a different plan under the same subscription id is a plan
 * change (the old row is cancelled).
 */
export interface SubscriptionGrantedEvent extends DomainEventBase {
  type: 'subscription.granted';
  /** Registry name of the emitting module, stamped as `Subscription.provider`. */
  provider: string;
  /** The sender's subscription id, stamped as `providerSubId`. */
  providerSubscriptionId: string;
  planSlug: string;
  subscriber: { endUserId: string } | { email: string; emailVerified?: boolean };
  /** Beneficiary org, for Applications that bill per organization. */
  organizationId?: string;
  /**
   * `undefined` = open-ended (a grant with no term), `null` = explicitly
   * open-ended, a Date = the term. A Date in the past is stale news and the
   * applier ignores the event.
   */
  currentPeriodEnd?: Date | null;
  trialEndsAt?: Date | null;
  /**
   * The currency the sender bills this subscription in. A subscription the
   * event creates, or one that has no price yet, takes the plan's price in
   * it. A currency the plan has no price in is noted and otherwise ignored:
   * the subscription is still activated and follows the plan's default price.
   */
  currency?: string;
  /**
   * When the sender says the activation happened. An activation at or before
   * a cancellation already applied to the same subscription id is stale and
   * does not reopen it. Absent = no ordering information.
   */
  occurredAt?: Date;
}

/** A dispute (chargeback) was opened against a payment, or the seller lost one. */
export interface PaymentDisputedEvent {
  type: 'payment.disputed';
  providerEventId: string;
  applicationId: string;
  providerPaymentId: string;
  providerDisputeId: string;
  outcome: 'opened' | 'lost';
  amount: number | null;
  currency: string | null;
  reason: string | null;
  respondBy: Date | null;
  raw: unknown;
}

/**
 * The normalized inbound event set. Modules translate provider payloads
 * into these; core (`webhooks/apply.ts`) owns what happens next. Status
 * maps and provider payload shapes die inside modules.
 */
export type DomainBillingEvent =
  | SubscriptionGrantedEvent
  | CheckoutCompletedEvent
  | CheckoutApprovedEvent
  | CheckoutPaymentFailedEvent
  | PaymentSucceededEvent
  | PaymentFailedEvent
  | PaymentRefundedEvent
  | PaymentDisputedEvent
  | SubscriptionStatusEvent
  | SubscriptionPeriodAdvancedEvent;

/** Context threaded into `translate`. */
export interface TranslateCtx {
  log: FastifyBaseLogger;
  /**
   * The route-resolved application id, for slug-scoped providers whose
   * payloads don't carry it. Null when translation happens outside the
   * pipeline (compatibility shims). Stripe ignores it, its scoping model
   * reads payload metadata (never guess; see webhooks/AGENTS.md).
   */
  applicationId: string | null;
  /**
   * The pipeline-extracted provider event id, for providers whose event id
   * is NOT in the payload (Razorpay: the `x-razorpay-event-id` header).
   * Payload-carried ids (Stripe, PayPal) don't need it.
   */
  providerEventId?: string;
  /**
   * The decrypted credentials that verified this request, in the mode the
   * event was checked against, for a translator that has to ask the provider
   * for something the payload no longer carries (Stripe: the invoice behind a
   * refunded charge from `2025-03-31.basil` on). Absent outside the pipeline.
   */
  credentials?: Readonly<Record<string, string>>;
}

/** Context threaded into `verify`, the credential row's test/live mode. */
export interface VerifyCtx {
  /** Sandbox vs live, for online verifiers with per-mode base URLs (PayPal). */
  mode: 'test' | 'live';
}

/**
 * The self-describing provider module. See the spec for field-by-field
 * rationale; the registry CI test asserts `name` equals the directory name.
 */
export interface ProviderModule {
  /** 'stripe', must equal the directory name under providers/modules/. */
  name: string;
  display: {
    label: string;
    /** Provider setup guide for operators. */
    docsUrl: string;
    /**
     * SUGGESTED geo-routing values, surfaced through the discovery projection so
     * the panel can pre-fill the credential form. `pickProvider` never reads
     * these, it routes purely on what is stored on the credential row.
     */
    defaultCountries: string[];
    /**
     * Every currency this provider can charge at all, from its own published
     * list, or `'all-sellable'` when that is every currency a Rekey price may
     * be in. What one account can really charge depends on the account, so
     * the stored row is the operator's statement.
     */
    supportedCurrencies: string[] | 'all-sellable';
    /**
     * What an account can usually charge without further setup. A credential
     * row saved without a currency list starts with these, and the panel
     * ticks them for a new row. Never empty: a row with no currency is used
     * for no checkout, and only an operator may choose that.
     */
    preselectedCurrencies: string[];
    priority: number;
  };
  capabilities: {
    /**
     * Whether buyers can be sent to this provider to pay.
     *
     * Every hosted processor says true. An inbound-only module says false:
     * it fronts a billing system Rekey never calls, which reports what it
     * sold by posting events. The geo router skips such a module, the
     * public provider list omits it, and `getProviderForApplication` hands
     * back a provider whose outbound calls refuse with a named error.
     *
     * Required rather than optional-and-fail-closed like `trials`: the
     * three built-in modules predate the field and all host a checkout,
     * and a required boolean makes a new module state the fact rather
     * than inherit a default in either direction.
     */
    checkout: boolean;
    /** Supports one-time checkouts. */
    oneTime: boolean;
    /** Needs an explicit capture step (PayPal Orders v2). */
    captureStep: boolean;
    /** Can create its own webhook endpoint via API (Razorpay: no). */
    autoWebhookRegister: boolean;
    /** Emits a native period-advance event (PayPal: no). */
    periodRotationEvents: boolean;
    /**
     * Signature check calls the provider's API (PayPal). Drives the
     * pipeline's CENTRALIZED test-skip: only online verification is skipped
     * under NODE_ENV=test, offline HMAC providers verify even in tests
     * (tests sign their fixtures).
     */
    onlineVerify: boolean;
    /**
     * Whether the provider can apply an ad-hoc, per-checkout coupon discount.
     * Split by flow because these are genuinely different API surfaces: a
     * provider whose one-off charge amount is ours to set discounts that
     * trivially, and may still have no way to take a single-period discount
     * on a recurring subscription (PayPal, Razorpay, see their descriptors).
     *
     * OPTIONAL, and absent means **cannot**. The field postdates the three
     * built-in modules and the contract is on its way to third parties
     * (`@rekey.dev/provider-kit`, see the spec's v2 section), so a module that
     * says nothing must not be handed a discount it will silently drop and
     * bill full price for. Fail-closed here costs a refused checkout;
     * fail-open costs the buyer money.
     */
    /**
     * Whether the provider can start a subscription in a free trial that it
     * converts to a charge on its own.
     *
     * OPTIONAL, and absent means **cannot**, for the same reason as
     * `discounts`: a module that says nothing must not be handed a trial it
     * will silently drop. Dropping one charges the buyer today for something
     * the pricing page told them was free for fourteen days, a chargeback and
     * a support ticket, not a rendering bug.
     *
     * Not split by flow: a trial only makes sense on a recurring subscription.
     * There is nothing for a one-off charge to convert into.
     */
    trials?: boolean;
    discounts?: {
      /** One-off charges, CREDIT packs and perpetual LICENSE purchases. */
      oneTime: boolean;
      /** A FIRST-PERIOD-ONLY discount on a recurring subscription. */
      recurring: boolean;
      /** A percentage off several payments of a subscription, or all of them. Absent means cannot. */
      multiplePayments?: boolean;
    };
    /**
     * Whether the provider can pay a captured charge back, and on what terms.
     *
     * OPTIONAL, and absent means **cannot**, for the same reason as
     * `discounts` and `trials`. The cost of guessing wrong is higher here
     * though: an operator who is shown a refund button for a provider that
     * cannot refund will have already told a customer their money is coming
     * back before anything fails.
     *
     * A module that declares this MUST implement `refundPayment` on its
     * provider, `provider-refunds.test.ts` asserts the two agree, so the
     * declaration cannot drift away from the capability.
     */
    refunds?: {
      /** Refunds of less than the captured amount. All three support them. */
      partial: boolean;
      /**
       * Days after the charge beyond which the provider refuses to refund it,
       * or `null` where none is documented.
       *
       * ADVISORY, for warning an operator early, the provider is the only
       * authority and will refuse on its own. Treating this as the truth would
       * be wrong in both directions: it is approximate where a provider states
       * the limit in months rather than days, and a provider can refuse a
       * charge well inside the window for reasons of its own (the funding
       * source is gone, the buyer's bank will not take it).
       */
      windowDays: number | null;
    };
    /**
     * Whether the Rekey-hosted checkout page can take payment through this
     * provider, per flow. A module that declares it MUST implement
     * `createEmbeddedCheckout` on its provider.
     *
     * OPTIONAL, and absent means **cannot**: the checkout is served on the
     * provider's own page (or refused, per the Application's failure
     * behaviour), never on a page that cannot take the payment.
     */
    embeddedCheckout?: {
      recurring: boolean;
      oneTime: boolean;
    };
    /**
     * The provider hosts a one-time checkout page that asks the payer for
     * their email address, and its `checkout.completed` carries that address
     * as `payerEmail`. A module that declares it MUST implement
     * `createGuestCheckout` on its provider.
     *
     * OPTIONAL, and absent means **cannot**: a guest checkout is refused with
     * `BILLING_GUEST_CHECKOUT_UNSUPPORTED`.
     */
    guestCheckout?: true;
    /**
     * Every charge is exactly the price Rekey sent: no proration, no discount
     * Rekey did not apply. A charge for any other amount, first payment or
     * renewal, is recorded unverified and grants nothing.
     *
     * OPTIONAL, and absent means the appliers allow the band they allow every
     * provider. Declare it only where a lower amount can mean a discount
     * applied at the provider that Rekey never priced (a Tebex coupon or gift
     * card on a caller-priced package).
     */
    chargesExactPrice?: boolean;
    /**
     * Every price, the default one and one-time ones included, is a provider
     * object registered once and stored on the price row. Absent, the default
     * price registers where it always has and a one-time purchase charges an
     * inline amount.
     */
    registersEveryPrice?: boolean;
  };
  /**
   * Browser origins the provider's embedded component needs, per payment
   * mode. The checkout page's Content-Security-Policy is built from this, so
   * the page loads scripts and frames from this provider and nobody else.
   * Required whenever `capabilities.embeddedCheckout` is declared.
   */
  browser?: Readonly<Record<'test' | 'live', CheckoutBrowserOrigins>>;
  /**
   * Why a buyer cannot be sent to this provider's checkout for this plan, or
   * `null` when they can.
   *
   * Answers the one question an operator cannot answer by looking at the plan:
   * *is this thing actually buyable?* A plan that was never registered with an
   * eager provider looks identical to a working one everywhere it is shown. It
   * is listed, it is `active`, the pricing page renders a Buy button, and the
   * only symptom arrives when a buyer clicks and gets a 409.
   *
   * The gap this closes is an ordering trap, not an exotic one: plans register
   * at creation time, so any plan created BEFORE its Application had provider
   * credentials has no price behind it and stays that way forever. Configuring
   * the provider afterwards does not reach back and fix them. That ordering is
   * the common one over MCP, where creating an application and a plan is two
   * quick calls and pasting a provider secret is a trip to another surface.
   *
   * OPTIONAL, and absent means **no blocker**, the deliberate opposite of the
   * fail-closed reading `trials` and `discounts` take, because the two
   * directions cost different things here. This method does not gate a
   * checkout; `createCheckoutSession` still refuses on its own. It only decides
   * whether we WARN. A wrong "blocked" cries wolf on every PayPal and Razorpay
   * plan, which register lazily on first checkout and are perfectly buyable;
   * a wrong "fine" costs a warning that the checkout itself will still raise.
   *
   * Implement it in any module that registers plans eagerly.
   */
  planCheckoutBlocker?(
    plan: Pick<Plan, 'applicationId' | 'slug' | 'metadata' | 'registrationStatus' | 'registrationError'>,
  ): PlanCheckoutBlocker | null;
  credentialSchema: CredentialField[];
  /** Escape hatch for cross-field rules the declarative schema can't express. */
  validateCredentials?(creds: Record<string, string>): void;
  /**
   * Add fields only the server writes, after validation and before storage.
   * `creds` holds only `credentialSchema` keys, so a client cannot set them.
   */
  stampCredentials?(creds: Record<string, string>, stored: Record<string, unknown> | null, now: Date): Record<string, string>;
  /**
   * The product at the provider a plan is sold as, when the operator mapped
   * the plan to one that already exists there (a Tebex package), else null.
   * A charge for that plan must then be for that one product and nothing
   * else: a buyer who can edit their basket could otherwise swap in another
   * product of the same price and keep Rekey's checkout id on the payment.
   */
  mappedProduct?(plan: Pick<Plan, 'metadata'>): string | null;
  /**
   * Read the sandbox/live mode OUT OF THE KEY MATERIAL itself (Stripe
   * `sk_live_`/`sk_test_`, Razorpay `rzp_live_`/`rzp_test_`).
   *
   * Tri-state on purpose:
   *   - `'test'` / `'live'`, the credential says which it is. **Authoritative.**
   *     `credentials.service` stores this and rejects any contradicting
   *     operator-supplied label; an operator cannot relabel a live key as
   *     test, because the label is not what the provider SDK reads, the key
   *     is. A label allowed to disagree with the key would make everything
   *     downstream of `mode` a lie: the panel's test/live badge, the revenue
   *     stats, dunning, and PayPal's sandbox-vs-live base-URL choice.
   *   - `null`, the shape carries no marker and we genuinely cannot tell.
   *     Only then does an explicit `mode` decide, defaulting to `'test'`.
   *
   * Omit the hook entirely when the provider's credentials never carry a
   * marker (PayPal: a sandbox client id is indistinguishable from a live one).
   * Returning `'test'` for "unrecognised" would be a lie with teeth, it is
   * exactly the conflation that let a live key be stored as test.
   */
  detectMode?(creds: Record<string, string>): 'test' | 'live' | null;
  // NO `createProvider` here. The spec sketched one so a module could own its
  // outbound construction too, but the switch in providers/index.ts
  // (`getProviderForApplication`) was never migrated onto it, so all three
  // implementations sat unreachable for the life of the contract, a second,
  // silently-diverging way to build a provider. If the factory is ever moved
  // into the modules, add it back then, with a call site.
  webhook: {
    resolveApplication(req: RawWebhookReq): AppRef;
    /** Async → covers PayPal's online verify. Skipping is the PIPELINE's call. */
    verify(req: RawWebhookReq, creds: Record<string, string>, ctx: VerifyCtx): Promise<VerifyResult>;
    /**
     * The provider event id used for durable idempotency. `req` is provided
     * for providers whose id rides outside the payload (Razorpay's
     * `x-razorpay-event-id` header); payload-envelope providers ignore it.
     */
    extractEventId(payload: unknown, req?: RawWebhookReq): string;
    /**
     * The provider's own event-type string, persisted to
     * `webhook_events.event_type` for storage parity with the bespoke
     * routes. (Contract addition over the spec: the spec's pipeline needs
     * it for the idempotency insert but didn't name it.)
     */
    extractEventType(payload: unknown): string;
    /**
     * The mode the provider says this event was produced in, for providers
     * whose payload states it (Stripe `livemode`). The pipeline refuses an
     * event whose mode contradicts the credential that verified it. Omitted,
     * or null for a payload that does not say, and nothing is compared.
     */
    eventMode?(payload: unknown): 'test' | 'live' | null;
    /**
     * True when this provider's renewal payment names its subscription and
     * not the price it bills (PayPal's sale). The pipeline then reads the
     * subscription from the provider and puts its plan id on the payment
     * event as `providerPriceId`, so the applier can hold the charge to the
     * price the subscription is on.
     */
    renewalPriceFromSubscription?: boolean;
    /**
     * The body a provider requires in a 200 reply to this event, in place of
     * Rekey's `{received, processed, eventId}` acknowledgement, or null for the
     * standard one. Tebex validates an endpoint by expecting `{id}` back.
     * Called only after the signature has verified, and only for 200 replies.
     */
    acknowledgement?(payload: unknown): Record<string, unknown> | null;
    /**
     * null = unhandled event type (logged + acked, receipt marked). May be
     * async for a module that needs a provider read to finish translating;
     * a throw answers 500 so the provider retries.
     */
    translate(
      payload: unknown,
      ctx: TranslateCtx,
    ): DomainBillingEvent[] | null | Promise<DomainBillingEvent[] | null>;
  };
}
