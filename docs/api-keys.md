# API Keys

Rekey has **three** distinct credentials. Confusing them is the #1 cause of integration bugs. Pick by **where the code runs** and **what it needs to do**.

| Credential | Format | Lives in | Authorizes | Can it move money / touch other users? |
|---|---|---|---|---|
| **Publishable key** | `rp_pub_<slug>_<random>` | Browser, mobile, desktop — safe in client code | Public **bootstrap** only: sign-in/up, magic-link, passkey, license verify, plan listing | **No.** Identity, not authorization — grants nothing on its own |
| **Secret key** | `rp_live_<rand>` / `rp_test_<rand>` | Your server only — never the browser | Everything for the whole Application | **Yes** — full app access. Treat like a DB password |
| **`SUPER_ADMIN_KEY`** | 32+ hex chars (env var) | The Rekey deployment itself | `/api/v1/admin/*` bootstrap (create tenants/apps) | Deployment-wide. Not Application-scoped |

**How to choose:**

- **Browser / mobile / desktop, signed-out user logging in or registering?** → publishable key (`@rekey.dev/react`, or `@rekey.dev/nextjs/client`). No backend required.
- **Your server doing anything trusted** — billing checkout, usage, credits, reading a specific user's data, account management? → secret key (`@rekey.dev/node`). Pass the end-user's JWT for per-user reads.
- **Provisioning tenants/apps at deploy time?** → `SUPER_ADMIN_KEY`.

**Rule of thumb**: if it starts with `rp_pub_`, it's safe in HTML. If it starts with `rp_live_` or `rp_test_`, it must never reach a browser.

The `rp_` prefix is historical. It stays because the API and the SDKs recognise a key by that prefix, so changing it would invalidate every key already issued.

