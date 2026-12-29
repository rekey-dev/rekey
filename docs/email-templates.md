# Custom email templates

Rekey sends its own account emails (verification, password reset, magic link and the rest). Custom templates are for everything else your product mails: order shipped, invoice ready, a teammate joined. You write the email once in the panel, publish it, and your backend sends it by key with values for its variables. The subject, body and From address never travel in the send call.

For a scheduled nudge you can cancel, such as an onboarding sequence, follow the recipe in [lifecycle-email.md](lifecycle-email.md).

## Built-in account emails

The built-in emails (password reset, email verification, magic link, organization invitation, welcome, two-factor enabled, password changed, payment failed) carry your Application's name and look, not Rekey's. They read the branding set in **Panel → your product → Settings → Portal**:

| Branding field | Used for |
|---|---|
| `displayName` | The name in the header, subjects, copy and footer. Falls back to the Application's name. |
| `logoUrl` | The header logo. Only an `https` URL is used; otherwise the name is shown instead. |
| `primaryColor` | The button, the accent bar and links. Only a hex colour (`#abc` or `#aabbcc`) is used; otherwise a neutral near-black. The button label switches between white and dark to stay readable. |
| `supportEmail`, `supportUrl` | The "Need help?" line in the footer. The sender identity's `supportEmail` (see [Sender identity](#sender-identity)) takes precedence over this one. Omitted when no support address or URL is set. |

Each email has an HTML part that works in dark mode and Outlook, and a plain-text part. To change one, open it in **Panel → your product → Emails → Templates**: the editor opens on the default with your branding applied, and saving stores your own copy. A saved copy is sent exactly as saved, so later changes to the defaults or to your branding do not reach it. **Revert to default** deletes your copy.

