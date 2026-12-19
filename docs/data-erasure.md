# Data erasure (GDPR right to be forgotten)

Rekey supports two distinct ways to remove an end-user, with very different
guarantees. Pick the right one:

| Operation | Route | What happens |
|---|---|---|
| **Plain delete** (back-compat) | `DELETE …/end-users/:euid` | Cascade-deletes the EndUser row **and every dependent row**, including financial records, via the schema's `onDelete: Cascade` FKs. Use only when you genuinely want everything gone (e.g. test data). Support cases have no foreign key to the row and are kept: an open one is closed with cause `erased`, the operator's `reason` is set to null on all of them, and their notes are deleted. |
| **Erasure** (GDPR Art. 17) | `DELETE …/end-users/:euid?erasure=true` | **Tombstones** the user: hard-deletes PII/auth material, **retains anonymized** financial records. The GDPR-correct default for a data-subject erasure request. |
| **Self-service erasure** | `DELETE /api/v1/users/me` (user token) | The same erasure, asked for by the end user. See [Account deletion](#account-deletion). |

The two operator routes require the **workspace OWNER** role. No per-application grant unlocks
either, and neither does ADMIN.

That is a change. Erasure used to be OWNER/ADMIN, and the plain delete used to
be the per-application `write` grant alone — which a MEMBER holding `APP_ADMIN`
satisfies. So the operation that *retains* the accounting record was gated
harder than the one that destroys it, and the more destructive of the two was
reachable by the least privileged role that can reach the Application at all.

Erasure is **irreversible**. A plain delete is irreversible *and* takes the
financial history with it.

## Why tombstone instead of hard-delete?

Two obligations collide:

1. **Erase the person's data** (GDPR Art. 17 — name, email, credentials, login
   identities, devices).
2. **Retain financial records** — invoices/payments are subject to tax and
   accounting retention laws (commonly 6–10 years). A naive hard-delete that
   cascades away `Payment` / `Subscription` / `License` / `CreditLedger` rows
   would violate those.

The retained financial rows FK to `EndUser` with `onDelete: Cascade`. Deleting
the `EndUser` would cascade them away. So instead we **keep the `EndUser` row as
a tombstone** (PII stripped, `erasedAt` set) purely to preserve FK integrity for
the retained financial rows — and we strip any PII duplicated into those rows'
free-form `metadata` / `description` fields. The canonical email lives only on
the (now anonymized) `EndUser`.

A tombstoned user can **never authenticate again** — see "Auth enforcement".

## The cascade guarantee — per model

For an erasure of end-user `E` in application `A`:

