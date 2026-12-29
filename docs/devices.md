# Devices

The machines an end-user signs in from, as something Rekey can name, count
and revoke.

## Why a device is its own row

Rekey has always known about machines in one place: `POST /api/v1/licenses/verify`
records a `machineFingerprint` against the license it verified, and a `SEATS`
license refuses once `seatsAllowed` fingerprints have been seen. That made a
device a fact about a license, not about a person. Three things followed:

- An end-user on a subscription plan — no license — could not bind a machine at
  all. There was nothing to bind it to.
- A seat, once taken, could never be given back. Re-imaging a laptop burned a
  seat forever.
- Nothing about a session said which machine minted it. "Sign out this laptop"
  was not a request the API could express.

A `Device` is the missing noun: one row per `(application, end-user,
fingerprint)`, with a status, a label, and first/last-seen timestamps. Sessions
and license activations point at it.

## The fingerprint

The fingerprint is computed by **your** client and is opaque to Rekey — the
same contract `machineFingerprint` has had since licenses shipped. Rekey never
derives, parses or compares its parts; it stores the string and matches on it.
Hash whatever you consider "the same machine" (hostname, OS install id, MAC,
disk serial), keep it stable across launches, and keep it between 8 and 256
characters.

Uniqueness is **per end-user**. The same fingerprint under two accounts is two
devices. Cross-account reuse of a fingerprint is recorded in the security-events
trail (`user.device_registered` carries the device id; the operator device
list shows the fingerprint), but it is never refused: a shared family PC with
two accounts is not an attack, and the database is the wrong place to decide
that it is.

## Lifecycle

```
                 sign-in / refresh
   (none) ──────────────────────────▶ ACTIVE ◀──────────────┐
                                        │                    │ sign-in / refresh
                    release             │                    │ (if under the limit)
                                        ▼                    │
                                     RELEASED ───────────────┘
                                        │
                       block            │   block
                                        ▼
                                     BLOCKED ──── unblock ───▶ RELEASED
```

- **ACTIVE** holds a slot against the end-user's device limit. A sign-in from
  an ACTIVE device refreshes `lastSeenAt` and never fails on the limit.
- **RELEASED** holds no slot. The end-user (`DELETE /users/me/devices/:id`) or an
  operator gave it back, and every session minted on it was revoked in the
  same transaction. A later sign-in from the same fingerprint reactivates the
  row in place — subject to the limit — rather than creating a second one.