Workspace invitations, unapplied-payment notices and operator sign-in emails come from Rekey itself and carry Rekey's name. They are sent through the server's own provider (`RESEND_DEFAULT_*`, or [`SMTP_DEFAULT_*`](deploy-single-server.md#email-for-the-people-who-run-rekey)), never through a product's.

On Rekey Cloud workspaces still on the old Free plan the built-in emails end with a small "Secured by Rekey" line linking to rekey.dev. Paid workspaces and self-hosted installs never show it, and it is never added to a template you saved.

### Variables in built-in emails

These are the `{{variables}}` a saved copy of each built-in email can use. Every date comes twice: `...AtIso` is the ISO 8601 value (`2026-09-27T14:50:00.000Z`), and the same name without `Iso` is that instant written for people, always in UTC (`27 Sep 2026, 14:50 UTC`). Templates saved before the readable form existed keep working unchanged.

| Event | Variables |
|---|---|
| `password_reset` | `userEmail`, `resetUrl`, `expiresAtIso`, `expiresAt` |
| `email_verification` | `userEmail`, `verifyUrl`, `expiresAtIso`, `expiresAt` |
| `magic_link_signin` | `userEmail`, `signInUrl`, `expiresAtIso`, `expiresAt` |
| `workspace_invitation` | `inviteeEmail`, `inviterName`, `workspaceName`, `inviteUrl`, `expiresAtIso`, `expiresAt` |
| `organization_invitation` | `inviteeEmail`, `inviterEmail`, `organizationName`, `roleName`, `inviteUrl`, `expiresAtIso`, `expiresAt` |
| `welcome` | `userEmail`, `appUrl` |
| `mfa_enabled` | `userEmail`, `enabledAtIso`, `enabledAt` |
| `password_changed` | `userEmail`, `changedAtIso`, `changedAt` |
| `account_claimed` | `userEmail`, `claimedAtIso`, `claimedAt`, `appUrl` |
| `operator_account_claimed` | `userEmail`, `claimedAtIso`, `claimedAt`, `appUrl`, `reviewSummary` |
| `operator_email_verification` | `userEmail`, `verifyUrl`, `expiresAtIso`, `expiresAt` |
| `operator_email_confirmed` | `userEmail`, `confirmedAtIso`, `confirmedAt`, `appUrl` |
| `signup_existing_account` | `userEmail`, `appUrl` |
| `signup_finish_setup` | `userEmail`, `resetUrl`, `expiresAtIso`, `expiresAt` |
| `account_code` | `userEmail`, `code`, `action`, `expiresAtIso`, `expiresAt` |
| `email_change_confirm` | `userEmail`, `previousEmail`, `confirmUrl`, `expiresAtIso`, `expiresAt` |
| `email_change_requested` | `userEmail`, `newEmail`, `requestedAtIso`, `requestedAt` |
| `email_change_address_taken` | `userEmail` |
| `billing_payment_failed_reminder` | `userEmail`, `planName`, `amountDue`, `attempt`, `graceEndsAtIso`, `graceEndsAt`, `portalUrl` |
| `license_ready` | `userEmail`, `planName`, `licenseKey`, `portalUrl` |
| `signin_code` | `userEmail`, `code`, `expiresAtIso`, `expiresAt` |
| `billing_trial_ending` | `userEmail`, `planName`, `trialEndsOn`, `whatHappens`, `portalUrl` |
| `billing_subscription_canceled` | `userEmail`, `planName`, `accessEnds`, `portalUrl` |
| `billing_refund_issued` | `userEmail`, `planName`, `amount`, `portalUrl` |
| `billing_renewal_reminder` | `userEmail`, `planName`, `renewsOn`, `amount`, `portalUrl` |
| `billing_unapplied_payment` | `amount`, `provider`, `providerPaymentId`, `endUserEmail`, `receivedAtIso`, `receivedAt` |
| `billing_payment_disputed` | `status`, `amount`, `provider`, `providerDisputeId`, `providerPaymentId`, `endUserEmail`, `disputeReason`, `respondBy`, `nextStep` |
| `webhook_endpoint_failing` | `productName`, `endpointUrl`, `failedCount`, `lastAnswer`, `webhooksUrl` |

`organization_invitation` goes to the address an organization OWNER or ADMIN invites (`POST /api/v1/users/me/organizations/:id/invitations`, and again on resend). `roleName` is the role as people read it (`Admin` for the built-in `ADMIN`, a custom role's own name). `inviteUrl` is the `inviteUrl` the request named, else the app's `/accept-invitation` page on its App URL, else the hosted portal's `/invitation-link` (on the verified custom domain when there is one). With none of those, or past the recipient's auth-email cap, nothing is sent and the response's `emailSent` is false.

`portalUrl` is the Application's hosted billing portal (`PUBLIC_PORTAL_URL` plus the slug), where the customer updates their payment method. It is empty when the hosted portal is off for the Application, and the default then leaves out its **Update payment method** button. Wrap a link to it in `{{#if portalUrl}}...{{/if}}` for the same effect in your own copy.

Three built-in emails exist for the account-takeover and enumeration rules in [auth.md](auth.md#an-unverified-account-belongs-to-whoever-proves-the-mailbox):

- `account_claimed` goes to an address after a magic link, a social sign-in or a completed reset proved the mailbox of an account that was still unverified and something other than the password a reset replaces was removed: the earlier password, a passkey, a linked provider, or a licence key. It is a security notice: it is not counted against the per-recipient limit.
- `operator_account_claimed` is the operator version, sent by Rekey to the operator and not editable per Application. `reviewSummary` is one sentence per workspace the account owns or administers: every other member with their email and role, how many Applications it has, and how many live API keys, enabled webhook endpoints and billing providers those have, with how many keys and endpoints have no recorded creator and were left in place. It is sent when a claim removed something or left any of those to review.
- `operator_email_verification` is the operator confirmation email, with the panel's `/verify-email` link. It says to sign in to the account and then confirm, to confirm only if you created the account yourself, and to ask for an emailed sign-in link if you did not. `operator_email_confirmed` follows a confirmation and says to reset the password if it was not you. Both are sent by Rekey to the operator and are not editable per Application; the second is a security notice and is not counted against the per-recipient limit.
- `signup_existing_account` and `signup_finish_setup` go to the owner of an address when someone tries to sign up with it on an Application that requires a verified address, where sign-up itself must not say the address is taken. The first tells a verified owner to sign in or reset; the second gives an unverified one a link to choose a password. Keep `{{resetUrl}}` in a saved copy of the second: it is the only way in that mail offers.

`account_code` carries a six-digit `code` a signed-in customer asked for to prove they can read their mailbox before they set a first password or delete their account; `action` says which, as "set a password" or "delete your account". Keep `{{code}}` in a saved copy: it is the whole point of the mail. It is counted against the per-recipient limit.

Three built-in emails carry an email address change (`POST /api/v1/users/me/email`). `email_change_confirm` goes to the new address with the link that makes the change; keep `{{confirmUrl}}` in a saved copy, it is the only way to complete it. `email_change_requested` goes to the current address at the same time, naming the new one; it is a security notice and is not counted against the per-recipient limit. When the new address already belongs to another account, `email_change_address_taken` goes to it instead of the link, and the person who asked is told nothing different. In these three, `userEmail` is the address the mail goes to.

The default `email_verification` copy carries a boxed line telling the reader to confirm only if they signed up themselves, because confirming keeps the password chosen at sign-up. If you saved your own copy of that email before 2.2.0, it does not have the line; consider adding it.
## Sender identity

Every email an Application sends, built-in or custom, introduces itself with three settings, set in **Panel → your product → Settings → Email sending** or with `PATCH /api/v1/tenant/applications/:id/email-sender`:

```json
{ "fromName": "Acme Support", "replyTo": "help@acme.com", "supportEmail": "support@acme.com" }
```

Only the fields you send change, and `null` or `""` clears one. They live in `emailConfig` next to the From address, and saving email credentials (`PUT .../email-credentials`) never removes them: that route sets `fromAddress`, and sets `fromName` or `replyTo` only when the body includes them.

| Field | What it does |
|---|---|
| `fromName` | The display name. With your own provider it is used as written. On the shared pool the address belongs to the deployment, so the name keeps a suffix: `Acme Support (via Rekey)`, where `Rekey` is the deployment's `RESEND_DEFAULT_FROM_NAME`. That stops any Application sending from the shared address as someone else, the deployment included. With no `fromName`, the shared pool uses the Application name with the same suffix. At most 120 characters, and a line break or any other control character is refused with `400 EMAIL_FROM_NAME_INVALID`, because in a header it would start a new one (`Bcc:` and the like). |
| `replyTo` | Sets the Reply-To header, on your own provider and on the shared pool alike. It only decides where replies go; the From line still names the sender. A value that is not one address is refused with `400 EMAIL_REPLY_TO_INVALID`. |
| `supportEmail` | Where your users can write for help. It is never sent as a header. The built-in emails show it in their "Need help?" footer line, ahead of the portal branding's `supportEmail`; with neither set, the footer falls back to the branding's `supportUrl`, or shows no help line. It is also returned as `supportEmail` on the Application (`GET /api/v1/me/`) for your own UI. A value that is not one address is refused with `400 EMAIL_SUPPORT_EMAIL_INVALID`. |

A custom template's own `fromName` (below) replaces the Application's for that template.

## Requirement: your own mail provider

Custom templates only go out through the Application's own Resend API key or SMTP server, set in **Panel → your product → Settings → Email sending**. They never use the shared pool, and there is no fallback to it. On an Application without its own provider you can still write drafts, but publish, test send and send all answer `403 EMAIL_TRANSPORT_NOT_CUSTOM`.

The Application also needs a From address. Each published version remembers the domain of the From address it was published for; if that domain changes later, sends of that version answer `409 EMAIL_SENDER_DOMAIN_MISMATCH` until you publish again.

## Register a template

In **Panel → your product → Emails → Custom templates**, create a template. You can also use the operator API: `POST /api/v1/tenant/applications/:id/custom-email-templates`.

| Field | What it is |
|---|---|
| `key` | Permanent. 3 to 64 characters of `a-z`, `0-9` and `_`, starting with a letter. Cannot be the key of a built-in email. |
| `name` | Shown in the panel. |
| `category` | `notification` or `critical`. See [Unsubscribe and suppressions](#unsubscribe-and-suppressions). |
| `topic` | `notification` only, optional. What a recipient leaves when they unsubscribe from this email; templates sharing a topic are left together. Same shape as a key. Defaults to the key, and is copied onto each version at publish. |
| `subject`, `bodyHtml`, `bodyText` | The content, with `{{variable}}` tokens and `{{#if variable}}...{{/if}}` sections. Without `bodyText`, the plain-text part is derived from the HTML and keeps link addresses. |
| `fromName` | Optional display name, over the Application's [sender name](#sender-identity). The address is always the Application's From address. |
| `variableSchema` | The variables a send may pass, up to 50. |
| `linkDomains` | Hostnames a `url` variable may point at, up to 20. Exact match. |

An Application holds at most 200 custom templates.

## Variables

Each declared variable has a `name`, a `type` and optional `required`, `maxLength` (default 256, at most 2048) and `sample`.

| Type | A send must pass |
|---|---|
| `string` | A string. |
| `number` | A finite JSON number. |
| `url` | An absolute `https` URL whose host is one of the template's `linkDomains`, with no credentials. |
| `date` | An ISO 8601 date (`2026-09-26`) or date-time with an offset. |

Values are HTML-escaped in the body. In the subject, line breaks are replaced with spaces.

A send is checked against the published version's schema, and every problem is reported at once in `details.issues` of `400 EMAIL_VARIABLES_INVALID`: a name the template does not declare, a missing required value, a value over `maxLength`, or a value of the wrong type or shape. Nothing is sent.

## Publish

Sends always use a published version, never the draft. Publishing snapshots the draft as the next version number, so editing the draft changes nothing until you publish again. A send can pin an older version with `version`.

Publish checks the content and refuses with `400 EMAIL_TEMPLATE_INVALID`, listing every problem in `details.issues`, when:

- the subject or a body uses a `{{variable}}` or `{{#if variable}}` that `variableSchema` does not declare;
- a variable that is not a `url` decides the scheme or host of a link or image address (for example `href="{{link}}"`); write the fixed address before it, or declare it as `url`;
- a variable has type `url` and the template has no link domains.

## Preview and test send

The template page shows a preview of the draft rendered with each variable's `sample` (or a typed placeholder). A variable the draft uses without declaring it is shown as its `{{name}}` token, highlighted, with a warning listing it. The operator API equivalent is `POST .../custom-email-templates/:key/preview`, which returns the rendered `subject`, `html` and `text` plus an `undeclared` list. Nothing is sent. Values passed in its optional `variables` object replace the samples and are checked exactly as a send checks them, apart from `required`, so a `url` outside the link domains is refused with `400 EMAIL_VARIABLES_INVALID`.

**Send test to me** sends the draft with sample values to the signed-in operator's own address, with `[TEST]` before the subject. It needs the Application's own provider, honours the suppression list (`409 EMAIL_ADDRESS_SUPPRESSED`) and counts toward the send caps.

## Send from your backend

Mint a secret key with the elevated **`email:send`** scope: in **Panel → your product → Developers → API keys**, tick it under **Elevated scopes**. `*` does not include it, so a full-access key without it gets `403 API_KEY_SCOPE_INSUFFICIENT`. See [api-keys.md](api-keys.md#elevated-scopes-and-why--does-not-include-them).

With [`@rekey.dev/node`](../packages/sdk-node/README.md):

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
import { Rekey } from '@rekey.dev/node';

const rekey = new Rekey({ apiUrl: process.env.REKEY_URL!, secretKey: process.env.REKEY_SECRET! });

const { id, status } = await rekey.email.send({
  template: 'order_shipped',
  to: 'buyer@example.com',
  variables: { orderNumber: 'A-1042', trackingUrl: 'https://track.example.com/A-1042' },
  idempotencyKey: `order-shipped:${order.id}`,
});
```

Over HTTP this is `POST /api/v1/email/send` with the same body. It answers `202` with `status: "sent"` (and the provider's `messageId` when it returned one) or `status: "suppressed"`. The body is strict: a subject, HTML body or From address in the call is refused.

The Application setting **Only send to customers** (on the Custom templates page) makes a send to an address that is not one of the Application's end users fail with `403 EMAIL_RECIPIENT_NOT_END_USER`.

### Send to an end user by id

`to` can be `{ "endUserId": "..." }` instead of an address. Rekey looks the address up, so your worker never holds it, and refuses a user who should not get mail: `404 EMAIL_RECIPIENT_NOT_FOUND` for an unknown or erased user (the two read the same), `409 EMAIL_RECIPIENT_BANNED`, and `409 EMAIL_RECIPIENT_UNVERIFIED` for an address the user has not confirmed. Nothing is sent or logged on a refusal. An idempotency key is tied to the id, so a retry after the user changes address replays the first send.

### Dry run

`dryRun: true` (or `rekey.email.dryRun(...)`) runs every check a send runs, including the recipient and the suppression list, and answers `200` with `status: "would_send"` or `"suppressed"` and the rendered `subject`, `html` and `text`. It sends nothing, writes no log row, counts against no cap and does not use `idempotencyKey`. Point it at the published template from CI to catch a template change that breaks your variables.

### Schedule a send

Pass `sendAt` (ISO 8601 with an offset, in the future, at most 30 days ahead) to send later. Every check runs at once, so a bad template, variable or recipient is refused now, and the answer is `202` with `status: "scheduled"` and the `id`. Within about 15 seconds of `sendAt` the send runs as if made then: a recipient who unsubscribed from the topic, left every notification email, was suppressed, banned or erased in the meantime is logged `suppressed` and nothing goes out. Caps are counted when it fires. Cancel it with `DELETE /api/v1/email/sends/:id` (`rekey.email.cancelSend(id)`) until it fires; after that the call answers `409 EMAIL_SEND_NOT_SCHEDULED`. An idempotency key used for a scheduled send replays `scheduled`, or `canceled` once canceled. Erasing the recipient deletes their scheduled sends.

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
const { id } = await rekey.email.send({
  template: 'finish_setup',
  to: { endUserId },
  variables: { name },
  sendAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  idempotencyKey: `finish-setup:${endUserId}`,
});
// They finished setup first:
await rekey.email.cancelSend(id);
```

### Read a send back

`GET /api/v1/email/sends/:id`, with the `id` a send returned, or `GET /api/v1/email/sends?idempotencyKey=...` (`rekey.email.getSend({ idempotencyKey })`) returns the log row: `status` is `sent`, `suppressed`, `error`, `pending`, `unknown`, `scheduled` or `canceled`, and `sendAt` is set for a scheduled send. Both need `email:send` and only see this Application's sends. The operator log (`/tenant/applications/:id/email-logs`) also filters by `customTemplateKey`, `toAddress` and `since`.

## Unsubscribe and suppressions

`notification` mail carries RFC 8058 one-click unsubscribe headers (`List-Unsubscribe` and `List-Unsubscribe-Post`), when the API has a public URL to put in them (`PUBLIC_WEBHOOK_BASE_URL` or `API_URL`). Opening the link shows a confirm page and changes nothing. The first button, or a mail client's one-click POST, leaves the email's [topic](#register-a-template): other notification topics keep arriving. The second button leaves every notification email, by adding the address to the Application's suppression list for `notification` mail. Either way `critical` custom mail and Rekey's built-in account emails still reach that address. `critical` mail has no unsubscribe headers. Each change sends the [`email.unsubscribed`](webhooks.md) webhook.

Rekey does not read your provider's bounces or complaints. Add those to **Email → Suppressions** yourself, or watch your provider's own feed.

### Email preferences

For an in-app settings page, `GET /api/v1/users/:id/email-preferences` (secret key with `auth:read`) returns `{ allNotifications, topics }`, where `topics` holds every topic ever published on a notification template, each `subscribed` or `unsubscribed`. `PATCH` the same path with `{ "topics": { "onboarding": "unsubscribed" } }` to change them; it needs `email:send`, so a default key cannot sign someone back up. Setting a topic to `subscribed` never lifts "leave every notification email" or an operator's suppression. The unsubscribe link writes the same records, so the page and the email always agree. Opt-outs are kept by address, like suppressions: after an end user changes their email, the new address starts subscribed. Retagging a template's topic copies the old topic's opt-outs onto the new one at publish.

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
const { topics } = await rekey.users.getEmailPreferences(userId);
await rekey.users.updateEmailPreferences(userId, { leads_ready: 'unsubscribed' });
```

An address on the suppression list (after a bounce, a complaint, a manual entry in **Email → Suppressions**, or an unsubscribe) is not an error: the send answers `202` with `status: "suppressed"`, nothing goes out, and the attempt is logged. The same happens when all email is switched off for the Application.

## Idempotency

Pass `idempotencyKey` in the body or an `Idempotency-Key` header (1 to 200 characters; if you send both, they must match). A key is remembered as long as its log row: forever, unless the deployment sets `LOG_RETENTION_DAYS`. A repeat with the same key and the same template, recipient, version and variables returns the first result and sends nothing. That includes a failed first attempt: its `502 EMAIL_DELIVERY_FAILED` is returned again, so retry a failed send with a new key.

- The same key with a different template, recipient, version or variables: `409 EMAIL_IDEMPOTENCY_KEY_REUSED`.
- The first send with the key has not finished: `409 EMAIL_SEND_IN_FLIGHT`; retry after `Retry-After`.
- The first send started more than five minutes ago and never recorded an outcome: `409 EMAIL_SEND_OUTCOME_UNKNOWN`. Check whether it arrived before sending with a new key.

## Caps

Sends are counted per workspace, across all its Applications:

- `EMAIL_SEND_DAILY_CAP` per UTC day (default 1000);
- `EMAIL_SEND_RECIPIENT_HOURLY_CAP` per recipient per hour (default 10). `+tags` in the local part count as one address.

A workspace's `limits` (`emailSendDailyCap`, `emailSendRecipientHourlyCap`) override the defaults. Over a cap the send answers `429 EMAIL_RATE_LIMITED` with `Retry-After`; nothing was sent, so the same idempotency key still works afterwards. If the cap counters are unreachable the send answers `503 DEPENDENCY_UNAVAILABLE` rather than sending uncapped.

Every error code is listed under "Email: custom templates" in [errors.md](errors.md).
