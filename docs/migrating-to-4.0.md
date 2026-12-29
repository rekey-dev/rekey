# Upgrading to 4.0

4.0 removes no route, field or setting. Upgrade the usual way: pull the new images or code, run the database migrations, restart. There are eight migrations since 3.1.2 and every one is additive: new tables, indexes and nullable columns, and no existing row changes.

Some things behave differently after the upgrade. The first section lists the ones that can change what a customer or your own code sees; read it before you upgrade a server with paying customers.

## Check these before you upgrade

- **Access after a failed payment now ends after 14 days.** With dunning off, a past-due subscription used to keep its access for as long as the provider kept it open. It now stops after `billingConfig.pastDueGraceDays`, 14 by default. Customers who have been past due for longer than that lose access once you upgrade. To keep the old behaviour, clear the field in Panel → Billing → Settings straight after upgrading.
- **A second checkout for a recurring plan the buyer already holds is refused** with 409 `BILLING_ALREADY_SUBSCRIBED`. If your site sent every Buy click to checkout, send customers who already subscribe to the portal or to `POST /billing/subscription/change`.
- **A lost dispute ends a one-time purchase.** When a chargeback is lost for the whole payment, the licence is revoked and the credits are taken back, as a full refund does.
- **A Stripe webhook endpoint needs the dispute and refund events:** `charge.dispute.created`, `charge.dispute.closed` and `charge.refunded`. The panel's provider dialog lists every event Rekey reads; compare your endpoint in Stripe against it and add what is missing. Without them, disputes and refunds made in Stripe never reach Rekey.
- **`DELETE /users/me` can answer 409 `ACCOUNT_OWNS_ORGANIZATION`** while the account is the only owner of a team that still has members. Show the message; the customer hands the team over or removes its members first.
- **TypeScript: `rekey.auth.verifyEmail()` is typed `{ ok: true, endUser }`.** The API always answered `ok`; the type used to say `verified`, which was never set. Code that read `.verified` now fails to compile and should read `.ok`.

Four more things are new behaviour you may want to switch off or build on.

## Buyers are emailed their licence key

When a purchase gives someone a licence, Rekey now sends them the `license_ready` email with the key in it. If your own code already emails the key, your buyers would get two. Switch one off: in the panel under your product → Emails, or stop sending yours.

Nothing is sent for licences that existed before the upgrade, or for keys you issue by hand.

## Customers are emailed about trials, cancellations, refunds and yearly renewals

Four more emails are on after the upgrade: a trial ending in three days, a plan cancelled, a refund issued, and a yearly plan renewing in seven days. They are listed in [billing.md](billing.md#emails-your-customers-get-about-their-billing). If Stripe's own customer emails or your code already cover one, switch one of the two off: yours, or Rekey's under your product → Emails.

Workspace owners are also emailed when a customer's bank opens a dispute on Stripe, and when one is lost.

## New licence keys are stored so their holder can see them again

A key issued from 4.0 on is kept encrypted with your deployment's `ENCRYPTION_KEY`, next to its hash, so the portal can show it to the customer who holds it. Checking a key still uses the hash only. Keys from before 4.0 are not stored and cannot be shown; the portal offers those customers a replacement key.

If you would rather not keep keys at all, leave the hosted portal's Licences page off and send keys by email only. Losing `ENCRYPTION_KEY` does not stop any key from working; it only means they can no longer be shown.

## A subscription's licence ends with the subscription

A PERPETUAL or SEATS licence that a subscription plan handed out used to keep verifying after the subscription was cancelled. From 4.0 it answers `expired` once its holder has no live subscription to that plan, and works again if they resubscribe. Keys bought outright are not affected.

Keys issued before the upgrade take the rule on at their subscription's next paid period, so nobody who has already cancelled loses a working key because you upgraded. To end one of those, revoke it.

## Licences can carry an update window

Two nullable columns are added (`plans.license_update_days`, `licenses.updates_until`); the migration runs with `pnpm db:migrate:deploy` and changes no existing row. Every existing licence has no window, so it is offered every release, as before. `updatesUntil` in the licence file was always `null` and is now a date for a licence that has one.

## New webhook events

`subscription.plan_changed`, `subscription.resumed` and `payment.disputed` are new in the same way. `license.issued`, `license.revoked`, `license.batch_issued` and `license.batch_revoked` are delivered to endpoints subscribed to every event (`["*"]`), and to any endpoint you add them to. A handler that rejects event types it does not know should ignore them. `webhook.test` is sent only when you press "Send test event".

## Smaller changes

- `GET /api/v1/tenant/applications/:id/end-users/:euid/license-activations` no longer lists computers on a revoked licence.
- `POST …/end-users/:euid/send-password-reset` returns `{ emailSent, resetLink }`. `resetLink` is set only when no email could be sent and the caller is an owner or admin.
- Setting `SMTP_DEFAULT_HOST` and `SMTP_DEFAULT_FROM` gives the panel's own accounts a way to confirm their email address. From then on, an account that has not confirmed its address must do so before it creates API keys or other credentials, as already happens when `RESEND_DEFAULT_API_KEY` is set.
- Links in emails to panel accounts, and the panel's provider sign-in redirect, are built from the first of: `PANEL_OAUTH_REDIRECT_BASE`, a `panel.` host in `CORS_ALLOWED_ORIGINS`, `PANEL_URL`, then the first CORS origin. `PANEL_URL` used to be ignored here. If your panel is not on a `panel.` host and `PANEL_URL` differs from your first CORS origin, check the redirect address registered with Google or GitHub.
- A callback route you wrote yourself for provider sign-in must accept `POST` before you turn on Sign in with Apple. The hosted portal and `createRekeyAuthHandler()` already do.
- An MCP client that already sent your own server's address as `resource` had it ignored. It is now refused with `invalid_target` until you list that server under Developers → MCP → "Your own MCP servers"; after that the client reconnects once. Clients of the hosted account tools, and tokens already issued, are unaffected. If you check tokens by introspection yourself, refuse any whose `aud` is not your server's address. If you set `hostedAuthorizeUrl`, pass `resource` through to `/preview` and `/grant` and show it on your consent page.
- `protectMcp()` in `@rekey.dev/node` 4.0 checks a token's signature itself, which needs an API on 4.0. Upgrade the API first, or pass `verify: 'introspect'` until you have. Tokens for your own MCP server issued just before the upgrade are refused by the local check, so clients refresh once.
- One migration adds two nullable `resource` columns (`oauth_auth_codes`, `refresh_tokens`). No existing row changes.
- The payments CSV has a new last column, `taxAmount`. A script that reads columns by position is unaffected; one that checks the header row needs the new name.
- Turning on Stripe Tax marks each Stripe price tax-inclusive the first time it is used, and Stripe does not let that be undone. Set up tax registrations in Stripe first. Subscriptions that already exist stay untaxed.
- One migration adds the `guest_checkouts` table. Guest checkout is off until you turn it on; before you do, set up email sending and add your website to the product's allowed origins.
- One migration adds the `license_trials` table, `plans.license_trial_days` and two nullable columns on licence activations. No existing row changes.
- `rekey plans create --kind LICENSE` now creates a licence plan. It used to be refused with `CLI_PLANS_KIND_UNSUPPORTED`; USAGE and CREDIT still are.

## Upgrade the SDKs

```bash
npm install @rekey.dev/node@4 @rekey.dev/react@4 @rekey.dev/nextjs@4
```

No call you make today changes. `@rekey.dev/node` gains `verifyLicenseFile` and the licence webhook event types.