- **BLOCKED** is an operator decision. Sign-in from that fingerprint is refused
  with `DEVICE_BLOCKED` until an operator unblocks it, and the end-user cannot
  release their way out of it. Unblocking returns the device to RELEASED, not
  ACTIVE: it takes a slot again only when it next signs in, and only if the
  limit allows, so unblocking is never a way past `max_devices`.
  A block stops one machine. To stop the person on every machine, ban the
  end-user instead ([auth.md → Banning an end-user](auth.md#banning-an-end-user)).

Rows are never deleted by the API. A released device is history the operator
can still see.

## The device limit is an entitlement

There is no `maxDevices` setting on the Application. The cap is the
`max_devices` **FEATURE** entitlement on a plan:

```json
{ "kind": "FEATURE", "key": "max_devices", "valueType": "INT", "value": "3" }
```

It resolves through the ordinary entitlement union — the MAX across the
end-user's active subscriptions (of plans that carry a `priority`, only the
highest one held; see [billing-architecture.md](billing-architecture.md)), with the Application's default plan supplying
the free tier — so a plan upgrade raises the cap without anyone touching a
device row, and a downgrade lowers it for the *next* device rather than evicting
one, unless the Application says otherwise (see
[Devices over a lowered limit](#devices-over-a-lowered-limit)). An end-user whose plans grant no `max_devices` feature is uncapped, which
is also what every Application sees until it configures one: adding devices to
Rekey changed nothing for a deployment that has not asked for a limit. A value
of `0` is honoured literally: no new device is admitted, while devices that
are already ACTIVE keep signing in. A numeric value declared as a `STRING`
feature is read as the number it spells.

The check-then-insert runs under a per-`(application, end-user)` advisory lock,
the same way `licenses/verify` serialises seat allocation, so ten concurrent
first sign-ins from ten new machines register exactly `max_devices` of them.

When a new device is refused, the refusal carries the ACTIVE devices that fill
the cap — id, label, first and last seen — so your client can show the user
which machine to release rather than a dead end. The refused sign-in issued no
token, so releasing takes one of three routes:

- With `deviceBinding: optional`, sign the user in **without** `device`, call
  `DELETE /api/v1/users/me/devices/:id` with that session, then sign in again
  with the fingerprint.
- Have your own backend release it: `POST /api/v1/devices/:id/release` with
  the secret key, no user token needed.
- Let an operator release it: `POST /api/v1/tenant/applications/:id/end-users/:euid/devices/:deviceId/release`,
  or the `release_device` MCP tool.

With `deviceBinding: required` the first route is closed to your apps, because
it needs a session the policy refuses. It stays open on
[a website you listed](#a-website-next-to-a-desktop-app), whose server signs
users in without a device. The hosted portal
still offers it: set the same `INTERNAL_CALLER_SECRET` on the API and on the
portal, and the portal signs users in without a device. That portal session
holds no slot, and the API honours it only on requests that carry the secret, so it
reaches nothing but the portal. Without the secret, build the release into
your backend.

## Selling extra devices

A customer holding several plans gets the **highest** `max_devices` among
them, never the sum. So an add-on plan granting `max_devices` 1 adds nothing to
a base plan that already grants 1: the customer still has one device.

Sell extra devices as steps instead, each step a plan that can only be bought
after the one before it (`requiresPlan`, or "Can only be bought after" on the
plan in the panel):

| Plan | `max_devices` | Price | `requiresPlan` |
|---|---|---|---|
| `pc_1` "Extra PC" base | 1 | your base price | none |
| `pc_2` | 2 | 4.99 | `pc_1` |
| `pc_3` | 3 | 4.99 | `pc_2` |
| `pc_4` | 4 | 4.99 | `pc_3` |
| `pc_5` | 5 | 4.99 | `pc_4` |

Put `max_devices` on the Application's default plan too (1, or whatever a
customer gets without buying): otherwise a customer whose only step is
refunded or canceled has no limit at all.

Each step is priced at one step, and five devices cost the base price plus four
steps, because checkout refuses `pc_5` with `BILLING_REQUIRED_PLAN_NOT_HELD` (409)
until the customer currently holds `pc_4`, and so on down. "Holds" is the rule
entitlement resolution uses: an ACTIVE, TRIALING or PAST_DUE purchase that has
not been canceled or expired, and, for a plan given for a set time, whose
time has not run out. A paid one-time purchase holds.
On an org-billed Application the requirement is checked for the same subject
the purchase is for: the organization, or the customer alone.

Without `requiresPlan`, four plans granting 2, 3, 4 and 5 at 4.99 each sell five
devices for 4.99. The Plans list warns on each plan a customer can take without
paying for a cheaper step first (`ladderWarnings` on
`GET /api/v1/tenant/applications/:id/plans`). Plans are compared in every
currency both are priced in, and the warning names a currency where the larger
step's lowest price is no higher than the smaller step's. It clears when the chain is set or the plan costs more than
every cheaper step in every currency they share. The warning covers plans with
no rank; a ranked plan is a tier, not a step, and is left out. It never blocks
a save.

Archiving a step is allowed, but a plan that requires it can then be bought
only by customers who already hold the archived step. The Plans list warns on
that plan too. The Application's default plan, which every signed-in customer
gets, cannot have a requirement, and a plan that has one cannot be made the
default: either save is refused with `DEFAULT_PLAN_HAS_REQUIREMENT` (409).

`requiresPlan` gates checkout and the self-serve free tier
(`POST /api/v1/billing/subscribe`) only. An operator grant, an import or an external
billing system can give anyone any plan.

**Refunding a middle step.** A step is a one-time purchase, so a refund that
settles its payment in full ends it: the customer stops holding that step, its
licence is revoked, and they can no longer buy a step that requires it. They
keep the highest `max_devices` among the steps they still hold, so a full
refund of `pc_3` for someone holding `pc_2`, `pc_3` and `pc_4` leaves them at 4.
Steps already bought stay: the requirement is checked when a step is bought,
not afterwards. A partial refund or a chargeback ends nothing; to take the step
back then, cancel that purchase by hand
(`POST /api/v1/tenant/applications/:id/end-users/:euid/subscriptions/:subId/cancel`
with `{"atPeriodEnd": false}`). See [billing.md](billing.md#refunds).

## Binding a session to a device

Every endpoint that mints a session — `POST /auth/sign-in`, `/auth/sign-up`,
`/auth/mfa-verify`, `/auth/refresh`, `/auth/oauth/:provider/callback`,
`/auth/magic-link/verify`, `/auth/passkey/authenticate/complete` — accepts an
optional `device` object:

```json
{ "email": "…", "password": "…", "device": { "fingerprint": "sha256:…", "label": "Work laptop" } }
```

When present, the device is registered (or refreshed) through the limit
described above **before** any token is issued, so a machine over the cap
never gets a session. The result is a session that knows its machine:

- `AuthResult.deviceId` names the device.
- The access token carries a `dev` claim with the same id. It is a claim, not
  an authorization: `requireUserSession` surfaces it as `request.deviceId`,
  and anything that needs to trust it resolves the row and checks `status`,
  the way `oid` is re-confirmed against membership.
  `GET /auth/me?include=device` returns that row for the session's own
  device, and refuses the session outright once the device is released or
  blocked (see [auth.md](auth.md#authorising-requests-in-your-own-backend)).
- The refresh token records `deviceId`, and every rotation carries it.
- `GET /auth/sessions` lists `deviceId` per session, so "sign out this
  laptop" is `DELETE /auth/sessions/:id` for the session on that device — or
  release the device, which revokes every session on it at once.

Clients that send no `device` see no change at all: `deviceId` is `null`,
there is no claim, and nothing is registered. Browser SDKs never send one.

### Through the framework SDKs

`@rekey.dev/node` takes `device` on `auth.signIn`, `auth.signUp`,
`auth.mfaVerify` and `auth.refresh(token, { device })`.

`@rekey.dev/nextjs` takes it on `signIn`, `signUp` and `mfaVerify`, and on
`auth({ device })` / `refreshSession({ device })` so the rotation identifies the
same machine the sign-in did. `@rekey.dev/astro` takes it in the config that
`getSession` and `rekeyMiddleware` already accept, which covers its refresh; the
sign-in there is the Node SDK's call.

Sending a device at sign-in and then refreshing without one is the case to
avoid. It is not refused, but the chain never proves it is the same machine,
and a chain that should have become bound never does.

### Refresh and the stolen-token case

A chain bound at sign-in stays bound. If a refresh **also** carries a
`device`, it must be the same fingerprint — a refresh token presented from a
different machine is treated like a replayed one: `401
REFRESH_TOKEN_DEVICE_MISMATCH`, and every session for that user is revoked. A
chain that was never bound may be bound by the first refresh that identifies
itself (a client that started sending fingerprints mid-session), and one that
stays unbound is left alone.

### Requiring a binding

`authConfig.deviceBinding` is `optional` by default. Set it to `required` and
the primary sign-in flows refuse without a `device` (`400
DEVICE_FINGERPRINT_REQUIRED`), except from
[a website you listed](#a-website-next-to-a-desktop-app) and from the hosted
portal when it carries `INTERNAL_CALLER_SECRET` (see above). Refresh is never gated by it, so flipping the
switch on a running Application does not sign anyone out; it changes what the
next sign-in needs. Set it with `PATCH /tenant/applications/:id/auth-config`
or the `update_auth_config` MCP tool.

A session stays bound to the device that minted it. A refresh or an
organization switch on a session whose device has since been released is
refused (`SESSION_DEVICE_RELEASED`, or `DEVICE_BLOCKED` when an operator
blocked it) rather than quietly bringing the device back; only a primary
sign-in re-registers a released device.

### A website next to a desktop app

A plan that allows one device should mean one computer, and the customer also
needs to sign in on your website. List the website, and its server signs users
in without a device while the desktop app still has to name one.

1. **List the address.** Panel → your product → Settings → Sign-in methods →
   Devices → **Websites that sign in without a device**, or `websiteOrigins`
   with `PATCH /api/v1/tenant/applications/:id/auth-config`. Enter scheme and
   host with no path, such as `https://example.com`. `https://www.example.com`
   is a separate entry, and `http` is accepted on localhost only. An empty list
   exempts no website.
2. **Name it on every call from the website's server**, together with the
   secret key. The SDKs send the `X-Rekey-Website` header for you:

   | SDK | Setting |
   |---|---|
   | `@rekey.dev/nextjs` | `REKEY_WEBSITE_URL=https://example.com` |
   | `@rekey.dev/astro` | `REKEY_WEBSITE_URL`, or `website` in the config |
   | `@rekey.dev/node` | `new Rekey({ apiUrl, secretKey, website: 'https://example.com' })` |

3. **Leave the desktop app as it is.** It sends `device: { fingerprint, label? }`
   on sign-in, sign-up and two-factor verification.
4. **Give each app its own redirect URI** for Google and the other providers. See
   [auth.md](auth.md#more-than-one-redirect-uri-a-website-and-a-desktop-app).

It covers every primary sign-in: password, sign-up, social, token exchange,
magic link, passkey, and the two-factor step that finishes one. The session
holds no device slot, does not appear in the device list, and stays that way
when it is refreshed.

**What stops a desktop app from using it.** The secret key does. The address is
only a label, which any program could send, so Rekey ignores it on a
publishable key and answers `403 WEBSITE_SIGN_IN_NOT_ALLOWED`. The session is
held to the same rule afterwards: its access and refresh tokens work only on
calls that carry the secret key and a listed address. Copied into a desktop
app, they are refused. Three things to keep in mind:

- Never ship the secret key in an app. If one leaks, replace it. The IP allowlist
  (Panel → Settings → Allowed origins & IPs) limits where secret keys work.
- If one server serves both the website and the desktop app, name the website
  only on the website's calls: `rekey.with({ website })`, on a client built without one. A server that adds it
  to a desktop app's calls gives that app a session with no device.
- A sign-in that names a device is bound to it, whether or not the website is
  named.

**What the website gives up.** Its access token works through your server only.
The browser cannot use it with the publishable key, and it cannot approve
another app through OpenID Connect or MCP. It is always signed with HS256, so
check it by calling Rekey, not offline with JWKS. After you remove an address,
every call that names it is refused, so customers signed in on that website are
signed out at their next request.

**If your website registered placeholder devices** to get past
`DEVICE_FINGERPRINT_REQUIRED`, list the website and deploy the setting above,
and stop sending the made-up fingerprint. Then release the placeholders, under
Customers in the panel or from your backend:

<!-- snippet: no-check a fragment: the client and the end-user id -->
```ts
const { items } = await rekey.devices.list(endUserId, { status: 'ACTIVE' });
for (const device of items) {
  if (device.label === 'My website') await rekey.devices.release(device.id, endUserId);
}
```

Each release frees the slot and ends the website session that held it, so the
customer signs in on the website once more. If the website also serves your
`hostedAuthorizeUrl` page, keep sending a device from that page: approving
another app needs a session with a device
([oidc-provider.md](oidc-provider.md)).

With `deviceBinding: optional` none of this is needed, and the header has no
effect: a sign-in without a device is an ordinary session.

### Errors a client should handle

| Code | Status | When | `details` |
|---|---|---|---|
| `DEVICE_LIMIT_REACHED` | 403 | A new (or released) device would exceed `max_devices`. | `{ selfRelease, limit, devices: [{ id, label, firstSeenAt, lastSeenAt }] }` — the active devices to release, and whether the user may release one themselves. |
| `DEVICE_BLOCKED` | 403 | An operator blocked this fingerprint. | — |
| `DEVICE_SELF_RELEASE_DISABLED` | 403 | `deviceRelease` is `server_only` and the end-user tried to release a device with a publishable key. | — |
| `DEVICE_FINGERPRINT_REQUIRED` | 400 | `deviceBinding` is `required` and the body had no `device`. | — |
| `WEBSITE_SIGN_IN_NOT_ALLOWED` | 403 | `deviceBinding` is `required`, the body had no `device`, and `X-Rekey-Website` named a site that is not listed or came with a publishable key. | — |
| `SESSION_DEVICE_RELEASED` | 401 | A refresh or organization switch on a session whose device was released since. | — |
| `REFRESH_TOKEN_DEVICE_MISMATCH` | 401 | A bound chain was refreshed from a different fingerprint. All sessions revoked. | — |

## Managing devices

Three surfaces over one service. Every one scopes by (application, end-user)
and answers 404 across either boundary, so a device id from another user or
another Application is indistinguishable from a typo.

| Surface | Credential | Routes |
|---|---|---|
| End-user | publishable key + user JWT | `GET /api/v1/users/me/devices` (redacted: no IP, no operator notes) · `DELETE /api/v1/users/me/devices/:id` |
| Your backend | secret key (`auth:read` / `auth:write`) | `GET /api/v1/devices?endUserId=` · `POST /api/v1/devices/:id/release` `{ endUserId }` |
| Operator | panel session | `GET …/end-users/:euid/devices` · `POST …/devices/:id/release` · `POST …/devices/:id/block` `{ reason? }` · `POST …/devices/:id/unblock` under `/api/v1/tenant/applications/:id` |

**Release** gives the slot back and revokes every session minted on the
device, in one transaction — including the caller's own refresh chain when it
is the same device. The API refuses that device's access tokens on their next
use (their `dev` names a device that is no longer ACTIVE, and their `sid` a
revoked session), and only those: the user's sessions on other devices keep
working without a refresh. An offline verifier cannot see a release, so a
locally verified token stays valid until it expires. It is idempotent. A blocked device is
not its owner's to release. `data.releasedBy` on the webhook and the
security-events trail say who asked: `end_user`, `operator`, `server`
for the secret-key route, or `system` when Rekey released a device over a
lowered limit.

### Devices over a lowered limit

When the only plan that granted `max_devices` is refunded in full or canceled,
the customer has no limit at all, unless the Application's default plan sets
one: no `max_devices` means uncapped. Put `max_devices` on the default plan to
keep a floor.

`max_devices` only refuses a new device. An end-user who registered five and
then moved to a plan that allows two still holds five, and by default
(`authConfig.deviceOverLimit: keep`) all five stay signed in. Set it to
`release_oldest` or `release_newest` (panel: Settings, Sign-in
methods, Devices, Devices over the limit) and Rekey releases the surplus itself.

| Value | What is released |
|---|---|
| `keep` | Nothing. New devices are refused until the end-user is back under the limit. |
| `release_oldest` | The devices first used longest ago, until the count meets the limit. |
| `release_newest` | The devices first used most recently. |

The order is by `firstSeenAt`, which a sign-in does not move, so the device
that happens to ask has no say in which ones go. It runs the next time any of
the end-user's devices signs in or refreshes, whatever lowered the limit: a
downgrade, an edited plan, a subscription that ended where the default plan
sets a lower `max_devices` (with no default limit the end-user is uncapped
and nothing is released). Until then nothing
changes, so a user with no active device keeps their rows as they are. Only a
sign-in or refresh that carries a `device` triggers it, so it holds for an
Application whose `deviceBinding` is `required`. Each
release is an ordinary one: the sessions on that device end, and
`device.released` goes out with `releasedBy: system`. A released device that
asks again gets `DEVICE_LIMIT_REACHED` like any other device over the limit.

### Keeping release with your support team

`authConfig.deviceRelease` is `self_service` by default. Set it to
`server_only` (panel: Settings, Sign-in methods, Devices, Device release) and
`DELETE /api/v1/users/me/devices/:id` from a publishable key answers `403
DEVICE_SELF_RELEASE_DISABLED`, whatever the device id, so the refusal says
nothing about which devices exist. A user at the limit then asks your support
team, who release the device under Customers, or your backend releases it
with a secret key. Both of those, and the same `/users/me` call made with a
secret key, keep working. The end-user can still list their devices, so they
can tell support which one to free. `DEVICE_LIMIT_REACHED` carries
`details.selfRelease: false` and a `fix` without the self-service route, so a
client knows to show "contact support" instead of a release button. A
signed-in devices screen learns the policy only from that 403, so render the
release button from your own configuration, or catch
`DEVICE_SELF_RELEASE_DISABLED` and swap in the support copy. Releasing from
your backend on a visitor's request undoes the setting; keep that route to
your support tooling.

It only holds with `deviceBinding: required`. With binding optional, a user
at the limit can sign in without a fingerprint and holds no slot at all. A
listed website calls with the secret key, so its release calls keep working:
leave the release button out of the website too. The
hosted portal's session holds no slot either, but it reaches only the portal,
and its release call uses the publishable key, so it meets the same 403. Like
`max_devices` itself, it is a policy for your own clients, not a lock: the
fingerprint is computed by the client, so someone who can run a modified one
can present a fingerprint already registered to them and share that slot. Two
things free a device regardless of this setting: proving the mailbox of an
unverified account releases every device on it, so a squatter cannot keep a
slot, and `POST /licenses/deactivate` frees a licence seat for anyone holding
the licence key.

**Block** and **unblock** are operator decisions and exist on the operator
surface only. The `reason` never reaches the end-user, who sees
`DEVICE_BLOCKED` and nothing else. Unblocking returns the device to RELEASED.

Node SDK: `rekey.devices.list(endUserId, { status })` and
`rekey.devices.release(deviceId, endUserId)` for the secret-key surface.

## License seats and devices

A license activation is a machine's hold on a seat, keyed by the same
opaque fingerprint. Since 2.1.0 it has always been possible to *take* a seat
(`POST /licenses/verify`); it is now possible to give one back:

- `POST /api/v1/licenses/deactivate` `{ key, machineFingerprint }` — the
  customer's software calls it before a re-image or on uninstall. Same
  deterministic body as verify (`ok: false` + `reason` for an unknown, revoked
  or expired key, never an HTTP error), idempotent (`released: false` when the
  machine held no seat). SDK: `rekey.licenses.deactivate(...)`.
- Operators see every activation at `GET …/licenses/:licenseId/activations`
  (`releasedAt` marks freed seats) and can release one at
  `POST …/licenses/:licenseId/activations/:activationId/release`.
- The licence's holder sees its machines at
  `GET /api/v1/users/me/licenses/:licenseId/activations` (a label, the start of
  the fingerprint as `fingerprintHint`, first and last seen, `ACTIVE` or
  `RELEASED`) and frees one without the key at
  `DELETE /api/v1/users/me/licenses/:licenseId/activations/:activationId`, with
  their own session. That runs the same policy as `deactivate` and answers the
  same body. A licence pooled to an organization is listed for its members and
  freed by its OWNER and ADMIN tiers; any other licence id answers 404
  `LICENSE_NOT_FOUND`. SDK: `rekey.licenses.listMyActivations(...)` and
  `rekey.licenses.releaseMyActivation(...)`.
- The holder gets a new key at `POST /api/v1/users/me/licenses/:licenseId/key`
  with their own session. The answer carries the full `key` once, the licence
  and `activationsReset`. Rekey stores only a hash of a key, and a licence that
  a purchase provisions is issued with nobody watching, so this is how its
  buyer first holds a key: show it to them straight away. The previous key
  stops working and its machines must activate again with the new one. A
  licence pooled to an organization needs its OWNER or ADMIN tier, a revoked
  licence answers 409 `LICENSE_REVOKED`, and the call is refused during
  impersonation and limited to five a minute. Recorded as
  `license.key_replaced_by_holder`. SDK: `rekey.licenses.replaceMyKey(...)`,
  and `client.replaceLicenseKey(...)` in the browser.

`deactivate` proves possession of the key and nothing else. On a `SEATS`
licence shared by a team, any holder of the key can release any machine's
seat, including a colleague's; the fingerprint is client-computed and not a
secret. If that matters, release seats through your own backend
(operator activation release) rather than from the client.

A released activation stops counting toward `seatsAllowed`; the next verify
from the same machine reactivates it in place rather than inserting a second
row. When the license holder has a Device with the same fingerprint, the
activation's `deviceId` points at it, so the seat list and the device list
describe the same machines. Emits `license.deactivated`.

Verification **links** but never **registers**: a machine that only ever
verifies a license key has an activation and no Device, and takes no session
slot. `max_devices` therefore bounds two pools independently, the machines a
user signs in from and the machines a license is activated on, each capped at
the same number.

## Erasure and throttling

A fingerprint is a machine identifier the person supplied, so GDPR erasure
deletes their devices outright and tombstones the fingerprint on any license
activation that is retained for seat accounting — see
[data-erasure.md](data-erasure.md).

`POST /licenses/verify` and `/deactivate` are throttled per (application,
IP) at 60 requests a minute: a key guesser is bounded to one attempt a second
per address against each Application, and one Application's launch traffic
cannot throttle another's. Unlike the credential routes, the licence routes
fail open when the limiter's store is unreachable, because verify is what
every client calls at launch. The per-Application auth ceiling, which fails
closed by design, is deliberately not applied to these routes.

## Webhook events

| Event | When |
|---|---|
| `device.registered` | A new fingerprint was registered at sign-in or refresh, or a released device came back (`data.reactivated`). A sign-in from an already-active device emits nothing; licence verification registers nothing. |
| `device.released` | The end-user, an operator or your backend gave the slot back. `data.sessionsRevoked` says how many sessions ended with it; `data.releasedBy` is `end_user`, `operator`, `server`, or `system` for a device Rekey released over a lowered limit. |
| `device.blocked` | An operator blocked the device; its sessions were revoked. |
| `device.unblocked` | An operator lifted the block. The device is RELEASED. |
| `device.limit_reached` | A new device was refused. `data.devices` lists the active devices filling the cap. |
| `license.deactivated` | A machine gave back its license seat: `POST /licenses/deactivate` (`releasedBy: client`), the holder from their account (`end_user`) or an operator release (`operator`). `data.license` and `data.machineFingerprint`. |

Every payload except `device.limit_reached` carries `data.device` with `id`,
`endUserId`, `fingerprint`, `label`, `status` and the timestamps. See
[webhooks.md](webhooks.md) for the envelope and signature.

### The limit also bounds licenses

A `SEATS` license carries its own cap (`seatsAllowed`, what was bought). A
`PERPETUAL` or `TIMED` license held by an end-user is bounded by that user's
`max_devices` entitlement, when their plans grant one — the same number that
bounds their sessions — and refuses further machines with
`seats_exhausted`. Holders whose plans grant no such feature stay uncapped,
as every deployment was before the entitlement existed. Org-pooled licenses
have no single end-user to resolve for and follow only `seatsAllowed`.

## Related surfaces

Backends that hold no user token can read entitlements by end-user
(`GET /api/v1/billing/entitlements/for-user?endUserId=`) and look users up
(`GET /api/v1/users?email=`, `GET /api/v1/users/:id`) with the secret key;
operators have `list_devices`, `release_device`, `block_device` and
`unblock_device` over MCP, and end-users `list_my_devices`. Legacy accounts
come over through `POST /api/v1/users/import` (see [auth.md](auth.md)).

Releasing or blocking a device removes it from an open support case that names
it, and closes the case when it was the last one. Unblocking it or signing in
on it again does not put it back. See [support-mode.md](support-mode.md).

## Not yet

An offline-verifiable activation token with a grace period, for clients that
must keep working without network for a bounded time.