| Model | Action | Detail |
|---|---|---|
| `EndUser` | **anonymize (tombstone)** | `email` → `erased+<id>@deleted.invalid`, `emailVerified` → false, `passwordHash` → null, `metadata` → null, `lastPlatform` / `lastCountry` → null, `platformsSeen` → empty, `profile` (onboarding answers) → `{}`, `onboardingSkippedAt` → null, `role` → `"user"`, `erasedAt`/`erasedBy` set. The sign-in counters and active-day window are kept: they are not personal data. Row **kept**. |
| `OAuthIdentity` | **delete** | All of E's provider links removed. |
| `RefreshToken` | **delete** | All sessions (session + mcp kinds) removed → existing sessions die, with the User-Agent, IP, platform and country each recorded. |
| `MfaCredential` | **delete** | TOTP secret + backup codes gone. |
| `WebAuthnCredential` | **delete** | All passkeys removed. |
| `MagicLinkToken` | **delete** | Any outstanding magic links removed. |
| `PasswordResetToken` | **delete** | Any outstanding reset tokens removed. |
| `EmailVerificationToken` | **delete** | Any outstanding verification tokens removed. |
| `OAuthAuthCode` | **delete** | Any unredeemed per-Application OAuth/OIDC authorization codes removed. 60-second TTL, so usually none — but a code minted moments earlier is a live credential. |
| `Subscription` | **retain + scrub** | Rows kept (FK to tombstone). `metadata` JSON cleared (`{}`) and `cancelFeedback` nulled; `cancelReason` kept. Status/plan/amounts untouched. Stored webhook deliveries lose `cancellation.feedback`. |
| `Payment` | **retain + scrub** | Rows kept. `metadata` cleared, `description` → null. Amount/currency/status/provider ref untouched. |
| `License` | **retain + scrub** | Rows kept. `metadata` cleared. Key hash/prefix/status untouched. |
| `LicenseActivation` | **retain + scrub** | Rows kept for seat accounting. `machineFingerprint` tombstoned to `erased:<id>`, `label` and `deviceId` cleared, and the seat released. Scoped to the subject's own activations: every activation on a licence they hold, plus those on an org-pooled licence of an organization they belong to that name one of their devices. Another user's activation that happens to carry the same fingerprint is not touched; devices are unique per user, so a shared fingerprint is not evidence of a shared person. |
| `AppDataDocument` | **hard-delete** | App data documents E owns (owner scope `user`). Documents owned by an organization E belongs to stay with the organization. Counted as `appDataDocumentsDeleted` in the `end_user.erased` metadata. |
| `Device` | **hard-delete** | A machine fingerprint the person supplied is personal data; sessions and activations that pointed at the device are SET NULL. |
| `CreditLedger` | **retain + scrub** | Append-only journal kept. `metadata` cleared, `description` → null. Deltas/balances untouched. |
| `CreditBalance` | **retain** | Numeric balance only — no free-form PII to scrub. Kept via FK. |
| `UsageRecord` | **retain + scrub** | Kept (scalar `endUserId`, scoped by meter). `metadata` cleared. Quantities/timestamps untouched. |
| `OrganizationInvitation` | **delete / retain + scrub** | Invitations in A's organizations sent to one of E's addresses, or accepted by E. A pending one is deleted, so nobody can accept it after the erasure. An accepted or revoked one is kept as the record of who joined, with `email` set to the tombstone address. Counted as `organizationInvitationsErased` in the `end_user.erased` metadata. |
| `OrganizationMembership` | **retain** | Not PII about the subject; left intact (team rosters). The tombstone keeps the FK valid. |
| `SecurityEvent` | **retain, bounded** | Security audit trail (including the erasure event itself) is retained for forensics indefinitely by default, or for `LOG_RETENTION_DAYS` when that is set, then pruned. Erasure does not scrub these rows, so their `ip` and `user_agent` go to the log archive when one is configured. See "The log archive" below. |
| `EmailLog` | **retain + scrub** (scheduled sends: **delete**) | Rows kept: send counts and outcomes are operational data. On every row of A sent to one of E's addresses, `to_address` becomes the tombstone address, `subject` becomes `[erased]` (templates interpolate variables into it, so it can hold a name), and any copy of the address inside `error` is replaced with the tombstone. `event_key`, `via`, `status`, `message_id` and timestamps untouched. |
| `EmailSuppression` | **delete** | Suppression rows for E's addresses in A are deleted. See "Suppressions" below for why they are not kept as a hash. |
| `EmailTopicOptOut` | **delete** | Topic opt-outs for E's addresses in A are deleted, for the same reason as suppressions. |
| `WebhookDelivery` | **retain + scrub** | Rows, status, attempts and response kept. Deliveries are matched by E's **id** at the places Rekey's own events put it (`data.user.id`, `data.userId`, `data.endUserId`, and `endUserId` under `data.device`, `data.subscription`, `data.payment`, `data.dunningCase`, `data.license`, `data.credit`). In a matched payload: `email` becomes the tombstone address, a device `fingerprint` becomes `erased`, `metadata` / `label` / `description` / `country` become null, and any other copy of the address is replaced. Events that name E only by address, such as `organization.invitation.*` (`data.invitation.email`), are matched by E's address within A, and there only whole occurrences of the address are replaced, so another user's payload containing the string keeps its fields. `updated_at` is not bumped, so the retention clock is unchanged. |
| `WebhookEvent` | **retain + scrub** | Inbound billing receipts (the provider's own event body). They carry no Rekey end-user id, so they are matched by E's address within A, and only occurrences of that address are replaced with the tombstone; other fields the provider sent (a billing name or postal address) are not interpreted. Set `WEBHOOK_EVENT_RETENTION_DAYS` to bound how long those survive. Nothing replays a stored receipt, so the rewrite changes no billing state. |
| `ImpersonationAudit` | **retain** | Operator-accountability trail — retained. |
| `SupportCase` | **retain + scrub** | Operator-accountability trail, retained with its capabilities, operators and dates. An open case is closed in the erasure transaction with cause `erased`, and `reason` is set to null on every case of E's, since it is free text an operator wrote about the person. |
| `SupportCaseNote` | **delete** | Operator notes on E's support cases are free text about the person, so every one is hard-deleted. The cases they were on are retained (row above). A plain delete removes them too. |
| `DunningCase` | **retain** | Denormalized `endUserId` (no FK); part of the billing record. |
| `BillingEvent` | **retain + scrub** | The billing log holds no email, IP address or user agent. On every event about E, `data.buyerCountry` and `data.buyerCountrySource` become null. Type, time, amounts, currency and every id (including E's own, which now names the tombstone) are untouched. Counted with the outbox rows as `billingEventsScrubbed` in the `end_user.erased` metadata. A plain delete does the same, since the log has no foreign key to the end user and its rows outlive the account. |
| `BillingEventOutbox` | **retain + scrub** | Events about E not yet moved into the log have the same two fields nulled in their payload. The drain reads a payload under its row lock, so it cannot write back a copy it read before the erasure. |
| `Contact` (lists) | **delete** | The contact at one of E's addresses in A, with every `ContactListMember` (consent proof included) and `ContactSubmission`, is hard-deleted. Nothing financial hangs off a contact, so there is nothing to keep a tombstone for. Counted as `contactsErased` in the `end_user.erased` metadata. |
| `ContactErasureTombstone` (lists) | **create** | One row per erased address: an HMAC-SHA256 of the Application id and the address, keyed by `JWT_SECRET`, never the address. For 30 days a browser subscribe, or your server relaying one, at that address stores nothing, so a stranger cannot put the person straight back on a list. Your own server speaking for itself is not blocked. The prune sweep deletes the row when it expires. Operator contact erasure writes one too. |
| `WebhookDelivery` (lists) | **retain + scrub** | `contact.*` deliveries are matched by the contact's **id** at `data.contact.id`. `data.contact.email` becomes `erased+<contactId>@deleted.invalid`, `data.contact.name` becomes null, and `data.submission.fields` becomes null. `updated_at` is not bumped. |
| Redis brute-force lock | **delete** | `bf:fail:` / `bf:lock:eu:login:<appId>:<email>` for the erased address. The key embeds the email in plaintext and the super-admin locked-accounts endpoint enumerates those keys, so a surviving lock would keep the address readable for the rest of its 15-minute TTL. Best-effort, outside the transaction (Redis can't join it). |

> Erasure is **idempotent**: erasing an already-tombstoned user is a no-op (the
> response carries `alreadyErased: true`). All mutations run in one transaction,
> with a 60-second timeout: the email and webhook scrubs are proportional to how
> much the person was ever mailed or announced, and a half-applied erasure is
> worse than a slow one. Only E's own rows are locked while it runs.

**Which addresses count as E's.** The account's address at the moment of
erasure, plus any address an outstanding email-verification or magic-link token
names (an email change mails the new address before the account holds it). An
address another end-user of A currently holds is excluded. An address E used and
changed away from before any of those tokens existed is not known to Rekey any
more, so rows sent to it are not matched. Every match is scoped to A: the same
address in another Application is a different data subject and is not touched.

## Contacts that are not end users

Someone on a list (see [lists.md](lists.md)) who never signed up has no end-user
row to erase. `DELETE /api/v1/tenant/applications/:id/contacts/:contactId`
erases one: it hard-deletes the contact with its memberships and submissions,
and scrubs `contact.*` webhook deliveries exactly as in the matrix above. It
requires the **workspace OWNER** role, like end-user erasure, and records a
`contact.erased` security event. An end user at the same address is not
touched. The DSAR export of an end user includes the contact at their address
under `contacts`, for every address erasure would cover (a pending email
change included).

## Suppressions

A suppression row exists so an Application never mails an address again. Erasure
**deletes** E's suppression rows rather than keeping a hashed address to go on
refusing it.

- A hash of an email address is still personal data. Anyone holding a candidate
  address can hash it and test for a match, so a kept hash would be pseudonymised
  data about a person the operator has promised to forget, not erased data.
- The person the suppression protected no longer exists in A. If the same address
  signs up again, that is a new account and a new consent, and the operator can
  suppress it again.
- A bounce or complaint suppression is the strongest case for keeping one. The
  transport keeps its own bounce and complaint list (Resend, SES and most SMTP
  relays suppress hard bounces and complaints on their side), which erasure does
  not touch, so a returning address that hard-bounced still does not get mail
  delivered. Rekey's list is an operator-maintained layer on top of that.

If your policy requires that an address which complained is never mailed again
even after erasure, record that outside Rekey before erasing.

## The log archive

With `LOG_RETENTION_DAYS` and `LOG_ARCHIVE_S3_*` set, `security_events`,
`email_logs` and `webhook_deliveries` rows are uploaded to the bucket as full rows
before they are pruned. How that interacts with erasure:

- **Rows archived after an erasure** carry the scrubbed values. Erasure rewrites
  rows in place in the database, so by the time the retention sweep reads an
  email log or a delivery of E's, the address is already the tombstone.
- **Rows archived before an erasure** keep the personal data they had when they
  were uploaded. Erasure cannot reach the bucket: an email log uploaded last month
  still holds E's address, and an archived `security_events` row still holds the
  `ip` and `user_agent` (those are not scrubbed in the database either).
- So an operator using the archive **must apply their own retention to it**.
  Give the bucket a lifecycle rule no longer than your erasure deadline, and do
  not enable Object Lock unless you have decided erasure never applies to the
  archive.

## Auth enforcement

A tombstoned user (`erasedAt` set) is rejected on **every** authentication path
with HTTP `410 END_USER_ERASED`:

- **Sign-in** — `passwordHash` is cleared, so password verify fails; the
  session-minting chokepoint (`issueSessionOrMfaChallenge`) also rejects.
- **Magic-link** — the consume path mints through the same chokepoint; the
  tombstoned email also no longer matches a magic link issued for the old email.
- **OAuth sign-in / OAuth link** — same session-minting chokepoint.
- **Refresh** — erasure revokes all refresh tokens; any token that races through
  rotation is rejected when the user is re-read.
- **Any still-unexpired access token** — `requireUserSession` resolves the
  current user through `authService.getById`, which rejects erased users, so a
  pre-erasure access token stops working the moment it's next used.

The per-Application **OAuth 2.1 / OpenID Connect surface** enforces the identical
rule, in the dialect its clients parse rather than the Rekey envelope — an OAuth
client cannot read a `{ success: false, error: { code } }` body, so `410
END_USER_ERASED` would be indistinguishable from a bug:

- **`grant_type=authorization_code`** — `invalid_grant`, even for a code minted
  before the erasure (they are also deleted above, so this is the backstop).
- **`grant_type=refresh_token`** — `invalid_grant`. The window here is the
  30-day refresh chain, not the 60 seconds of a code.
- **`/oauth/userinfo`** — `401 invalid_token`.
- **`POST /api/v1/mcp/<slug>`** — `401 invalid_token`, before any tool runs.
  `get_profile` returns the user's metadata, so a 15-minute access-token
  lifetime was not an acceptable grace period.

## Observability

- **Security event:** `end_user.erased` (actor = operator) with per-model counts.
- **Operator notes:** the ban reason on the row (`banReason`) is nulled, and the
  `reason` key is removed from this user's `end_user.banned` and
  `end_user.device_blocked` security events. `bannedAt` and `bannedBy` stay:
  they say nothing about the person. A ban and an erasure are different tools:
  a ban is reversible and keeps the account, erasure is permanent and frees the
  email for a new sign-up.
- **Outbound webhook:** `user.erased` — payload `data.user` = `{ id, erasedAt }`.
  Use it to propagate the erasure to your own copies of the user's PII. (See the
  webhook events registry — `WEBHOOK_EVENTS` from `@rekey.dev/node` — and
  [billing.md → Webhooks](billing.md).)

## Panel

End-user detail page → danger zone → **"Erase (GDPR)"**. A typed confirmation
(type the user's email) guards the action, with a note that financial records
are retained anonymized. An **"erased"** badge + an "Already erased" disabled
state appear once the user is tombstoned.

## Account deletion

`DELETE /api/v1/users/me` lets the signed-in end user erase their own account.
It runs the same erasure as the operator route above, so everything in this
document applies, and it cannot be undone. The caller sends an Application key
in `Authorization` and the user's access token in `X-Rekey-User-Token`. On
success it answers `200` with `{ erased: true, erasedAt }`. The tombstone's
`erasedBy` is the end user's own id, and the `end_user.erased` security event
records the end user as the actor.

SDKs: `client.deleteAccount(accessToken, { password })` or
`{ code }` in `@rekey.dev/react`, and `rekey.auth.deleteCurrentUser(accessToken)`
in `@rekey.dev/node`.

### Who may call it

Each Application chooses with `authConfig.accountDeletion` (panel: Authentication,
Methods, Account deletion):

| Value | Publishable key (browser) | Secret key (server) |
|---|---|---|
| `self_service` (default) | Allowed, with `password`, or `code` when MFA is enrolled; an account with neither sends `emailCode` | Allowed, no proof needed |
| `server_only` | `403 ACCOUNT_SELF_DELETION_DISABLED` | Allowed, no proof needed |
| `off` | `403 ACCOUNT_SELF_DELETION_DISABLED` | `403 ACCOUNT_SELF_DELETION_DISABLED` |

With `off`, an account is removed only by an operator erasure. The setting is
checked before any password, so a disabled Application is no password oracle.

### Errors

| Code | Status | When |
|---|---|---|
| `ACCOUNT_SELF_DELETION_DISABLED` | 403 | The setting refuses this key, as in the table above. |
| `STEP_UP_REQUIRED` | 401 | A publishable-key call sent no valid `password` or `code`. Password attempts count toward the sign-in lockout. |
| `EMAIL_CODE_REQUIRED` | 401 | A publishable-key call for an account with no password and no MFA, without `emailCode`. Ask for one with `POST /api/v1/auth/email-code { "purpose": "delete_account" }`: six digits to the account's verified address, valid 10 minutes, once, five wrong tries end it. |
| `EMAIL_CODE_INVALID` | 401 | `emailCode` is wrong, used, expired or out of tries. Ask for a new one. |
| `IMPERSONATION_ACTION_FORBIDDEN` | 403 | The token is an operator impersonation session. |
| `ACCOUNT_HAS_ACTIVE_SUBSCRIPTION` | 409 | A subscription is `ACTIVE`, `TRIALING` or `PAST_DUE`, bills through a payment provider and is not set to cancel. Cancel it (`POST /api/v1/billing/subscription/cancel`, at period end is enough), then retry. Rekey does not cancel it for the user. |
| `END_USER_ERASED` | 410 | The account is already erased. |

A secret key needs the `auth:write` scope (`403 API_KEY_SCOPE_INSUFFICIENT`
without it).
