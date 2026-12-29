/**
 * Outbound webhook event registry.
 *
 * Each event has a stable string key (mirrored from Clerk/better-auth for
 * familiarity) and a payload schema. The dispatcher in `webhooks.service`
 * fans out to every WebhookEndpoint whose `events` array contains the
 * event type OR the wildcard `"*"`.
 *
 * Customers should treat the wire payload's `eventId` field as the
 * idempotency key, retries from our delivery worker reuse the same id,
 * so deduping on the consumer side is one cheap upsert.
 */

/**
 * Every event this deployment can emit. **One declaration, deliberately.**
 *
 * This used to be two, a string-literal union and a matching array, and
 * nothing derived one from the other or checked that they agreed. That is a
 * trap with an unusually quiet failure: adding to the union alone type-checks
 * everywhere, and then `isKnownWebhookEvent` returns false for the new type, so
 * `enqueueEvent` returns `[]` without an error and the event is simply never
 * delivered. It also silently drops the name from the `events` enum on
 * webhook-endpoint creation, so a customer cannot even subscribe to it. It
 * happened while adding `subscription.entitlements_updated`, and the fix is
 * structural rather than a parity test: with the type DERIVED from the array,
 * the two cannot disagree because there is no longer a second thing to keep in
 * step.
 *
 * `as const` is what makes that work, without it the array widens to
 * `string[]` and `WebhookEventType` becomes `string`, which would silently
 * disable the compile-time checking on every emit site in the codebase.
 */