> The publishable and secret keys are **not interchangeable**. A publishable key sent to a secret-only route is rejected (`401 API_KEY_INVALID`); a secret key in the browser is a credential leak. The split is the security model, not a limitation — see the [can/cannot table](#what-the-publishable-key-can-and-cannot-do) below.

## Publishable key

The publishable key is a **real browser credential** for the public-bootstrap routes — the things a signed-out user does before any token exists. It lets a frontend-only app (SPA, mobile, desktop, or AI-generated) sign users in and verify licenses **with no backend**.

It is **identity, not authorization**. It names the Application and asserts "legit public client"; it grants nothing on its own. Sign-in still requires the user's password / passkey / emailed token; license verify still requires the license key. That is why it is safe to ship in client code — exactly like Stripe's `pk_`, Supabase's anon key, or a Clerk publishable key.

Pass it to `@rekey.dev/react`:

<!-- snippet: no-check a JSX fragment: no imports, and values from the surrounding page -->
```tsx
<RekeyProvider apiUrl="https://api.rekey.example.com" publishableKey="rp_pub_myapp-prod_…">
  <App />
</RekeyProvider>
```

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
// Browser, no backend:
const out = await client.signIn({ email, password });   // → SignInOutcome
const { items: plans } = await client.getPlans();         // public catalogue ({items, page})
const lic = await client.verifyLicense({ key, machineFingerprint });
```

### What the publishable key can and cannot do

| Allowed | Rejected (secret key only) |
|---|---|
| `auth`: sign-up, sign-in, mfa-verify, refresh, sign-out, forgot/reset/verify-email, magic-link, passkey authenticate | `GET /me` (credential self-inspection) |
| `oauth`: provider start + callback | `usage/record`, `usage/aggregate`, `usage/meters`, `usage/remaining/for-user` |
| `licenses/verify` | `credits/balance`, `credits/consume`, `credits/ledger`, `credits/grant` |
| `billing/plans` + `billing/providers` (catalogue) | |
| † account management: change-password, list/revoke passkeys + sessions, sign-out-everywhere | |
| † self-service billing: entitlements (and `billing/entitlements/features/:key`), payments, checkout, `billing/coupons/validate`, subscription cancel, `users/me/licenses`, `usage/remaining`, `credits/me/ledger` | |
| † org management (`users/me/organizations/*`) | |
| ‡ passkey **enrollment** (`passkey/register/*`) | |

† These additionally require the end-user's own JWT (`requireUserSession`), and that JWT — not the key — is the authorizer: every one of them acts solely on `request.endUser`. That is what lets a browser-only portal manage a team and take a payment with no secret key at all (Portal V2).

‡ Publishable callers must additionally **step up** — send `password`, or a current TOTP / unused backup `code` — at `passkey/register/start`. A passkey bypasses the MFA challenge at sign-in, and neither a password change nor sign-out-everywhere removes one, so a stolen access token alone must not be able to enroll it. `/complete` needs no second proof: the single-use challenge binds it to the `/start` that already stepped up. Secret-key callers skip step-up, because the customer's backend is the gate.

The gate is **route membership, not scope**. A publishable key is accepted only on routes that opted into `requirePublishableOrSecretKey`; `requireScope` returns early for a publishable caller rather than consulting scopes, except for an elevated scope, which it refuses with `403 API_KEY_SCOPE_INSUFFICIENT`. Presenting one on a `requireApiKey` route returns **401 `API_KEY_INVALID`**. So widening the publishable set is a deliberate per-route decision, and a breaking one for tenants relying on `ipAllowlist`, which only constrains the secret-key path.

### Origin allowlist

A publishable key is public, so restrict **where** it works. Set the Application's CORS origins (Panel → your product → Settings → Allowed origins & IPs). When non-empty, a publishable request that carries an `Origin` header (a browser sends one on every cross-origin request, which is how another website reaches the API) must match one, or it gets **403 `ORIGIN_NOT_ALLOWED`**; `Origin: null` never matches. A request with no `Origin`, as a desktop or mobile app sends, is allowed: the list limits which websites can use the key, not which programs. With an empty list the key itself is accepted from any origin (still rate-limited), but a browser on your website still cannot use it: the API answers a cross-origin call with CORS headers only for an origin some Application has listed, so the browser blocks the response and your code sees a network error such as `Failed to fetch`, not a Rekey error. Listing your website is therefore what makes browser calls work at all, and what keeps other websites from using the key. Desktop apps, mobile apps and servers send no `Origin` and work either way. Always set origins for production.

### Rotation

The publishable key rotates with a **grace window** — see [api-key-rotation.md](api-key-rotation.md#publishable-key-rotation).

## Creating a secret key

```bash
curl -X POST https://rekey.example.com/api/v1/admin/applications/$APP_ID/api-keys \
  -H "Authorization: Bearer $SUPER_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Production server"}'
```

Response:

```json
{
  "success": true,
  "data": {
    "apiKey": {
      "id": "ckxxx...",
      "applicationId": "ckyyy...",
      "name": "Production server",
      "keyPrefix": "rp_live_aBcD",
      "scopes": ["*"],
      "createdAt": "2026-05-05T..."
    },
    "rawKey": "rp_live_aBcD-EFGH...32-byte-token...",
    "warning": "Store this rawKey now — it is shown exactly once and cannot be recovered."
  }
}
```

**Save `rawKey` immediately.** It is not in the database — only the SHA-256 hash is. There is no recovery path other than minting a new key.

There is no `mode` in the request body. The `rp_live_` / `rp_test_` prefix follows the **Application's environment** — see [Environments](#environments) — so the example above returns `rp_live_…` only if `$APP_ID` is a `PRODUCTION` application.

## Storage model

- `key_hash` — SHA-256(rawKey), unique-indexed. The lookup column.
- `key_prefix` — first 12 chars of the raw key for UI display ("which key is this?"). **Not** a credential.
- `scopes` — `string[]`. Defaults to `["*"]` (full access). Recognised values:
  - `auth:read`, `auth:write`
  - `billing:read`, `billing:write`
  - `webhooks:read`
  - `contacts:write`: subscribe people to lists (`POST /api/v1/lists/:key/subscribe`)
  - `*`: every **standard** scope, which is the six above and nothing else
  - `credits:grant`: **elevated**, see below
  - `email:send`: **elevated**, see below
  - `contacts:read`: **elevated**, see below
  - `data:read`, `data:write`: **elevated**, see below
  - `users:manage`: **elevated**, see below

  A write scope implies its read scope. On the routes a signed-in user calls
  about their own account with a secret key (`/users/me`, its devices,
  organizations and licences, `/auth/sessions`, `/auth/passkeys`,
  `/auth/mfa/status`, `/auth/oauth/identities`), a GET needs the read scope
  and any other method the write scope. Before 2.2.0 the organization, session,
  passkey, MFA and linked-identity reads needed `auth:write`; an `auth:read`
  key can now read them, and still cannot change them.
- `expires_at` — optional. Verification rejects expired keys.
- `revoked_at` — soft-delete. Revoked keys are kept for audit.

### Elevated scopes, and why `*` does not include them

An elevated scope is granted only by naming it on the key. `*` does not imply it, and neither does any other scope. Today there are six: `credits:grant`, which lets a key add credits to an end-user or organization with `POST /api/v1/credits/grant`; `email:send`, which lets a key send a published custom email template with `POST /api/v1/email/send` (error codes under "Email: custom templates" in [errors.md](errors.md)); and `contacts:read`, which lets a key read every address on a list with `GET /api/v1/lists/:key/members` (see [lists.md](lists.md)); and `data:read` and `data:write`, which let a key read, or create, replace and delete, every app data document of the Application under `/api/v1/data`, `server_only` collections included (`data:write` implies `data:read`); and `users:manage`, which lets a key ban, unban, sign out and delete any end-user under `/api/v1/users/:id` (see [auth.md](auth.md)). Only a workspace OWNER signed in to the panel can mint a key with `users:manage`; an access token cannot. Minting a key with `contacts:read` needs the `audience:read` operator scope, the one lists themselves need in the panel.

`*` is the default for every key minted without a `scopes` array, so it sits on nearly every key in every deployment. If `*` meant "every scope, including ones added later", adding `credits:grant` would have handed the power to mint credits to all of those keys at once, and no operator would have decided that. So `*` means "every standard scope", and an authority that creates value is held only by a key someone minted with it on purpose. The same reasoning is why it is not folded into `billing:write`, which every default key already holds.

To mint one: in the panel, tick `credits:grant` under **Elevated scopes** (it combines with Full access or with a narrow list), or pass it in `scopes` to the create endpoint, for example `["billing:read", "credits:grant"]` or `["*", "credits:grant"]`. A `*`-only key calling the grant route gets `403 API_KEY_SCOPE_INSUFFICIENT`, and its `fix` says the scope is elevated.

What a `credits:grant` key can do, and what bounds it:

- One grant is 1 to 1,000,000 credits, positive only. Removing credits is `POST /credits/consume` (which cannot overdraw) or an operator ADJUST.
- `idempotencyKey` is required, per subject, and belongs to this route alone: it is stored as `api-grant:<key>`, so it never matches a consume made under the same string. An exact retry grants nothing and returns the original entry; the same key with a different `amount` or `reason` is `409 CREDITS_IDEMPOTENCY_KEY_REUSED`.
- Each grant writes `app.credits_granted_by_api_key` to the security log with the key's id, name and prefix, in the same transaction as the ledger entry: a grant that cannot be audited is not made. A leaked key can be traced to exactly what it minted, and revoking it stops it.

Who may mint a `credits:grant` key: the same people who may grant credits from the panel. Minting or creating a key whose scopes include `credits:grant` needs billing-write access to the Application and the `billing:write` operator scope, on every path that sets key scopes (the panel and tenant API, an operator PAT, the operator MCP `mint_api_key` tool). A member who can mint ordinary keys but not grant credits gets `403 SCOPE_INSUFFICIENT`, and so does a PAT that carries only `keys:mint`. The panel's key list flags elevated scopes, and "Nothing else" in the form mints a key that holds only `credits:grant`.

Who may mint an `email:send` key: anyone who may mint a key at all (`developer:write`). Sending mail is developer authority, and the key can only send templates someone with write access already published, through the Application's own mail provider, under the caps in the spec.

Who may mint a `data:read` or `data:write` key: anyone who may mint a key at all (`developer:write`), the authority that defines collections and turns app data on. A `*` key calling an app data route gets `403 API_KEY_SCOPE_INSUFFICIENT`, with or without an end-user token. A publishable key with an end-user token needs neither scope: it reaches only what the collection's access preset gives that end-user.

The elevated list lives in `@rekey.dev/shared-types` (`ELEVATED_API_KEY_SCOPES`), next to `STANDARD_API_KEY_SCOPES`, which is what `*` expands to.

### Why SHA-256, not Argon2?

API keys are 24 bytes of CSPRNG entropy — uncrackable by online brute force. Argon2 is for *user-chosen passwords*, where slowdown buys protection against weak inputs. For random tokens, fast verification is correct.

## Limits

- 25 active keys per Application. Revoke before creating more.
- Keys never auto-rotate. Operators rotate explicitly: create new → swap in deploy → revoke old.

## Verifying a key in your code

When `@rekey.dev/node` (or `curl`) sends `Authorization: Bearer rp_live_…`, Rekey's middleware ([`apps/api/src/middleware/api-key-auth.ts`](../apps/api/src/middleware/api-key-auth.ts)) does:

1. Pre-filter on prefix (`rp_live_` / `rp_test_`). A `rp_pub_*` or anything else returns **401 `API_KEY_INVALID`** with a `fix` message pointing the caller at the right credential type.
2. SHA-256 hash the raw value.
3. `prisma.apiKey.findUnique({ where: { key_hash } })`.
4. Reject if `revoked_at !== null` or `expires_at < now`.
5. Resolve `apiKey.applicationId` → `Application` row. Attach both to `request.application` and `request.apiKey` for the rest of the handler chain.
6. Fire-and-forget update on `last_used_at`.

This is the only chokepoint. Don't add bespoke verification elsewhere.

The first endpoint to use this middleware is **`GET /api/v1/me`** — used by SDKs as a credentials smoke test. Returns the `Application` DTO (no secrets).

## What never to do

- Never log raw keys. They appear in `body.rawKey` (creation response) and `headers.authorization` (every request) — both are in the logger redact list. Don't add log statements that bypass redaction.
- Never return a raw key on a list/get endpoint. Hash-only DB by design.
- Never compare keys with `===`. Use the indexed-lookup path or `timingSafeEqualHex` from `lib/keys.ts`.
- Never put a secret key in client-side code. Browser code uses the **public key** only.

## Environments

An Application carries an `environment`: `PRODUCTION`, `STAGING`, or `DEVELOPMENT`. New applications are `DEVELOPMENT` unless you say otherwise, because going live should be a deliberate act rather than a default.

**The Application is the isolation boundary.** Every row in Rekey — end-users, subscriptions, payments, licences, credits, usage, organizations, webhook endpoints — carries an `applicationId`. So "keep my rehearsals away from my customers" is *use a second Application*, not *flip a mode on the same one*.

Rekey used to have a per-key `test`/`live` data mode instead. It was removed on 2026-07-30: it stamped only three models, so a "test" end-user still held real licences, burned real credits, wrote real usage rows and fired real webhooks. The isolation it advertised did not exist. Environments replace it with a boundary that was already real.

### What the environment actually controls

- **Billing credentials.** An Application's environment does not restrict which provider credentials it may hold — store live keys against a `DEVELOPMENT` Application if that is deliberately what you want to test against. What Rekey does guarantee is that the stored `mode` is not a lie: where the key states its own mode (Stripe `sk_live_`/`sk_test_`, Razorpay `rzp_live_`/`rzp_test_`) that is what gets recorded, and a contradicting `mode` in the request is refused with **400 `BILLING_CREDENTIALS_MODE_CONTRADICTED`**. PayPal credentials cannot be told apart, so there the declared mode is taken as given.
- **Key prefixes.** A `PRODUCTION` app mints `rp_live_…`; `STAGING` and `DEVELOPMENT` mint `rp_test_…`. You do not choose this at mint time. The prefix is a label for humans — so a key pasted into a chat window is identifiable at a glance — and nothing in the API branches on it beyond "is this shaped like a secret key".

That is the whole list. The environment is not a filter: it does not hide rows, scope queries, or change what any endpoint returns.

### Going live

There are two ways, and a shipped desktop app usually wants the first.

**Promote the Application.** The workspace owner moves a `DEVELOPMENT` or `STAGING` Application to `PRODUCTION` once, in the panel under Settings or with `POST /api/v1/tenant/applications/:id/promote`. The Application keeps its id, its publishable key, its plans and its customers, so an app that already has them compiled in needs no new build. It is one-way: nothing moves an Application back, and a second call answers 409. It uses one of the workspace's production slots and fails with `TENANT_QUOTA_EXCEEDED` when they are all taken. Keys minted before keep their `rp_test_` prefix and keep working; mint an `rp_live_` key and retire the old one when convenient. Store your live payment provider credentials before you take real orders.

**Create a second Application** with `environment: "PRODUCTION"` when you want development and production to stay apart for good:

```bash
curl -X POST https://rekey.example.com/api/v1/tenant/applications \
  -H "Authorization: Bearer $OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "Northwind (production)", "slug": "northwind-prod", "environment": "PRODUCTION"}'
```

The new Application starts empty. Plans, coupons, meters, webhook endpoints and end-users do not come with it, and it has its own id and keys.

### You still need a provider sandbox account

An environment is a Rekey-side property. It does not simulate a payment provider. To run an end-to-end checkout against a `DEVELOPMENT` or `STAGING` Application you need real sandbox credentials from the provider (Stripe `sk_test_…`, a PayPal sandbox app, Razorpay test keys) stored as that app's billing credentials.

There is no fallback if you skip that. Checkout without configured credentials fails with **400 `BILLING_CREDENTIALS_NOT_CONFIGURED`** in every environment, development included. Rekey used to substitute a stub provider that returned a plausible-looking checkout URL, which meant an integration could look finished while no money could ever move; that stub was deleted along with the data modes.