export const KNOWN_WEBHOOK_EVENTS = [
  'user.created',
  'user.updated',
  // Onboarding marked complete, once per user, after every required profile
  // field was answered (docs/profile-fields.md).
  'user.onboarding_completed',
  // Onboarding skipped, once per user, never after completion. Recorded only:
  // Rekey gates nothing on it.
  'user.onboarding_skipped',
  'user.deleted',
  // GDPR erasure (roadmap §10). Distinct from `user.deleted`: the end-user is
  // tombstoned (PII/auth hard-deleted, financial rows retained anonymized) and
  // can never authenticate again, consumers should propagate the erasure to
  // their own copies of the user's PII. Payload: `data.user` (id + erasedAt).
  'user.erased',
  // Operator ban and its lifting. Payload: `data.user` (id + bannedAt, null on
  // unban) and, on ban, `data.sessionsRevoked`. Never the operator's reason.
  'user.banned',
  'user.unbanned',
  // One per real sign-in (password, magic link, OAuth, passkey, MFA
  // completion), written with the session's refresh row. Never for a refresh
  // or an organization switch, which re-mint a session rather than start one.
  // `data.firstSignIn` is true for the first session the user ever gets;
  // `data.platform` and `data.country` say where it came from.
  'session.created',
  'session.revoked',
  'mfa.enabled',
  'mfa.disabled',
  'password.changed',
  'email.verified',
  // Billing lifecycle, emitted from the Stripe/PayPal inbound-webhook
  // handlers when LOCAL state actually transitions (a provider-event replay
  // that changes nothing emits nothing). A provider retry after a 5xx on our
  // side may still re-emit; consumers must dedupe on the envelope's eventId.
  'subscription.activated',
  'subscription.canceled',
  'subscription.past_due',
  'subscription.resumed',
  'subscription.plan_changed',
  // Not a status transition: what the subscription GRANTS changed, while the
  // subscription itself carried on. Emitted when an operator writes
  // `entitlementOverrides`, and only when the RESOLVED entitlements actually
  // differ, a PATCH that restates the current deal announces nothing.
  //
  // Exists because a consumer that projects entitlements onto its own state
  // (Rekey Cloud maps `FEATURE:max_production_apps` onto `Tenant.limits`) had
  // no way to hear about a change that never touched `status`, and so enforced
  // a ceiling the customer was no longer sold.
  'subscription.entitlements_updated',
  // A subscription entered TRIALING, and, a few days before its trial end,
  // that the trial is about to end (the trial-ending sweep in
  // modules/billing/trial-events.ts, once per subscription and trial end).
  'subscription.trial_started',
  'subscription.trial_will_end',
  'payment.succeeded',
  'payment.failed',
  'payment.refunded',
  'payment.disputed',
  // Dunning lifecycle, emitted by `modules/billing/dunning.service.ts` when a
  // failed-payment recovery case opens, recovers, or exhausts (day 14 →
  // subscription canceled). Same transition-only + eventId-dedupe contract as
  // the billing events above.
  'dunning.case_opened',
  'dunning.case_recovered',
  'dunning.case_exhausted',
  // Devices, the machines an end-user signs in from (modules/devices). Emitted
  // by the devices service after its transaction commits. `device.registered`
  // fires for a NEW device and for a RELEASED one coming back (`data.reactivated`
  // says which); a sign-in from an already-ACTIVE device announces nothing.
  // `device.limit_reached` is the one event here with no device row behind it:
  // the machine was refused, and `data.devices` lists the ACTIVE ones that
  // filled the cap so a consumer can prompt the user to release one.
  'device.registered',
  'device.released',
  'device.blocked',
  'device.unblocked',
  'device.limit_reached',
  // A machine gave its license seat back (POST /licenses/deactivate or an
  // operator release). `license.activated` is deliberately absent: verify is
  // called at every launch, and announcing each one would be noise.
  'license.deactivated',
  // A licence came into being or stopped working. The raw key is never in a
  // payload: deliveries are stored. A batch announces itself once, not once
  // per key.
  'license.issued',
  'license.revoked',
  'license.updated',
  'license.batch_issued',
  'license.batch_revoked',
  // One per credit ledger entry, enqueued inside the transaction that wrote
  // the entry (credits.service.ts `applyDelta`). Named by what happened, not
  // only by sign: CONSUME is `credit.consumed`; ADJUST of either sign, or any
  // other entry that removes credits, is `credit.adjusted`; every remaining
  // entry adds and is `credit.granted`. Payload: `data.credit`, see
  // `CreditWebhookData` in shared-types.
  'credit.granted',
  'credit.consumed',
  'credit.adjusted',
  // End-user organizations. Written in the transaction that creates or accepts
  // the invitation. The raw invitation token is never in the payload.
  'organization.invitation.created',
  'organization.invitation.accepted',
  // Lists. Written in the transaction that changed the membership or stored
  // the submission. `contact.submission.created` carries what the person
  // typed, so erasure scrubs it by `data.contact.id`.
  'contact.subscribed',
  'contact.unsubscribed',
  'contact.submission.created',
  // Custom notification email. Written in the transaction that recorded the
  // opt-out. Payload: address, endUserId?, category, topic?.
  'email.unsubscribed',
  // Support mode. Written in the transaction that opened, changed or closed
  // the case. Payload: `data.user.id` and `data.support`. Never the reason.
  'support.opened',
  'support.updated',
  'support.closed',
] as const;

/**
 * Derived from the array above, which is what makes the two impossible to
 * disagree. See the docblock on `KNOWN_WEBHOOK_EVENTS`.
 */
export type WebhookEventType = (typeof KNOWN_WEBHOOK_EVENTS)[number];

export interface WebhookEventEnvelope<TData = Record<string, unknown>> {
  /** Stable cuid; safe to use as the consumer-side idempotency key. */
  eventId: string;
  /** ISO timestamp the event was generated server-side. */
  occurredAt: string;
  type: WebhookEventType;
  /** Application id this event happened in (== caller's secret-key scope). */
  applicationId: string;
  data: TData;
}


export function isKnownWebhookEvent(s: string): s is WebhookEventType {
  return (KNOWN_WEBHOOK_EVENTS as ReadonlyArray<string>).includes(s);
}

/** True if the subscriber's `events` list matches the given event type. */
export function endpointMatches(events: ReadonlyArray<string>, type: WebhookEventType): boolean {
  if (events.includes('*')) return true;
  return events.includes(type);
}
