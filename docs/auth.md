# End-User Auth

This is what your customer's *users* go through to sign up and sign in to the customer's app. It is distinct from:

- The Application secret key (`rp_live_*`) — the customer's *server* presents that to Rekey.
- The bootstrap admin key (`SUPER_ADMIN_KEY`) — operators present that to manage Tenants/Applications.

## Flow at a glance

```
Browser                  Customer's server                 Rekey
   │                            │                              │
   │ ─── { email, password } ──>│                              │
   │                            │ POST /api/v1/auth/sign-up    │
   │                            │  Authorization: Bearer rp_live_xxx
   │                            │  body: { email, password }   │
   │                            │ ────────────────────────────>│
   │                            │                              │
   │                            │ <──── 201 { endUser, accessToken, refreshToken }
   │                            │                              │
   │ <─── set cookie / token ───│                              │
   │                            │                              │
   │ ─── (later request) ──────>│                              │
   │                            │ GET /api/v1/users/me/        │
   │                            │  Authorization: Bearer rp_live_xxx
   │                            │  X-Rekey-User-Token: <jwt> │
   │                            │ ────────────────────────────>│
   │                            │ <──── 200 { id, email, ... } │
```

The **customer's server** is the trusted intermediary. It holds the Application secret key. It receives the user's password (over TLS) and forwards it to Rekey. It receives the JWT and decides how to ship it back to the browser (cookie, response body, whatever the customer wants).

The browser **never** sees the Application secret key. The browser **may** see its own JWT (in a cookie or localStorage); that JWT is bound to one Application and one EndUser via the cross-app guard described below.

## Endpoints

### `POST /api/v1/auth/sign-up`

Creates a new EndUser in the calling Application.

```json
// request
{ "email": "alice@example.com", "password": "correct-horse-battery-staple", "metadata": { "name": "Alice" } }

// response (201)
{
  "success": true,
  "data": {
    "endUser": { "id": "...", "applicationId": "...", "email": "alice@example.com", "emailVerified": false, "metadata": { "name": "Alice" }, "createdAt": "..." },
    "accessToken": "<jwt>",
    "accessTokenExpiresAt": "...",
    "refreshToken": "<opaque>",
    "refreshTokenExpiresAt": "...",
    "mfaRequired": false,
    "isNewUser": true
  }
}
```

Errors: `EMAIL_ALREADY_EXISTS` (409, see below for when), `EMAIL_NOT_VERIFIED` (403, when the Application requires a verified address), `EMAIL_VERIFIED_REQUIRES_SECRET_KEY` (403), `PASSWORD_TOO_SHORT` (400), `AUTH_METHOD_DISABLED` (400), and the sign-up policy refusals `SIGNUP_DISABLED`, `SIGNUP_REQUIRES_SECRET_KEY` and `SIGNUP_EMAIL_DOMAIN_NOT_ALLOWED` (403, see [Sign-up email rules](#sign-up-email-rules)).

`emailVerified: true` in the body (secret key only) creates the account already verified and sends no verification email. Send it when your server has confirmed the person owns the address. A publishable key that sends it is refused with `EMAIL_VERIFIED_REQUIRES_SECRET_KEY`.

#### An unverified account belongs to whoever proves the mailbox

Sign-up asks for no proof of the address, so anyone can register a password for an address they cannot read. Until the address is confirmed the account is unverified (`emailVerified: false`), and two rules apply to it whoever created it, a browser, your server or an import:

1. **It cannot gain another way to sign in.** Passkey registration, MFA enrolment and linking a provider (`/auth/oauth/:provider/link/*`) answer 403 `EMAIL_NOT_VERIFIED`. Offer those after verification, not straight after sign-up.
2. **The first proof of the mailbox takes the account.** A magic-link sign-in, a social sign-in whose provider verified the same address, or a completed password reset marks the address verified and, in the same step, removes everything set before it: the password (a reset replaces it with the new one), every session, passkeys, a second factor, other linked providers, pending reset, verification and sign-in links, device bindings, organization invitations the account sent that nobody accepted, and the keys of its personal licences (see below). The user id, role, metadata, profile, subscriptions, credits, licences and organization memberships stay. The person who proved the mailbox gets a fresh session.

When that happens Rekey records the security event `auth.unverified_account_claimed` and sends a `user.updated` webhook with `changed: ["emailVerified", "credentials"]`. When a password, passkey, linked provider or licence key was removed, it also mails the address the `account_claimed` notice ("your earlier sign-in details were removed, set a new password"). A reset always sends `password_changed`, and the notice as well when it removed more than the password.

**Licence keys.** A licence key is shown once, to whoever was signed in when it was issued, and it activates devices by itself. On a claim, each personal licence of the account gets a new key that nobody is shown and its activations are removed, so a key the first registrant saw stops working. An account that has a successful payment keeps its keys and activations: the key was mailed to the address, and the usual case is a buyer who never confirmed and later resets a password. The licence, its plan and its seats stay with the account, and `user.updated` lists `licenseKeys` in `changed`: issue the user a fresh key when you see it. Licences pooled to an organization keep their keys, because other members use them.

**In-flight sign-ins.** The claim holds the account while it revokes. A password sign-in, refresh or other sign-in that verified just before it gets no session: 401 `INVALID_CREDENTIALS`, `REFRESH_TOKEN_REVOKED` or `CREDENTIAL_SUPERSEDED`. The same holds across a password change, a reset and sign-out everywhere. If what the account holds should be reviewed when its sign-in details change hands, that webhook is the moment.

The verification link is different. It confirms the sign-up it belongs to, password included, so the ordinary "sign up, click confirm, sign in" flow is unchanged.

**What that leaves open, exactly.** `POST /auth/verify-email` takes the token alone, with no session. If someone registers another person's address with a password, the verification email goes to that person, and if they confirm with it, the account becomes verified with the registrant's password still on it: the registrant can sign in, and no claim will ever run for that account, because it is no longer unverified. Operators are protected against this by requiring a session of the account to confirm ([tenant-auth.md](tenant-auth.md#confirming-an-operators-email-address)). End users are not, because with `requireEmailVerification: true` a fresh sign-up has no session to present: the verification link is the only way such an account ever gets one. What stands in the way is the email's own text (the default says to confirm only if you signed up yourself, and that confirming keeps the password chosen at sign-up) and, afterwards, nothing automatic. If your Application gives accounts something worth squatting for, keep that sentence in a customised `email_verification` template, and consider confirming addresses with a magic link instead of a verification link: a magic-link sign-in is a claim, and removes the earlier password.

One exception: an unverified account that already has MFA enrolled (possible only for accounts enrolled before this rule) is neither wiped nor marked verified by a mailbox proof. The sign-in asks for the code first. A correct code shows the person at the mailbox is the person who enrolled, so the account is marked verified and keeps everything. Without the code nothing changes. A social sign-in held this way does not link the provider until the code is given.

Signing up again with an address that already has an unverified account never replaces its password. The owner's way in is a reset or a magic link.

#### Accounts verified before 2.2.0

Before 2.2.0 a magic-link sign-in marked an account verified and left its password in place (so did a Google or GitHub sign-in for operators). If someone had registered a person's address with a password first, and the person later signed in by link, the account is verified today and the first registrant's password still signs in to it. The upgrade does not change those accounts, for a reason worth stating exactly:

- **What would identify one:** a consumed sign-in link (or a linked provider identity) and no consumed verification or reset link.
- **Why the database cannot say:** sign-in links are deleted as soon as they expire (15 minutes), and reset and verification links are deleted when they expire too (`lib/token-prune.ts`). After that, an account that was verified by a sign-in link, one verified by its verification link, and one whose owner reset the password all look the same: `emailVerified: true` with a password. A linked provider identity survives, but it does not say whether a verification link was also used, and most accounts with both a password and a provider belong to one person.
- **What was therefore not done:** no password was removed and no session ended on upgrade. Wiping every verified account that has a password and has ever used a link or a provider would sign out and lock out mostly honest users.

The accounts worth a look are verified, have a password, were created by password sign-up, and last signed in another way. This lists them for one Application (it misses one whose first registrant has signed in by password since, and includes honest users who use both):

```sql
SELECT u.id, u.email, u.created_at, u.last_sign_in_via
FROM end_users u
WHERE u.application_id = '<application id>'
  AND u.email_verified = true
  AND u.password_hash IS NOT NULL
  AND u.created_via = 'password'
  AND u.last_sign_in_via IN ('magic_link', 'oauth');
```

For any you are unsure of, end the sessions (`POST /api/v1/tenant/applications/:id/end-users/:euid/sessions/revoke-all`) and send a password reset (`…/send-password-reset`): the reset replaces the password, and the first registrant's stops working. Operators are a narrower case. The old operator magic link never marked an address verified; only a Google or GitHub sign-in did, and it left the password. Operator reset links are kept, so an operator who is verified, has a password and has never completed a reset is one whose password predates that provider sign-in:

```sql
SELECT u.id, u.email, u.created_at
FROM tenant_users u
WHERE u.email_verified = true
  AND u.password_hash IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM tenant_password_reset_tokens t
    WHERE t.tenant_user_id = u.id AND t.consumed_at IS NOT NULL
  );
```

That is still mostly people who signed up with a password and later used the Google button themselves (and every Rekey Cloud buyer, whose placeholder password nobody knows), and nothing records which provider sign-in it was, so these are not wiped either. An operator on that list ends it for their own account by changing or resetting the password, which signs out every session.

#### What sign-up says about an address that is taken

| Application | Publishable key | Secret key |
|---|---|---|
| `requireEmailVerification` on | **403 `EMAIL_NOT_VERIFIED`**, the same status, body and headers a new address gets | 409 `EMAIL_ALREADY_EXISTS` |
| `requireEmailVerification` off (default) | 409 `EMAIL_ALREADY_EXISTS` | 409 `EMAIL_ALREADY_EXISTS` |

With verification required, a new sign-up gets no session anyway, so a taken address is answered identically and a browser cannot use sign-up to learn which addresses have accounts. Show "check your inbox" for `EMAIL_NOT_VERIFIED` on sign-up; a form that waited for `EMAIL_ALREADY_EXISTS` to say "sign in instead" will not see it. The owner of the address is told by email instead: `signup_existing_account` (you already have an account, sign in or reset) for a verified account, `signup_finish_setup` (a link to choose a password) for an unverified one. Both count against the [per-recipient email limit](#how-much-auth-email-one-address-can-be-sent).

With verification off, sign-up hands out a live session, which no refusal can imitate, so the 409 stays and an address can be tested this way. Two things bound it: 10 sign-ups a minute and 30 an hour per (Application, client address) from a publishable key, whatever emails they name. **Turning on `requireEmailVerification` is how you close it.**

Email is normalised to lowercase before storage. Email is unique per Application — the same address can exist in multiple Applications as separate users.

#### Signing up with a team invitation

Someone invited to an organization may have no account yet. Send the token from their invitation email with the sign-up:

```json
POST /api/v1/auth/sign-up
{ "email": "sam@example.com", "password": "…", "invitationToken": "<token from the link>" }
```

While the invitation is pending and names the same address:

- the account is created even when `signupMode` is `invite_only` or `secret_only`, for this one sign-up. The [email rules](#sign-up-email-rules) still apply;
- the person joins the organization in the same step, so the invitation cannot be used again;
- the address is marked verified, **if the token is the one from the email**. The API also returns a token to whoever created the invitation. That copy opens sign-up and joins the organization too, but it does not show that the person signing up reads the mailbox, so the address stays unverified and gets the usual verification email.

Any other token (unknown, expired, revoked, used, or for another address) is ignored. The answer is then the same as without one: `SIGNUP_DISABLED` where sign-up is closed, an ordinary account where it is open. Someone who already has an account signs in and accepts the invitation instead.

Only password sign-up takes an invitation. A product with the password method off and sign-up closed has to create the customer first.

### `POST /api/v1/auth/sign-in`

Authenticates an existing EndUser. Same response shape as sign-up, with `isNewUser: false`. Errors: `INVALID_CREDENTIALS` (401) for any auth failure (wrong email *or* wrong password *or* user signed up via OAuth). One code on purpose, so it never discloses which.

### Sign in with an emailed code

A six-digit code does what a magic link does for someone who reads their mail on another device, or signs in from an app a link cannot open. It is on whenever the `magic_link` method is.

```json
POST /api/v1/auth/email-code/start    { "email": "sam@example.com" }
POST /api/v1/auth/email-code/verify   { "email": "sam@example.com", "code": "048213" }
```

`start` emails the code and answers `{ "emailSent": true, "expiresInSeconds": 600 }`. With a publishable key that body never changes, so it does not say whether the address has an account. With a secret key `emailSent` is the real outcome: do not show it to the person. The code itself is never in a response, with either key, so a product that cannot send email cannot use this.

`verify` answers like `/auth/sign-in`: a session, or `mfaRequired: true` with a challenge for an account that has two-factor. It proves the mailbox, so it verifies the address and [takes an unverified account](#an-unverified-account-belongs-to-whoever-proves-the-mailbox) exactly as a magic link does, and creates the account for a new address when the sign-up mode allows. It accepts the optional `device` and `client` objects.

- A code works once, for 10 minutes. Five wrong tries end it, and asking for a new code ends the old one.
- Wrong, expired, used, replaced and never sent all answer 401 `SIGN_IN_CODE_INVALID`.
- Only a hash of the code is stored, and it is never written to the email log.
- Codes count towards [how much auth email one address can be sent](#how-much-auth-email-one-address-can-be-sent).

The Node SDK has `rekey.auth.startEmailCode` and `rekey.auth.verifyEmailCode`. The hosted portal offers "Email me a code instead" next to its sign-in link.

### Saying what the client is

Every route that starts a session (sign-up, sign-in, MFA verify, magic-link verify, emailed-code verify, passkey complete, OAuth callback) accepts an optional `client` object:

```json
{ "email": "…", "password": "…", "client": { "platform": "ios", "appVersion": "4.2.0" } }
```

`platform` is one of `web`, `ios`, `android`, `macos`, `windows`, `linux`, `server`, `mcp`, `other`; `appVersion` is up to 32 characters. Without it the platform comes from the User-Agent, which for a browser is enough and for a native app usually is not, so mobile and desktop apps should send it. A server that signs visitors in with a secret key should forward the visitor's User-Agent in `X-Rekey-Client-User-Agent` (the Next and Astro SDKs do); it is ignored from a publishable key. What is recorded, and where it shows, is in [analytics.md](analytics.md#where-they-sign-in-from).

### MFA: `POST /api/v1/auth/mfa-verify` and single-use codes

When the user has TOTP enrolled, sign-in answers `{ mfaRequired: true, mfaChallengeToken }` instead of a session. Exchange the token and a code at `POST /api/v1/auth/mfa-verify` `{ mfaChallengeToken, code }`. The operator panel has the same flow at `POST /api/v1/tenant/auth/mfa-verify`.

Every second-factor credential works once:

- **A challenge token completes one sign-in.** A second `mfa-verify` with the same token answers 401 `MFA_CHALLENGE_USED`, even with a different valid code. Start again from sign-in. A wrong code does not spend the token, so the user can retry within its 5-minute life, up to the usual MFA lockout. Neither does a refusal the session itself would get (`DEVICE_LIMIT_REACHED`, `DEVICE_BLOCKED`, `DEVICE_FINGERPRINT_REQUIRED`, `EMAIL_NOT_VERIFIED`, or `NO_TENANT_MEMBERSHIPS` for operators): those are decided after the code matches but before it is spent, so after releasing a device the user resubmits the same challenge and code. A wrong or reused code is answered as such and never reaches them, so the device list is only ever shown to someone who proved the second factor.
- **A TOTP code is accepted once** (RFC 6238 section 5.2). Once a code is accepted for a user, that code and any older one are refused, on every route that takes one: sign-in verify, step-up (`/auth/mfa/challenge`), `/auth/mfa/setup-confirm`, `/auth/mfa/disable`, and the operator equivalents. The code that confirmed enrolment cannot also complete the first sign-in, so the user waits for the next code (up to 30 seconds). Sign-in verify answers 401 `MFA_CODE_REUSED` and setup-confirm answers 422 `MFA_CODE_REUSED`. The step-up routes that answer with an error (browser re-enrol and disable, passkey enrolment, and the operator setup, disable and passkey enrolment) answer 401 `MFA_CODE_REUSED`, unless a valid password was sent where the route accepts one. `/auth/mfa/challenge` keeps its documented `{ ok: false }` for any code that does not verify, reused or not. A reused code does not count toward the lockout.
- **A backup code is consumed** on success, and concurrent requests carrying the same backup code cannot both succeed. Presenting a spent backup code again at sign-in verify answers 401 `MFA_BACKUP_CODE_USED` so the user knows to pick another one; it still counts toward the lockout. Re-enrolling issues new codes and forgets the spent ones. This is end-user sign-in only: operator sign-in still answers `MFA_CODE_INVALID` for a spent backup code.

The records behind this live in Redis (spent challenge tokens until they expire, the last accepted TOTP step for 120 seconds, which covers the 90-second window plus 30 seconds of clock skew between replicas). Like the lockout counters, they fail closed: if Redis is unreachable, MFA verification answers 503 `DEPENDENCY_UNAVAILABLE` rather than accepting a code it cannot record.

**A user who lost their authenticator and their backup codes** cannot get past this challenge, and cannot turn two-factor off themselves, because that takes a code too. A workspace OWNER or ADMIN removes it for them: `POST /api/v1/tenant/applications/:id/end-users/:euid/mfa/remove` `{ "reason": "…" }`, or **Remove two-step sign-in** on the customer's Security tab in the panel. It deletes the authenticator and its backup codes, fires `mfa.disabled`, and records `end_user.mfa_removed_by_operator` with the operator and the reason. It answers `{ removed: false }` when there was nothing to remove. `GET /api/v1/tenant/applications/:id/end-users/:euid` reports the authenticator as `mfa` (`{ enrolled, enrolledAt }`, or null). Passkeys and sessions are left alone, and where the Application requires two-factor the next sign-in sets up a new authenticator. No support level can be given this action: someone who stole a password asks for exactly this, so confirm who is asking first.

### `GET /api/v1/users/me/`

Returns the current EndUser. Requires **two** headers:

- `Authorization: Bearer rp_live_…`: the Application secret key (or the
  publishable key, from a browser)
- `X-Rekey-User-Token: <jwt>` — the user JWT obtained from sign-up/sign-in

Errors: `USER_TOKEN_MISSING` (401), `USER_TOKEN_INVALID` (401), `USER_TOKEN_WRONG_APPLICATION` (401).

The body is the EndUser plus the session's active organization:
`activeOrganizationId`, `activeOrganizationRole` (the caller's role name in
it) and `activeOrganizationBaseRole` (`OWNER`, `ADMIN` or `MEMBER`), each null
when the session acts for no organization or membership lapsed. `PATCH`
returns exactly the same shape (SDK type `CurrentUserDto`).

`GET /api/v1/auth/me` returns the same thing from the user JWT alone, with no
Application key. Both take `?include=`, described in
[Authorising requests in your own backend](#authorising-requests-in-your-own-backend).

### `PATCH /api/v1/users/me/`

Lets the signed-in EndUser edit **their own** record. Same two headers as the
GET; the JWT is the subject, so there is no user id anywhere in the request and
no way to aim this at another user. It returns the record after the update in
the GET's shape, active organization role fields included (before 2.2.0 it
left out `activeOrganizationRole` and `activeOrganizationBaseRole`).

Only `metadata` is writable. Email, role, password and erasure state are not
self-service and a body naming them is **refused** (`END_USER_UPDATE_INVALID`,
400) rather than silently ignored — the allowlist is closed so that a future
column is not writable by accident.

`metadata` is **shallow-merged at the top level**, not replaced:

| You send | Result |
|---|---|
| key omitted | left exactly as it was |
| `{"a": 1}` over `{"a": {"b": 2}, "c": 3}` | `{"a": 1, "c": 3}` — top-level key replaced wholesale, no deep merge |
| `{"c": null}` | `c` is deleted |
| `{"metadata": null}` | the whole object is cleared |
| `{}` | nothing changes |

Merged metadata is capped at 16KB serialized (`METADATA_TOO_LARGE`, 400); the
cap is checked after the merge, so a stream of small patches cannot grow past
it. **Every** writer applies the same cap — sign-up and the operator end-user
routes included — so an oversized blob cannot arrive by one door and then make
this route permanently un-writable.

One key inside `metadata` is reserved: **`oidc`**, refused here with
`METADATA_KEY_RESERVED` (400). It holds the identity claims the Application
asserts about the user to OpenID Connect relying parties (`name`,
`preferred_username`, `picture`, …), which are the fields an RP provisions
local accounts from — so they are the operator's to write, not the subject's.
Everything else in `metadata`, including top-level keys that happen to share a
claim's name, stays freely writable and is never emitted as a claim. See
[oidc-provider.md](oidc-provider.md#where-profile-claims-come-from).

SDK: `rekey.auth.updateCurrentUser(accessToken, { metadata })`.

## Passkeys

Passkeys are off until you say which domain they belong to. In the panel: your product, Sign-in methods, Verification & sessions, More options, **Passkeys**. Or with the API:

```
PATCH /api/v1/tenant/applications/:id/auth-config
{ "webauthn": { "rpId": "example.com", "rpOrigins": ["https://app.example.com"] } }
```

`rpId` is a bare domain. A passkey made for `example.com` also works on its subdomains. `rpOrigins` lists each page customers sign in from, up to ten; every one must be on `rpId` or a subdomain of it, and https unless it is `localhost`. Anything else is refused with `VALIDATION_ERROR` when you save. `"webauthn": null` turns passkeys off; the ones customers registered stay stored and work again when the same `rpId` is set.

A signed-in customer adds a passkey with `POST /api/v1/auth/passkey/register/start` and `/complete`, and signs in with `POST /api/v1/auth/passkey/authenticate/start` and `/complete`. `@rekey.dev/react` wraps the sign-in pair (`startPasskeyAuthentication` and its completion); `<UserProfile>` lets a signed-in customer add and remove passkeys (list `passkeys` in its `sections`). Until a domain is set, those routes answer 400 `WEBAUTHN_NOT_CONFIGURED`.

## OAuth sign-in and the redirect URI

The redirect URI is the single most misconfigured value in Rekey, and it fails
in a way that explains nothing: the provider bounces the browser to a URL your
app does not serve, so you get a 404 with the provider's `code` sitting in the
query string and no error naming the cause.

**It is YOUR application's URL, never a Rekey one.** Rekey never receives the
provider's redirect. The flow is:

1. your app calls `POST /api/v1/auth/oauth/:provider/start` and gets an
   `authorizationUrl`;
2. it sends the browser there;
3. the provider redirects the browser back to **the redirect URI you
   registered**, which is a route on your own server;
4. your server takes the `code` from that request and calls
   `POST /api/v1/auth/oauth/:provider/callback`, which exchanges it and issues
   Rekey tokens.

Step 3 is the one that surprises people. Pointing the redirect URI at
`api.rekey.dev`, or at a Rekey-hosted page, breaks the flow, because Rekey is
not what the provider is redirecting to.

A sign-in uses the redirect URI configured for the provider. To return
somewhere else, name the address in `redirectUri`, on `start` and again on
`callback`. Rekey accepts two kinds and answers anything else with
`OAUTH_REDIRECT_URI_NOT_ALLOWED`: one of the provider's additional redirect
URIs, described next, or this Application's hosted portal page.

### More than one redirect URI: a website and a desktop app

One Application often has two apps, such as a website and a desktop app, and
each needs its own redirect URI at Google. Keep the website's address as the
provider's redirect URI and list the others under **Additional redirect URIs**
(Panel → your product → Settings → Sign-in providers), or send them with the
provider's config:

```json
PUT /api/v1/tenant/applications/:id/oauth-config/google
{
  "clientId": "…",
  "clientSecret": "…",
  "redirectUri": "https://example.com/api/auth/oauth/google/callback",
  "additionalRedirectUris": ["http://127.0.0.1:47613/oauth/callback"]
}
```

- Works for every provider: Google, GitHub, Microsoft, Discord, GitLab, Slack,
  Apple and generic OIDC. Apple itself accepts only `https` addresses on a
  domain name, so it cannot return to `127.0.0.1` or `localhost`.
- Up to 20, `https` only. A desktop app may use `http` on `127.0.0.1`, `[::1]`
  or `localhost`.
- Compared exactly, port and trailing slash included. Register each one in the
  provider's console too. A GitHub OAuth App holds a single callback URL; a
  GitHub App holds several.
- A save that leaves `additionalRedirectUris` out keeps the stored list. An
  empty list removes them all.
- Account linking (`link/start` and `link/complete`) follows the same rules.

**A sign-in that returns to the user's computer needs PKCE.** Any program on
that computer could be listening on the port, so the code alone must not be
enough to sign in. The app creates a random `codeVerifier`, sends its SHA-256
hash when the flow starts, and sends the verifier itself with the code. Without
them Rekey answers `OAUTH_PKCE_REQUIRED`. PKCE is accepted, and optional, with
an `https` redirect URI.

<!-- snippet: no-check a fragment: the client, and `code` read from the loopback request -->
```ts
import { createHash, randomBytes } from 'node:crypto';

const redirectUri = 'http://127.0.0.1:47613/oauth/callback';
const state = randomBytes(16).toString('base64url');
const codeVerifier = randomBytes(32).toString('base64url');
const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

// 1. Listen on 127.0.0.1:47613, then open the browser at the provider.
const { authorizationUrl } = await rekey.auth.startOAuth('google', state, { redirectUri, codeChallenge });

// 2. The browser comes back to the listener. Check `state`, then exchange the code.
const outcome = await rekey.auth.completeOAuth('google', code, {
  redirectUri,
  codeVerifier,
  device: { fingerprint, label: 'Work laptop' },
});
```

The verifier must be created and kept in the desktop app. If the app calls
Rekey through your own server, the server passes the challenge and the verifier
on and creates neither. With generic OIDC, the issuer has to advertise S256 in
its discovery document; otherwise `start` answers `OAUTH_PKCE_UNSUPPORTED`.

If the Application also limits devices, the website signs in without one. See
[devices.md](devices.md#a-website-next-to-a-desktop-app) for the whole setup.

### The hosted portal

The hosted portal ([portal.md](portal.md)) runs the same four steps for its own
sign-in page, `<PUBLIC_PORTAL_URL>/<slug>/oauth/callback` (or `/oauth/callback`
on its verified custom domain).

Offering a provider in the portal is opt-in, per provider, because it only
works once the provider's console lists the portal page too. Register
`<PUBLIC_PORTAL_URL>/<slug>/oauth/callback` (and the custom-domain form, if
you have one) in the provider's console first, then tick **Offer in the hosted
portal** on that provider (Panel → your product → Settings → Sign-in
providers, shown while the hosted portal is on; the panel shows the exact URL
with a copy button), or send `hostedPortal: true` to
`PUT /api/v1/tenant/applications/:id/oauth-config/:provider`. It is stored with
the provider's entry in `oauthConfig` and starts off. Until it is on, the
portal shows no button for the provider and the API refuses the portal page
with `OAUTH_PROVIDER_NOT_IN_PORTAL`. `GET /api/v1/auth/oauth/providers`
reports it per provider as `hostedPortal`.

### Apple

Sign in with Apple needs a paid Apple Developer account, and differs from the
other providers in two ways: you give Rekey a private key instead of a client
secret, and Apple sends the code back as a form `POST`.

In [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources):

1. **App ID.** Under Identifiers, open or create an App ID and turn on **Sign in
   with Apple**.
2. **Services ID.** Create a Services ID, such as `com.example.signin`. Turn on
   Sign in with Apple, choose **Configure**, pick the App ID as the primary one,
   and add your domain and your **return URL**. The return URL is the redirect
   URI you save in Rekey, character for character. To offer Apple in the hosted
   portal, add the portal's domain and the exact page the panel shows too.
3. **Key.** Under Keys, create a key with Sign in with Apple turned on, tied to
   the same App ID. Download the `.p8` file, which Apple lets you do once, and
   note the **Key ID**.
4. **Team ID.** It is under Membership details in your account.

Then fill in Apple under Panel → your product → Settings → Sign-in providers,
or send it to the API. `clientId` is the Services ID, not the App ID, and
`clientSecret` is the whole `.p8` file. It is stored encrypted and never
returned:

```json
PUT /api/v1/tenant/applications/:id/oauth-config/apple
{
  "clientId": "com.example.signin",
  "teamId": "A1B2C3D4E5",
  "keyId": "F6G7H8J9K0",
  "clientSecret": "-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----",
  "redirectUri": "https://example.com/api/auth/oauth/apple/callback"
}
```

Rekey signs the short-lived client secret Apple asks for with that key at each
sign-in, so there is no secret to renew every six months. Values that cannot
work are refused with `OAUTH_APPLE_CONFIG_INVALID`.

**Your redirect route must accept `POST`.** Apple posts `code` and `state` as
form fields (`response_mode=form_post`), which it requires when a sign-in asks
for the email address. Browsers leave `SameSite=Lax` cookies out of that
request, so a `state` cookie is missing when it arrives. Answer the `POST` with
a 303 redirect to the same address with `code` and `state` in the query, and
check `state` there as for any other provider. The hosted portal does this, and
so does `createRekeyAuthHandler()` in `@rekey.dev/nextjs` and `@rekey.dev/astro`.

- An account is recognised by Apple's subject for it. Someone who chose **Hide
  My Email** has an address ending in `@privaterelay.appleid.com`, which Rekey
  keeps as it is. To reach it, register your sending domain with Apple under
  Services → Sign in with Apple for Email Communication.
- An address Apple verified links to the account that already holds it, by the
  same rule as every other provider.
- PKCE: `codeChallenge` is sent to Apple as the `nonce`, and Rekey checks it in
  the signed token against your `codeVerifier`.
- The name Apple posts on the first sign-in is not signed, so Rekey ignores it.

### Which buttons to show

`GET /api/v1/auth/oauth/providers` lists the providers an end-user can sign in
with right now, one entry per button:

```json
{ "success": true, "data": { "providers": [{ "id": "google", "name": "Google" }] } }
```

A provider is listed once it is configured on the Application with both a
client id and a client secret, which is exactly when `/:provider/start` stops
refusing it with `OAUTH_PROVIDER_NOT_CONFIGURED`. Configuring or removing one in
the panel is all it takes, with no second list to keep in your own app's
environment. `id` is the `:provider` path segment for `start`; `name` is a
display label (`oidc` reads `SSO`).

It returns names only. Client ids, redirect URIs, scopes and secrets are never
in the response, which is why it accepts the **publishable key**: a browser
sign-in page can call it directly. A secret key works too and needs `auth:read`.
The response carries `Cache-Control: private, max-age=60`, so a change in the
panel can take up to a minute to show.

<!-- snippet: no-check several files or alternatives shown in one block, so names are declared twice -->
```ts
// Server, @rekey.dev/node
const { providers } = await rekey.auth.listOAuthProviders();

// Browser, @rekey.dev/react
const { providers } = await new RekeyBrowserClient({ apiUrl, publishableKey }).listOAuthProviders();
```

`<SignIn>` and `<SignUp>` from `@rekey.dev/react` do this for you when given
`oauthStartAction` or `oauthStartUrl` instead of `oauthProviders`, see
[react-components.md](react-components.md#oauth-buttons-from-the-panel).

An app that signs users in against an OIDC provider itself and holds that
provider's access token can trade it for a session without a redirect, if the
operator has turned that on: see [oauth-token-exchange.md](oauth-token-exchange.md).

### The redirect URI has to appear in three places

It is compared byte for byte, so a trailing slash, a missing `www.`, or `http`
where you registered `https` is a hard failure:

1. the provider's console (Google Cloud, Discord Developer Portal, ...);
2. `redirectUri` or `additionalRedirectUris` on the provider's entry in the
   Application's OAuth config (Panel → your product → Settings → Sign-in
   providers);
3. a route your app actually serves.

### The shape rekey.dev itself uses

There is no path Rekey requires; the route is yours to define, **on your own
server**. The pattern below is what rekey.dev implements for itself, and the
panel prefills it as a starting point. It is not a Rekey endpoint and there is
nothing to call: substitute your own host and build the route yourself.

```
https://yourapp.example/api/auth/oauth/google/callback
https://yourapp.example/api/auth/oauth/discord/callback
```

Note the provider name is IN the path, so each provider gets its own
registered URI. Nothing requires that shape, and a single route reading the
provider from a query parameter works too, but one URI per provider is what the
provider consoles expect you to register, and it keeps the three-way match above
a per-provider check rather than a shared one.

### Checking it

A correctly registered redirect URI returns a redirect (3xx) from your app, not
a 404. The fastest check is to open the registered URL directly: a 404 means
the string is registered against a route that does not exist, which is the
failure above.

## Roles: two axes, and which one you want

Rekey has **two independent role systems**. They are easy to confuse and the
consequences of confusing them are not subtle, so the distinction is worth
holding onto before you gate anything on a role.

| | Application role | Organization role |
|---|---|---|
| Field | `EndUser.role` | `OrganizationMembership.role` |
| Scoped to | (Application, end-user) | (organization, end-user) |
| A person in two organizations | holds **one** value | holds **two independent** values |
| Catalog | `/tenant/applications/:id/application-roles` | `/tenant/applications/:id/organization-roles` |
| Shape | free-form name | free-form name + a `baseRole` tier |
| Enforced by Rekey | **no**, it is data your app interprets | **yes**, the tier drives every org gate |
| Who assigns it | operator only | an org OWNER/ADMIN, with their own end-user token |

The application role answers *"is this person staff of my whole app?"*. It is
the same value in every organization they belong to, and Rekey never reads it.
No endpoint changes behaviour based on it. It exists so you can stamp a value on
a user and read it back.

The organization role answers *"what are they inside **this** agency?"*. This is
the one you want for team permissions. Rekey does enforce it.

> **The mistake to avoid.** `if (user.role === 'admin')` after an org switch
> reads the *application* role and will be identical in every organization the
> user belongs to. For the organization-scoped answer read
> `activeOrganizationBaseRole` from `GET /me`, or the `baseRole` on the
> membership.

### Organization role names and tiers

Organization roles are a per-Application catalog. Every Application is seeded
with three built-ins (`OWNER`, `ADMIN`, `MEMBER`), and an operator can define
more:

```json
{ "name": "content-manager", "baseRole": "MEMBER", "description": "Drafts and edits content" }
```

`baseRole` is the authority tier, one of OWNER / ADMIN / MEMBER. **Rekey gates on
the tier and never on the name.** A `content-manager` on tier MEMBER can do
exactly what MEMBER can. The `canManage` ladder, the last-OWNER guard and the
org-scoped billing writes all read the tier. The name is your vocabulary; what
`content-manager` means beyond MEMBER is for your app to decide.

The built-ins cannot be renamed, re-tiered or deleted. That is what keeps
memberships created before the catalog existed resolving to the authority they
always had.

### Who does what

Authoring the catalog and assigning from it are different acts with different
credentials:

- **Define** a role: operator, tenant JWT. Panel → your product → Settings →
  Roles, `POST /tenant/applications/:id/organization-roles`, or
  the `create_organization_role` MCP tool. Requires
  `authConfig.organizationsEnabled`.
- **Assign** a role: an org OWNER/ADMIN, using **their own end-user access
  token**. `PATCH /users/me/organizations/:id/members/:euid` and
  `POST /users/me/organizations/:id/invitations`. No operator involved; the
  `canManage` ladder applies to the tiers, so an ADMIN-tier member can hand out
  ADMIN- and MEMBER-tier roles but not OWNER-tier ones.
- **Discover** the names: any signed-in end-user, so an org-admin UI can
  populate a role picker: `GET /api/v1/users/me/organizations/roles`.

End-users can read the catalog but never write it. There is no path for an
organization member to mint a role name that outranks their own.

### Revoking a role

`PATCH /tenant/applications/:id/organization-roles/:name` with
`{"disabled": true}` refuses every holder immediately and blocks new
assignment, while keeping the memberships so it can be undone. Prefer it to
re-tiering (which degrades holders silently) or deleting (which needs somewhere
to move everyone first). See
[organization-roles.md](organization-roles.md#revoking-a-role).

### Acting as an OpenID Connect provider for another app

When this Application is the identity provider, `GET /api/v1/mcp/:slug/oauth/authorize`
sends the browser to the Application's hosted portal when the portal is on (see
[oidc-provider.md](oidc-provider.md#where-the-user-signs-in)), and otherwise
renders a built-in email + password page. That is right for a deployment with no
front end of its own, and **a dead end for an Application whose users sign in
with Google**: they have no password, so the only way through is a reset on an
account that has none.

Set `authConfig.hostedAuthorizeUrl` to your own login page and Rekey forwards
the authorization request there instead, parameters untouched. Your page signs
the user in however it likes, and skips the sign-in prompt if they already have
a session. It must not skip the consent step.

**Your page must ask before it mints a code.** Any client can register itself
(`POST /oauth/register`, open by default) with a redirect URI it controls, so a
page that mints a code as soon as a signed-in user arrives hands that user's
account to whoever wrote the link: the attacker registers a client, sends a
signed-in user a link to your page with their own PKCE challenge, and redeems
the code the page delivers. Do this instead:

1. On `GET`, call `POST /api/v1/mcp/:slug/oauth/authorize/preview` with the
   same credentials and body as the grant below. It runs every check the grant
   runs, mints nothing, and returns `client_name` (the name the client gave
   itself, unverified), the confirmed `redirect_uri`, the `scope` a grant would
   carry, and the signed-in `account.email`. Show all of it, with Allow and
   Deny. Name where the answer goes (the redirect URI's host), because the
   client name is whatever the registrant typed. Check `response_type` here
   too: the handoff endpoints never receive it, so a page reached directly is
   the only place it is checked. Anything but `code` redirects to the
   confirmed URI with `error=unsupported_response_type`.
   If the request has a `resource` (the client is asking for a token for one
   of your own MCP servers, see [mcp.md](./mcp.md)), send it to `/preview` and
   `/grant` unchanged. The preview's `resource` then names the server; show its
   name and host in place of the account wording, since the token will work
   there and nowhere else.
2. Submit Allow and Deny as a `POST` from your own origin, with CSRF protection
   (a Next.js Server Action has an Origin check built in). Treat the posted
   fields as a fresh request: they are the client's own parameters handed back.
3. On Allow, call `POST /api/v1/mcp/:slug/oauth/authorize/grant` with your
   secret key (it needs the `auth:write` scope, which `*` includes) and the
   user's access token, then redirect to the `redirect_uri` in the response
   with the returned `code` and the original `state`.
4. On Deny, call `/preview` again and redirect to the `redirect_uri` it
   confirms with `error=access_denied` and the original `state`.
5. Refuse to be framed: send `X-Frame-Options: DENY` or
   `Content-Security-Policy: frame-ancestors 'none'` on the page, or the Allow
   button can be clicked through someone else's overlay.

The API keeps no record of past consent, so ask every time. Rekey Cloud's own
page (`apps/marketing/src/app/oauth/authorize`) is a working example.

Your page is a public URL, so anyone can reach it with a `redirect_uri` of their
choosing: it is not only reached through the forward. Redirect the browser only
to a URI the preview or grant response confirmed. A `200` carries it as `redirect_uri`. A
`400` whose `error.details` carries `oauth_error` and `redirect_uri` means the
client and URI were valid and the request was not, so redirect there with
`error` (plus `error_description` and `state`). Any other failure, including an
unknown `client_id`, an unregistered `redirect_uri` or the API being
unreachable, must be shown on your own page and not redirected (RFC 6749
§4.1.2.1). Redirecting on those makes your login page an open redirect.

The API forwards only the standard authorization parameters, which are already
public, and refuses to delegate to its own authorize path so a misconfiguration
cannot loop. Delegation happens after the client, `redirect_uri` and scope
checks, so a malformed request stays a protocol error rather than becoming your
login screen's problem.

### Reading the active organization's role

`GET /api/v1/users/me/` and `GET /api/v1/auth/me` both return:

```json
{
  "role": "user",
  "activeOrganizationId": "org_...",
  "activeOrganizationRole": "content-manager",
  "activeOrganizationBaseRole": "MEMBER"
}
```

`activeOrganizationRole` and `activeOrganizationBaseRole` are null when the
session has no active organization, or when membership lapsed since the token
was minted. A stale `oid` claim degrades to "no org", it never grants access.

## Authorising requests in your own backend

A backend that protects its own API with Rekey access tokens needs three
answers per request: who the caller is and whether the session is still valid,
what they are entitled to, and whether the device the session is bound to is
still allowed. One call answers all three:

```http
GET /api/v1/auth/me?include=entitlements,device
X-Rekey-User-Token: <access token>
```

<!-- snippet: no-check a fragment from inside a function body, shown without the function -->
```ts
const me = await rekey.auth.getCurrentUser(accessToken, { include: ['entitlements', 'device'] });
if (!me.entitlements.features.reports) return forbidden();
```

`include` is a comma-separated list, in any order, duplicates ignored. Each
value adds one top-level property of the same name:

| Value | Adds | Same answer as |
| --- | --- | --- |
| `entitlements` | `{ features, entitlements, creditBalance }`, every kind: FEATURE, CREDIT, USAGE, LICENSE | `GET /billing/entitlements/for-user` for the billing subject (below) |
| `subscription` | The current subscription, or `null` | `GET /billing/subscription` for the billing subject (below) |
| `device` | The device the token's `dev` claim names, or `null` when the session is not device-bound | `GET /users/me/devices`, that one row |
| `organization` | The active organization with the caller's `role` and `baseRole`, or `null` | `GET /users/me/organizations/:id` |
| `support` | `{ active, capabilities, scope, since, updatedAt }` for the session's own device, or `{ active: false, capabilities: [] }`. See [support-mode.md](support-mode.md) | `GET /users/:id/support?deviceId=` |
| `licenses` | `{ items, truncated }`: the caller's licences, newest first, first 100 (the active organization's too, in an org-billed Application); `truncated` is true when there are more | `GET /users/me/licenses` for the billing subject (below) |

What to rely on:

- **Without `include` nothing changes.** Same body, same queries.
- **The session checks run first and win.** An expired token, a session older
  than the user's last sign-out everywhere, an erased user, a frozen
  Application or an ended impersonation get the same error with or without
  `include`.
- **A 200 means the device is ACTIVE.** A session whose device was released or
  blocked is refused with `401 USER_TOKEN_INVALID` before anything is read, so
  a blocked laptop cannot keep working downstream while a cache says otherwise.
  `device` is there for the record itself (label, first and last seen).
- **The billing values follow what the Application bills.** In an org-billed
  Application (`billingSubject: "org"`), while the session acts for an
  organization the caller still belongs to, `entitlements` and `subscription`
  are that organization's (as `for-user?organizationId=` and
  `/billing/subscription?organizationId=` give them), and `licenses` adds the
  organization's pooled licences to the caller's own. In every other case,
  including the default user-billed Application with a session switched into
  a team, they are the end-user's own, so a paying user never reads as
  entitled to nothing because they changed team. `GET /billing/entitlements`,
  `GET /billing/entitlements/features/:key` and `GET /users/me/licenses`
  resolve the same subject when no `organizationId` is passed (since 2.2.0;
  `GET /billing/entitlements` used the active organization in both kinds of
  Application before). `GET /billing/subscription` does not: without
  `?organizationId=` it always answers for the end-user, so in an org-billed
  Application pass the organization's id to it to match
  `include=subscription`.
- **An unknown value is a 400** (`VALIDATION_ERROR`, naming the supported
  values), so a typo is never silently answered with less.
- **The billing values are gated like the billing routes.** `entitlements`,
  `subscription` and `licenses` on an Application with billing off answer
  `403 BILLING_DISABLED`. On `/users/me` a secret key needs the scope of the
  route that serves each value: `billing:read` for `entitlements`,
  `subscription` and `licenses`; `organization` needs only the route's own
  `auth:read`, as `GET /users/me/organizations/:id` does.
- **`include` can be repeated.** `include=device&include=organization`, which
  `URLSearchParams.append` builds, is the same as `include=device,organization`.
- **SDK types narrow on a literal list.** `getCurrentUser(token, { include:
  ['entitlements'] })` (or a list declared `as const`) promises `entitlements`.
  A list typed `MeInclude[]` could hold anything, so every field it might add
  is optional.

To gate on one feature without the rest, `GET /billing/entitlements/features/:key`
(SDK `billing.hasFeature(token, key)` / `getFeature`) answers
`{ key, granted, value }` for the same subject `include=entitlements` resolves;
see [billing](billing.md#checking-one-feature).

Cache the answer for a short time, a minute or two, keyed on the end-user id
plus the token's `dev` claim, so one browser session does not cost a Rekey call
per request, and so a second device never reads the first one's cached answer.
The access token itself lives 15 minutes by default, so a cache no longer than
that never outlives the session it describes by more than its own TTL.

**Rate limits.** `GET /auth/me` counts against the end-user it resolved (600 a
minute each by default, `RATE_LIMIT_AUTHENTICATED_MAX`), and all end-users seen from one client IP together are capped at
3000 a minute. A backend resolving many users from one address after a cold
start is better served by `GET /users/me` with its secret key: that counts
against the key (30000 a minute) and is exempt from the per-IP ceiling. See
[rate-limits.md](rate-limits.md).

## Devices

A native, desktop or CLI client can bind the session it mints to the machine
it runs on by sending `device: { fingerprint, label }` on any session-minting
endpoint. The session then carries a `dev` claim, the refresh chain is bound
to that device, and the number of active devices per end-user can be capped by
the `max_devices` entitlement on the plan. Browser SDKs never send it and see
no change. See [devices.md](devices.md).

## Tokens — access + refresh

Sign-up and sign-in return **two** tokens, used for different jobs:

| Token | Format | Lifetime | Where to send | What it's for |
|---|---|---|---|---|
| **Access** | JWT (HS256 default; RS256 opt-in) | 15 minutes by default (`END_USER_ACCESS_TOKEN_TTL_SECONDS`, up to 24 hours) | `X-Rekey-User-Token` header | Identifies the end-user on every per-user call (e.g. `GET /users/me`) |
| **Refresh** | Opaque base64url, 32 bytes random | 30 days by default (`END_USER_REFRESH_TOKEN_TTL_DAYS`, up to 365), sliding | `body.refreshToken` of `POST /auth/refresh` | Mints a fresh access + refresh pair when the access expires |

Both lifetimes are deployment settings, not per-Application ones. Sliding
means each refresh issues a fresh full window, so a client stays signed in as
long as it refreshes at least once per window; size the window to the longest
gap between uses (a desktop app opened monthly wants 60 or 90 days) and keep
the access token short, since a revoked session keeps acting until its next
refresh re-checks it. Every sign-in and refresh response carries
`accessTokenExpiresAt` and `refreshTokenExpiresAt`, so a client never has
to know the configured values.

A long access lifetime does not extend a session somebody ended, and ending
one session does not end the others. A password change or reset, sign-out
everywhere and refresh-token reuse detection end every session, so they stamp
the user: an access token minted before the stamp is refused on its next use.
Revoking a single session (the user's or an operator's) or releasing or
blocking a device ends only that session: its access token carries a `sid`
claim naming the session and a `dev` claim naming the device, and the API
refuses it once that session is revoked or that device is no longer ACTIVE,
while the user's other sessions keep working without a refresh. Both refusals
are `401 USER_TOKEN_INVALID` with a message naming the cause, the code SDKs
refresh on; the ended session's refresh then answers `REFRESH_TOKEN_REVOKED`.
Access tokens minted before the `sid` claim existed run to their expiry.

An offline verifier (`verifyAccessToken` in `@rekey.dev/node`, or your own
JWKS check) sees none of this: a locally verified token stays valid until it
expires. Call the API when immediate revocation matters.

### The access JWT

```
{ "sub": "<endUserId>", "applicationId": "<applicationId>", "iat": ..., "exp": ... }
```

- Algorithm: HS256 by default, signed with a per-Application key derived from `JWT_SECRET`. Applications can opt into **RS256** (`authConfig.tokenAlg: "RS256"`) — tokens are then signed with the deployment's RSA key and verifiable **offline** against `GET /.well-known/jwks.json` (the API accepts both algs, so switching never breaks outstanding tokens). See [jwks.md](jwks.md).
- **`applicationId` is load-bearing.** The user-session middleware refuses to act on a JWT whose `applicationId` doesn't match the Application that the calling secret key resolved to. This is the cross-tenant guard.

### The refresh token

- 32 bytes of CSPRNG entropy, base64url-encoded.
- Stored as SHA-256 hash in `refresh_tokens` (hash-only DB, same model as ApiKey). Raw value is shown to the caller exactly once when issued and is **unrecoverable** afterwards.
- **Rotated on use.** Calling `POST /auth/refresh` revokes the presented token (sets `revokedAt`) atomically with issuing the replacement. The chain is walkable via `replacedById`.
- **Single-use, and a replay burns the family.** Replaying an already-used refresh returns `REFRESH_TOKEN_REUSED` (401) **and** revokes every refresh token the user holds (`revokeAllForEndUser`) before throwing. Treat the code as a strong signal of compromise — the original was likely leaked, and we can't tell the thief from the victim, so both are signed out rather than leaving the attacker's rotated token alive.
- **Except a race, which costs nothing.** A token presented again within `REFRESH_TOKEN_REUSE_WINDOW_SECONDS` (15 by default, 0 turns it off) of its rotation, while its replacement is still unused, returns `REFRESH_TOKEN_RACED` (401) and revokes nothing: that is two tabs or two server instances refreshing at once, or a retry whose first response was lost. Nothing is issued to the replayer either, so a stolen token replayed inside the window buys an attacker nothing. The replay is still recorded (`user.refresh_token_raced`, with its IP and user agent). The allowance ends early once the replacement has itself been used or revoked, and it never covers a request carrying a device fingerprint the session is not bound to, or another Application's key: those are `REFRESH_TOKEN_REUSED`, as before. A client that gets `RACED` should pick up the replacement another request stored, or sign in again if it has none, and must not keep the spent token: presented after the window it revokes everything.
- **Cross-application guard.** The refresh row carries `applicationId`; presenting it through a different Application's secret key returns `REFRESH_TOKEN_WRONG_APPLICATION`.

### Sign-out

`POST /auth/sign-out` revokes the presented refresh token. Idempotent — unknown tokens return 200 (no enumeration). The access token paired with the refresh remains valid until its expiry (`accessTokenExpiresAt`; 15 minutes by default); clear it client-side for full logout.

### Sign-out everywhere

`POST /auth/sign-out-everywhere` (requires user JWT) revokes **every** refresh token for the calling user and stamps the user, so every access token they hold, the caller's included, is refused on its next use. That covers MCP and OIDC grants too: their refresh tokens are revoked with the rest, and an MCP access token issued before the stamp is refused by the MCP endpoint, `/oauth/userinfo`, and reported inactive by `/oauth/introspect`. A password change or reset and refresh-token reuse do the same. Revoking a single session does not touch MCP grants. Use cases: "log out all devices" button, suspected compromise, after a password change, etc.

## Password management

Three endpoints — one unauthenticated reset flow + one authenticated change.

### Forgot password

```
POST /api/v1/auth/forgot-password   { email }
→ 200 { delivered: bool, emailSent: bool, resetToken: string | null }
```

- **Always returns 200** with the same shape, regardless of whether the email exists. The `delivered` flag tells the calling server which case it was. *Never* enumerate users via this endpoint.
- **Rekey sends the email when it can.** With an email transport configured (per-Application BYO Resend/SMTP, or a deployment-wide `RESEND_DEFAULT_API_KEY`), Rekey delivers it and `resetToken` is `null` — the raw token never leaves the server. With no transport, `emailSent: false` and a **secret-key** caller receives the raw token to ship via its own provider; that fallback is why the field exists at all, and it keeps self-hosters and customers who want their own from-address branding working. A publishable-key caller never receives a token, because that key ships in browser code.
- Token lifetime: 1 hour. Single-use. Stored as SHA-256 hash in `password_reset_tokens`.
- A publishable key is answered before the mail is built, with the same body whether or not the address has an account.
- Counted against the [per-recipient email limit](#how-much-auth-email-one-address-can-be-sent). Over it, a publishable key still gets the usual body and nothing is sent; a secret key gets 429 `AUTH_EMAIL_RECIPIENT_CAPPED`.

### Reset password

```
POST /api/v1/auth/reset-password   { token, newPassword }
→ 200 { ok: true }
```

- Single-use token; consumed atomically (race-safe). Replays return `PASSWORD_RESET_TOKEN_USED`.
- On success, **every refresh token for the user is revoked** — anyone holding a session via the compromised credential is signed out.
- The reset link went to the mailbox, so completing it also marks the address verified. On an account that was still unverified this is a claim: passkeys, a second factor, linked providers and device bindings set before it are removed with the old password. See [An unverified account belongs to whoever proves the mailbox](#an-unverified-account-belongs-to-whoever-proves-the-mailbox).
- Cross-application guard: a token issued under app A is rejected if presented through app B's secret key (`PASSWORD_RESET_TOKEN_WRONG_APPLICATION`).
- Honours `passwordMinLength` from `Application.authConfig`.

### Change password (authenticated)

```
POST /api/v1/auth/change-password   { currentPassword, newPassword }
Headers: Authorization: Bearer rp_live_…  +  X-Rekey-User-Token: <jwt>
→ 200 { ok: true }
```

- Verifies `currentPassword` first — wrong returns `INVALID_CREDENTIALS`.
- On success, every refresh token for the user is revoked. Access tokens minted before the call, the caller's own included, are refused on their next use.

### Set a first password (authenticated)

```
POST /api/v1/auth/email-code     { purpose: "set_password" }
POST /api/v1/auth/set-password   { newPassword, emailCode }
Headers: Authorization: Bearer <key>  +  X-Rekey-User-Token: <jwt>
→ 200 { ok: true }
```

For an account that joined by emailed link or a social provider and has no password. The first call emails a six-digit code to the account's verified address; the second sets the password with it. The code works once, for 10 minutes, five wrong tries end it, and it is never in a response. A session alone is not enough, for browser and server callers alike: a password outlives every session. The same length and breach checks as sign-up apply, and every session ends afterwards, as after a password change. An account that already has a password gets `PASSWORD_ALREADY_SET` from both calls, and no code is sent.

### Change email address (authenticated)

```
POST /api/v1/users/me/email            { newEmail, confirmUrl?, password? | code? | emailCode? }   → 202 { sent: true }
POST /api/v1/auth/email-change/confirm { token, password? }        → 200 { ok: true, email }
```

A browser (publishable key) request must prove the account first: `password`, or `code` from the authenticator when MFA is enrolled. An account with neither sends `emailCode`, from `POST /api/v1/auth/email-code { purpose: "change_email" }`, which goes to its current verified address. Without one the answer is `STEP_UP_REQUIRED` or `EMAIL_CODE_REQUIRED` and nothing is mailed, so a stolen access token cannot move the account to an address its holder reads. A secret-key caller sends no proof: your server is the gate.

The request then mails a link to the new address and a notice naming it to the current one. Nothing changes until the link's `token` is confirmed, with the same account's `X-Rekey-User-Token` or, where nobody is signed in, its current `password`. The link is an email-verification token for the new address, valid for an hour.

- **The answer never says whether the new address has an account.** When it does, that address is mailed `email_change_address_taken` instead of a link, and the change cannot complete. A confirmation that finds the address taken since answers `EMAIL_ALREADY_EXISTS`: whoever holds the link reads that mailbox.
- **The new address must pass the sign-up domain rules** (`signupRestrictions`), at the request and again at the confirmation.
- **On confirmation:** the new address is the account's and is verified; every session ends, the caller's included; unspent verification, reset and sign-in links mailed to the old address stop working. Linked sign-in providers, passkeys and two-factor stay: they are not keyed by the address.
- **A pending change is cancelled** by a newer request, by a password change or reset, and by sign-out everywhere.

### Where emailed links go

Five requests send an email with a link that carries a single-use token. Each takes an optional address for that link, and all five work the same way.

| Request | Field | Default page on your app | Default page on the hosted portal |
|---|---|---|---|
| `POST /auth/sign-up`, `/auth/send-verification`, `/auth/resend-verification` | `verifyUrl` | `/verify` | `/verify-email` |
| `POST /auth/forgot-password` | `resetUrl` | `/reset` | `/reset-password-link` |
| `POST /auth/magic-link/request` | `signInUrl` | `/sign-in/magic` | `/sign-in-link` |
| `POST /users/me/email` | `confirmUrl` | `/email-change` | `/email-change-link` |
| `POST /users/me/organizations/:id/invitations` (and resend) | `inviteUrl` | `/accept-invitation` | `/invitation-link` |

- **When you send the field**, write the literal text `{token}` where the token goes: `https://app.example.com/reset?token={token}`. Rekey replaces it with the URL-encoded token. It can sit in the query or in the path. An address without `{token}` is refused with `AUTH_URL_INVALID`, because the email would go out with a link that cannot work.
- **The address must be yours.** Its origin has to match `authConfig.appUrl` or one of `authConfig.redirectUrls`, or be the Application's own hosted portal. Anything else is refused with `AUTH_URL_NOT_ALLOWED`.
- **When you leave the field out**, the link is the default page from the table with `?token=<token>` added: on your app if Rekey can work out its address (`authConfig.appUrl`, else the origin of the first `redirectUrls` entry, else the deployment's `DEFAULT_APP_URL`), otherwise on the hosted portal if it is on. With neither, no link can be built: the email-change request answers `EMAIL_CHANGE_URL_REQUIRED`, an invitation is not mailed, and the others send the email without a button.
- **Your page reads the token** from where you put it and posts it to the matching endpoint: `/auth/verify-email`, `/auth/reset-password`, `/auth/magic-link/verify`, `/auth/email-change/confirm`, or the invitation accept request ([organization-roles.md](organization-roles.md)).

### How much auth email one address can be sent

Reset, magic-link and verification requests take an address from anyone holding the publishable key. The request limits count by caller, so on their own they would let a caller on many addresses fill one inbox. Auth email is therefore also counted by **recipient**: 5 an hour and 15 a UTC day to one mailbox per Application, from any caller and any IP (`AUTH_EMAIL_RECIPIENT_HOURLY_CAP`, `AUTH_EMAIL_RECIPIENT_DAILY_CAP`).

- `a+1@example.com` and `a+2@example.com` are one mailbox. For Gmail, dots in the local part and `googlemail.com` are ignored too.
- **Counted:** password reset, magic link, verification (including the resend routes and the signed-in `POST /auth/send-verification`), welcome, the two sign-up notices, and operator-triggered resets and resends from the panel. Operator mail has its own count per mailbox: reset, sign-in link, invitation and the confirmation email, including the one sent at sign-up.
- **Not counted:** security notices (`password_changed`, `mfa_enabled`, `account_claimed`, `email_change_requested`, `operator_account_claimed`, `operator_email_confirmed`).
- **Also counted:** the emailed codes (`account_code`, and `signin_code` for signing in), and the mail to the new address of an email change (`email_change_confirm` or `email_change_address_taken`).
- **Also counted:** a built-in template test send from the panel, to the address it is sent to.
- **Over the limit, from a publishable key:** `/auth/forgot-password`, `/auth/magic-link/request`, `/auth/email-code/start` and `/auth/resend-verification` answer 200 with their usual constant body and send nothing. The allowance is spent before the address is looked up, so a known and an unknown address behave the same and the limit says nothing about whether an account exists.
- **Over the limit, from a secret key, or on the signed-in resend:** 429 `AUTH_EMAIL_RECIPIENT_CAPPED` with `Retry-After`.
- **A request that mails nobody gives its reservation back.** Asking for a reset for an address with no account, or a verification mail for an address that is already verified, sends nothing, so it does not use up the allowance of mail to that address: five such requests cannot stop a person's own sign-in mail. Those requests are counted on their own, to the same limits, and a secret key is answered 429 once that count is spent. A known and an unknown address are therefore refused after the same number of requests, and the 429 does not say which is which. The per-IP request limits on those routes still apply.
- **Mail a request did not ask for by address** (the welcome and verification mails at sign-up) is skipped over the limit. The account is still created: sign-up answers 201.
- **If Redis is unreachable** these routes answer 503 `DEPENDENCY_UNAVAILABLE` rather than sending uncounted.
- The first refusal for a mailbox in an hour records the security event `auth.email_recipient_capped`. It carries a hash of the address, never the address.

Someone who spends another person's allowance leaves that person with five working links in their inbox: a newer link does not cancel an older one, and a link is not tied to the browser that asked for it.

### Sending yourself a test email

In the panel, **Settings → Email sending** has **Save and send me a test** beside Save, and **Send me a test** for the settings already saved. Both send the welcome email with sample details to the address you are signed in with, never to one you type, and show either that it was sent or the provider's own error. Behind them is `POST /api/v1/tenant/applications/:id/email-templates/:eventKey/test-send`, which needs your own address confirmed and counts against the limits above.

### What's still deliberately not here

- **Sliding access tokens via cookie middleware.** We expose the primitives; auto-refresh is the SDK's job (`@rekey.dev/nextjs` does it, `apps/panel` does it by hand).

Replay-chain revocation and sign-out-everywhere both shipped — see the refresh-token bullets above and `POST /auth/sign-out-everywhere`.

## Server-side lookup with a secret key

Your own backend often holds a secret key but not the user's token — a
licence server, a support tool, a migration script. Two routes answer "who is
this" without a session, secret key only (the publishable key is refused, so a
browser can never enumerate accounts through them):

- `GET /api/v1/users?email=` — exact, case-insensitive match in the calling
  Application. SDK: `rekey.users.getByEmail(email)`.
- `GET /api/v1/users/:id` — by id, scoped to the Application. SDK:
  `rekey.users.get(id)`.

Both return the same shape as `GET /users/me`, including the sign-in counters
`lastSignedInAt`, `lastSignInVia` and `signInCount` (see
[analytics.md](analytics.md)), plus `bannedAt`. For what that user is entitled
to, `GET /api/v1/billing/entitlements/for-user?endUserId=` returns the same
union as `/billing/entitlements` (SDK: `rekey.billing.getEntitlementsFor(id)`).

## Managing users with a secret key

Your backend can do to a user most of what an operator does in the panel. Every
route takes a secret key and nothing else: a publishable key and a user token
are refused. An id from another Application answers `404 END_USER_NOT_FOUND`.

| Route | Scope | SDK |
| --- | --- | --- |
| `GET /api/v1/users` | `auth:read` | `rekey.users.list({ emailContains, banned, limit, offset })` |
| `PATCH /api/v1/users/:id` | `auth:write` | `rekey.users.update(id, { role, metadata, emailVerified })` |
| `POST /api/v1/users/:id/ban` | `users:manage` | `rekey.users.ban(id, { reason })` |
| `POST /api/v1/users/:id/unban` | `users:manage` | `rekey.users.unban(id)` |
| `POST /api/v1/users/:id/sessions/revoke` | `users:manage` | `rekey.users.revokeSessions(id)` |
| `DELETE /api/v1/users/:id` | `users:manage` | `rekey.users.delete(id)` |
| `DELETE /api/v1/users/:id?erasure=true` | `users:manage` | `rekey.users.delete(id, { erasure: true })` |

```ts
const { items } = await rekey.users.list({ emailContains: '@acme.com', limit: 100 });
for (const user of items) {
  await rekey.users.update(user.id, { role: 'editor', metadata: { crmId: 'c_123' } });
}
```

- **List** answers `{ items, page }`, newest first, 50 at a time unless you send
  `limit` (at most 100). `emailContains` matches part of the address and
  `banned` is `true` or `false`. Erased users are left out. `?email=` stays the
  exact lookup above: it answers one user, and takes no other parameter.
- **Update** changes only the fields you send. `metadata` replaces the stored
  object, and `null` clears it. The email and the password cannot be changed
  here, and any field not in the table is refused. Profile answers have
  [their own route](profile-fields.md). A change emits `user.updated` with
  `via: "server"`.
- **Ban** is the ban described under [Banning an end-user](#banning-an-end-user),
  reason included. The answer never repeats the reason. `unban` lifts any ban,
  an operator's too.
- **Revoke sessions** signs the user out everywhere. They can sign in again at
  once.
- **Delete** cannot be undone and takes the user's payments, subscriptions and
  licences with it. It cancels live subscriptions at the payment provider first,
  and answers `502 PROVIDER_CANCEL_FAILED` and keeps the user if the provider
  will not. For a data-subject request send `?erasure=true`, described under
  [Data erasure](#data-erasure-right-to-be-forgotten).

Bans, sign-outs, deletes and erasures are recorded in the security log with
actor type `system`, `via: "secret_key"` and the key's id.

`users:manage` is an elevated scope: the default `*` does not include it, so
no key you already have can ban or delete anyone. Only a workspace OWNER,
signed in to the panel, can create a key with it. Give it to the one service
that needs it, and keep that key out of anything a visitor can reach.

## Migrating users from another auth system

`POST /api/v1/users/import` (secret key, `auth:write`; SDK
`rekey.users.import(users)`) takes up to 500 users per call: email, the
password hash your current system holds, whether the address was verified, a
role, metadata, and any OAuth identities already linked so a Google or
Discord user is not re-prompted.

Hashes are accepted as **argon2id** or **bcrypt** (`$2a$`, `$2b$`, `$2y$`)
and verified as-is at sign-in. Rekey never creates bcrypt hashes; an imported
one is upgraded to argon2id on the user's first successful sign-in, the one
moment the plaintext is in hand. Existing addresses are skipped, never
updated — an import is not a way to overwrite a live account's password — and
the whole batch is validated before any row is written.

**Send `emailVerified: true` for every address your old system had confirmed.**
A row imported without it is unverified, and an unverified account loses its
imported password and linked identities the first time someone proves the
mailbox by magic link, social sign-in or password reset (see
[An unverified account belongs to whoever proves the mailbox](#an-unverified-account-belongs-to-whoever-proves-the-mailbox)).
That is the right outcome for an address nobody confirmed and the wrong one for
a user you already verified.

## Operator end-user management

Operators manage end-users from the panel (or the `/api/v1/tenant/applications/:id/end-users*` routes): seed users manually, edit role/metadata/verified flag, grant credits, impersonate (audited, 5-minute token), and delete.

Impersonation is bounded twice over. It is **revocable**: `POST /api/v1/tenant/applications/:id/end-users/:euid/impersonate/end` stamps `endedAt` on every open audit row for that user and invalidates the tokens they issued on the spot (`IMPERSONATION_SESSION_ENDED`), for any operator, not just the one who started it. And it **cannot change credentials or mint a session**: password change, MFA setup/disable, passkey enrolment/removal, linking or unlinking an OAuth provider, the MCP session handoff, and the two routes that re-mint a token pair (`POST /users/me/organizations/:id/switch` and `POST /users/me/organizations/clear-active-organization`) answer 403 `IMPERSONATION_ACTION_FORBIDDEN` for an impersonated session. Each of those would outlive the five-minute token: a re-minted pair is an ordinary 30-day session with no `imp` claim, which would keep working after the impersonation ended. Everything else the user can do (reads, billing, organization membership, profile edits) is unchanged.

An operator can also put an account into support mode, which turns on capabilities your app reads until the operator ends it. See [support-mode.md](support-mode.md).

### Correcting an end-user's email address

```
POST /api/v1/tenant/applications/:id/end-users/:euid/email     { email, reason, confirmedWithCustomer? }
→ { email, emailVerified, sessionsRevoked, oldAddressNotified }
```

For someone who mistyped their address and so can receive neither a licence key nor a reset link. Whoever reads the new mailbox can reset the password, so confirm who is asking first. It needs write access to the Application, a panel session and a confirmed operator address. A support agent cannot do it.

- The change is immediate. Every session ends, and unspent links mailed to the old address stop working. Passkeys, linked providers, subscriptions and licences stay.
- The new address is **unverified** unless you send `confirmedWithCustomer: true`. An account whose address is unverified is [claimed](#an-unverified-account-belongs-to-whoever-proves-the-mailbox) by the first person who proves the mailbox, which removes sign-in methods added before.
- The old address gets a notice that does not name the new one, when email can be sent and `email_change_requested` is on. `oldAddressNotified` says whether it went.
- Refused: an address another account holds (`409 EMAIL_ALREADY_EXISTS`), one the sign-up rules refuse (`403 EMAIL_CHANGE_DOMAIN_NOT_ALLOWED`), a banned user (`403 END_USER_BANNED`) and an erased one (`410 END_USER_ERASED`).

It is recorded as `end_user.email_changed_by_operator` with the reason, and sends `user.updated` with `via: "operator"`. In the panel: customer page → **Change email**.

### Banning an end-user

```
POST /api/v1/tenant/applications/:id/end-users/:euid/ban     { reason }
POST /api/v1/tenant/applications/:id/end-users/:euid/unban
GET  /api/v1/tenant/applications/:id/end-users/:euid/ban     → { state, history }
```

Your backend can place and lift the same ban with a secret key, see [Managing users with a secret key](#managing-users-with-a-secret-key).

A ban stops the person, where a device block stops one machine. It needs write access to the Application, and a reason of 1 to 500 characters that only operators ever see. In one transaction it records who banned and why, ends every session and OAuth/MCP grant, ends open impersonations, deletes outstanding password-reset links, and expires outstanding magic-link and verification links (kept, so a later erasure and the data export still find an address an email change was pending for). From then on:

- password, magic-link, OAuth, passkey and MFA sign-in and every live access token answer `403 END_USER_BANNED`, always after the credential has been checked, so the code tells nothing to someone without it;
- refresh with a token the ban revoked answers `401 REFRESH_TOKEN_REVOKED`, like any ended session; only a session minted by a sign-in that raced the ban answers `403 END_USER_BANNED` on refresh;
- magic-link and forgot-password requests send nothing and answer exactly as for an unknown address;
- licence keys the person holds verify as `{ ok: false, reason: "suspended" }` (organization-pooled licences are not affected);
- operator impersonation and support mail are refused until the ban is lifted.

Subscriptions keep billing. Cancel them separately if the person should stop paying. Banning a banned user returns the original ban with `alreadyBanned: true`; to change the reason, lift and ban again. Unbanning restores nothing: sessions the ban ended stay ended.

Two windows remain. An app that verifies RS256 access tokens offline with `verifyAccessToken` cannot see any revocation, so a banned user's access token keeps passing there until it expires (15 minutes by default). And erasing a banned user frees their email, so the same person can sign up again afterwards.

Every ban and lift is an `end_user.banned` / `end_user.unbanned` security event (with the reason and which operator credential or secret key acted) and a `user.banned` / `user.unbanned` webhook (without the reason). The person's data export carries `bannedAt` and the `end_user.banned` event, but never the reason. In the panel: end-user detail page → Access tab. The end-user list filters with `?banned=true`; an erased end-user counts as not banned there.

### Data export (DSAR)

```
GET /api/v1/tenant/applications/:id/end-users/:euid/export
→ application/json attachment
```

Operator-initiated subject-access export for GDPR Art. 15 / CCPA requests. Returns one JSON document of everything Rekey stores about the end-user: profile, OAuth identities, session **metadata** (never token hashes), MFA enrollment metadata (never secrets), passkey metadata, organization memberships, subscriptions, payments, licenses (key prefix only), credit balance + ledger, usage records (capped at the most recent 10 000 rows — see `notes` in the document), security events, and impersonation audits. Credential material (password hashes, token/secret material, license key hashes) is never included. OWNER/ADMIN only; every export is recorded as an `end_user.data_exported` security event. In the panel: end-user detail page → "Export data (JSON)".

### Every customer as a CSV

```
GET /api/v1/tenant/applications/:id/end-users/export.csv
```

One row per customer who has not been erased: `id`, `email`, `emailVerified`, `role`, `createdAt`, `banned`, `plans` (the slugs they hold now, space separated) and `activeLicences`. No password hashes and no profile data. It needs the OWNER or ADMIN workspace role and an operator session; a personal access token is refused. The panel's Customers page has the same file behind **Export CSV**. Each download is recorded as the security event `app.customers_exported` with the row count.

### Data erasure (right to be forgotten)

```
DELETE /api/v1/tenant/applications/:id/end-users/:euid?erasure=true
→ { erased: true, erasedAt, alreadyErased }
```

Operator-initiated erasure for GDPR Art. 17 / CCPA delete requests. Unlike a plain `DELETE` (which cascade-removes the user **and** their financial records), erasure **tombstones** the user — hard-deleting PII/auth material while **retaining anonymized financial records** for accounting / legal-retention obligations. A tombstoned user can never authenticate again (every auth path rejects with `END_USER_ERASED`, HTTP 410), and nothing can be granted to one. Workspace **OWNER only** — as is the plain `DELETE`, which is the more destructive of the two and was the weaker-gated one until 2.2. Recorded as an `end_user.erased` security event and emits a `user.erased` outbound webhook. In the panel: end-user detail page → Data &amp; privacy tab → "Erase (GDPR)" (type the email to confirm).

The full per-model cascade guarantee (delete / anonymize / retain) lives in **[docs/data-erasure.md](data-erasure.md)**.

### A copy of your data (for the end user)

```
GET /api/v1/users/me/export
→ { success, data: { account, sessions, devices, licenses, subscriptions, payments, organizations, … } }
```

A signed-in user can download their own data: with a publishable key and their `X-Rekey-User-Token`, or with a secret key that has `auth:read` and `billing:read`. In the hosted portal it is **Download my data** on the Profile page. It holds no password, token or full licence key, and leaves out the `metadata` of subscriptions, payments and licences, where your own notes may be. Each person can do it 5 times an hour (`429 RATE_LIMITED` after that), and each download is recorded as an `end_user.data_exported` security event. An impersonation session is refused. For a formal access request, the operator export (`GET /api/v1/tenant/applications/:id/end-users/:euid/export`, workspace OWNER or ADMIN) also holds the credit ledger, usage, security events, list memberships and app data.

## Honoring `Application.authConfig`

Each Application has an `authConfig`:

<!-- snippet: no-check a shape written out for reading, not a program -->
```ts
{
  // Open-ended strings, not a closed union — 'passkey' is valid too, and a
  // provider added later needs no schema change.
  methods: string[],                       // 'password' | 'google' | 'github' | 'magic_link' | 'passkey' | …
  passwordMinLength: number,               // default 8
  passwordBreachCheckEnabled: boolean,     // default true
  redirectUrls: string[],
  appUrl?: string,                         // base URL emails link back to
  signupMode?: 'public' | 'secret_only' | 'invite_only',
  signupRestrictions?: {                   // see "Sign-up email rules" below
    allowedDomains?: string[],
    blockedDomains?: string[],
    blockDisposable?: boolean,
  },
  organizationsEnabled: boolean,           // default false
  sendVerificationEmailOnSignUp: boolean,  // default true
  requireEmailVerification: boolean,       // default false
  welcomeEmail: 'on_signup' | 'on_verified' | 'off', // default 'on_signup'
  mfa: 'off' | 'optional' | 'required',    // default 'optional'
  tokenAlg: 'HS256' | 'RS256',             // default 'HS256' — see jwks.md
  oidcEnabled: boolean,                    // default false — see oidc-provider.md
  mcpEnabled: boolean,                     // default false — see mcp.md
  dynamicClientRegistration: boolean,      // default true — per-Application MCP/OIDC, see mcp.md
  deviceAuthorizationEnabled: boolean,     // default false — sign in from a CLI or TV, see mcp.md
  webauthn?: { … },                        // passkey relying-party config
}
```

Abbreviated — `AuthConfigSchema` in `@rekey.dev/shared-types` is the authority,
and `GET /api/v1/me/` returns the live value for the calling Application.

The auth module enforces:
- **`methods`** — sign-up/sign-in refuse with `AUTH_METHOD_DISABLED` if `"password"` isn't enabled.
- **`passwordMinLength`** — sign-up enforces this, returning `PASSWORD_TOO_SHORT` otherwise.
- **`sendVerificationEmailOnSignUp`** (default **on**): password sign-up mints a verification token and sends the `email_verification` mail alongside `welcome`. Both are fire-and-forget: a broken or absent transport is logged and dropped, never rolled back into the account creation. Magic-link sign-up doesn't send it, because it creates the user with `emailVerified: true` (consuming the link is the proof). OAuth-first sign-up records the provider's own `email_verified` claim and sends it only when the provider did not vouch for the address. **Ignored while `requireEmailVerification` is on**: the link is then the only way into a new account, so it goes out regardless.
- **`requireEmailVerification`** (default **off**) — a user whose `emailVerified` is false gets **no session at all**, refused with **403 `EMAIL_NOT_VERIFIED`** rather than `INVALID_CREDENTIALS`: the credential was right and the user needs to be told to check their inbox. Enforced at the single point every session is minted, so it covers sign-up (the account is created, but the response is the 403 — no access or refresh token), sign-in, MFA verification, organization switching, **and refresh**. Re-checking on refresh is what bounds the switch: flip it on and unconfirmed accounts that already hold a refresh token stop renewing within one access-token lifetime, rather than continuing for the 30-day chain. The check always runs after a credential verified, so it neither answers "does this address exist here" nor counts toward the brute-force lockout.

  Magic-link and OAuth sign-in **satisfy** the gate rather than skip it: each proves the address and records `emailVerified: true` (for existing accounts too, not only at creation; an OAuth sign-in does so when the provider verified the same address). On an account that was still unverified, that proof also removes the password and every other credential set before it: see [An unverified account belongs to whoever proves the mailbox](#an-unverified-account-belongs-to-whoever-proves-the-mailbox).

  With the gate on, a publishable-key sign-up for an address that already has an account is answered exactly like a new one (403 `EMAIL_NOT_VERIFIED`), and the owner is told by email. See [What sign-up says about an address that is taken](#what-sign-up-says-about-an-address-that-is-taken).

  It is also the prerequisite for the OpenID Connect `email` scope — see [oidc-provider.md](oidc-provider.md#why-email-needs-requireemailverification).

  Turning it on takes effect immediately for accounts that already exist, so send the verification email (above) before enforcing it. A blocked user can ask for a fresh link themselves with **`POST /api/v1/auth/resend-verification`** (`{ email }`, no session; that is the point, since this gate is what denies them one). It answers 200 with a constant body whatever happened, so it discloses nothing about which addresses have accounts, and it is rate-limited per (Application, address, IP) and per recipient exactly like `/auth/forgot-password`. `POST /auth/send-verification` remains the authenticated version, for a user who *has* a session and is changing their address. Other routes back in: the original email, a magic link if that method is enabled, or an operator flipping the flag from Panel → your product → Customers.

  One prerequisite for both: a verification link has to be *buildable*. If the Application has no `appUrl`, no usable `redirectUrls` origin, no hosted portal turned on and the deployment has no `DEFAULT_APP_URL`, the automatic sign-up send and `resend-verification` are **skipped entirely** rather than mailing a confirmation with no button in it, and an `auth.email_delivery_failed` event is recorded naming the setting to fix. Set the Application URL (Panel → your product → Settings → Sign-in methods) before enabling the gate, or pass `verifyUrl` per call. An Application with no web page of its own (a desktop app, say) can turn on the hosted portal instead: with no `appUrl` the verification, password-reset and sign-in links then go to the portal's `/<slug>/verify-email`, `/<slug>/reset-password` and `/<slug>/sign-in-link` pages, and the portal cannot be turned off while verification depends on it.
- **`mfa`** (default **`optional`**): `off` refuses MFA setup (`MFA_NOT_ENABLED`); `optional` lets each user enrol; `required` still gives an unenrolled user a session at sign-in, flagged `mfaEnrollmentRequired: true`, but every user-session route then refuses that session with **403 `MFA_ENROLLMENT_REQUIRED`** until the user confirms an authenticator. The exceptions are the routes needed to enrol, see who is signed in, or leave: `GET /auth/mfa/status`, `POST /auth/mfa/setup`, `POST /auth/mfa/setup-confirm`, `POST /auth/send-verification` (setup needs a confirmed address), `POST /auth/sign-out-everywhere`, and `GET /auth/me` and `GET /users/me` without `include`. Sign-in, refresh and sign-out take no user session and are unaffected. A secret-key caller acting with the user's token is refused the same way; an operator impersonation session is not refused, since the operator cannot enrol for the user. Only a confirmed TOTP authenticator counts, not a passkey. Switching an Application to `required` holds back its existing unenrolled sessions on their next call. Your backend's offline verification of the access token (JWKS) cannot see this, so check `mfaEnrollmentRequired` or `GET /auth/mfa/status` yourself if you serve data on a locally verified token.
- **`welcomeEmail`** (default **`on_signup`**) decides when the `welcome` mail goes out. It is sent once, fire-and-forget, to accounts created by password sign-up, magic-link sign-up or OAuth-first sign-up; operator-created and imported users never get one, an OAuth user who comes back or links a provider to an existing account does not get it again, and the per-event switch (Panel → your product → Settings → Email sending) still applies on top.

  | `welcomeEmail` | Address verified at creation (magic link, a vouching OAuth provider) | Unverified address, `requireEmailVerification` off | Unverified address, `requireEmailVerification` on |
  |---|---|---|---|
  | `on_signup` | at creation | at creation | on first verification |
  | `on_verified` | at creation | on first verification | on first verification |
  | `off` | never | never | never |

  "On first verification" means the first successful `POST /auth/verify-email`, or a magic link that proves the address, and the mail goes exactly once however many links are opened at the same time. `on_signup` waits while `requireEmailVerification` is on because that account is refused a session, and welcoming it would greet an address nobody has proven. A user welcomed before a switch is not welcomed again, and switching to `off` drops any welcome still waiting. Set it from Panel → your product → Settings → Sign-in methods, `PATCH /api/v1/tenant/applications/:id/auth-config`, or the operator MCP `update_auth_config` tool.
- **`signupMode`** (default `public`): `secret_only` lets only a secret key create accounts, and `invite_only` refuses every self-service creation (password, magic link, OAuth) with **403 `SIGNUP_DISABLED`**. Under `invite_only` the ways in are an operator creating the user (Panel → your product → Customers → "+ New customer", or `POST /api/v1/tenant/applications/:id/end-users`) or a server-side `POST /api/v1/users/import` with a secret key. An organization invitation also opens password sign-up, once, for the address it was sent to: see [Signing up with a team invitation](#signing-up-with-a-team-invitation).

### Sign-up email rules

`signupRestrictions` decides which email addresses may **self sign-up**. It is checked after `signupMode`, in the same place, on every path that creates an end-user from a sign-up: password sign-up, consuming a magic link for a new address, and a first OAuth sign-in. Set it in Panel → your product → Settings → Sign-in methods → Sign-up email rules, with `PATCH /api/v1/tenant/applications/:id/auth-config`, or with the operator MCP tool `update_auth_config`.

```json
{ "signupRestrictions": { "allowedDomains": ["acme.com", "*.acme.com"], "blockedDomains": ["competitor.com", "*.competitor.com"], "blockDisposable": true } }
```

- **`allowedDomains`**: when non-empty, only these domains may sign up.
- **`blockedDomains`**: these domains may never sign up. A blocked domain wins over an allowed one. Blocking `competitor.com` alone still lets `mail.competitor.com` sign up; add `*.competitor.com` to cover its subdomains, as above. The panel flags an apex listed without its wildcard.
- **`blockDisposable`**: refuses throwaway-inbox domains and their subdomains (no `*.` entry needed, unlike the two lists), from a list vendored with the release ([disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains), CC0). Nothing is fetched at runtime. Maintainers refresh it with `pnpm --filter @rekey.dev/api disposable:refresh`, which rewrites `apps/api/src/lib/disposable-domains.data.ts` and records the source commit.

Matching: `acme.com` matches that domain only; `*.acme.com` matches any subdomain of it and **not** `acme.com` itself, so list both to admit both. No other wildcard is accepted. Entries are trimmed, lowercased and stored with internationalised names converted to punycode (`bücher.de` becomes `xn--bcher-kva.de`), duplicates are dropped, and each list holds at most 500 entries. The PATCH replaces the whole object; send `null` to remove the rules.

A refused sign-up answers **403 `SIGNUP_EMAIL_DOMAIN_NOT_ALLOWED`**. The message is safe to show the person signing up and never names the allowed domains. What the rules do **not** touch:

- **Existing users** keep signing in, whatever their domain.
- **Users an operator creates or imports** (`POST /api/v1/tenant/applications/:id/end-users`, `POST /api/v1/users/import`, and users a billing import creates) are never checked.
- **The magic-link request** for a refused new address answers exactly as a real send would (a publishable key gets the same constant body either way) and mints nothing, so the rules cannot be probed from a browser. The same check runs again when a link is consumed, so a link minted before a rule changed cannot create an account the rule now refuses.

`google` / `github` (module `oauth`), `magic_link`, `passkey` and `organizationsEnabled` (module `organizations`) are all wired — enabling one in `authConfig.methods` is what opens the corresponding routes.

## SDK usage

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
// 1. user signs up via your form, server posts to Rekey
const { endUser, accessToken, refreshToken } = await rekey.auth.signUp({
  email: req.body.email,
  password: req.body.password,
});
// store accessToken however your stack stores sessions; keep refreshToken to
// mint the next one when it expires

// 2. on subsequent requests, look up the user
const user = await rekey.auth.getCurrentUser(req.cookies.session);

// ...or everything needed to authorise the request, in the same call
const me = await rekey.auth.getCurrentUser(req.cookies.session, {
  include: ['entitlements', 'device', 'subscription', 'organization', 'licenses'],
});
```

See [`packages/sdk-node/AGENTS.md`](../packages/sdk-node/AGENTS.md) for the full method surface.

### Routing new users to onboarding

Every session-issuing response carries `isNewUser`. It is true when that same
request created the account: password sign-up, a magic link that created the
user, or an OAuth callback that created the user. It is false for every other
sign-in (including an OAuth identity linked to an existing account), MFA
completion, refresh and organization switch.

<!-- snippet: no-check a fragment from inside a function body, shown without the function -->
```ts
// Node, any framework
const result = await rekey.auth.signIn({ email, password });
if (!result.mfaRequired) {
  res.redirect(result.isNewUser ? '/onboarding' : '/dashboard');
}

// OAuth and magic link return the same shape
const outcome = await rekey.auth.completeOAuth('google', code);
if (!outcome.mfaRequired && outcome.isNewUser) return redirect('/onboarding');
```

<!-- snippet: no-check a fragment: no imports, and values from the surrounding code -->
```ts
// Next.js server actions (@rekey.dev/nextjs/server)
const session = await signUp({ email, password });
redirect(session.isNewUser ? '/onboarding' : '/dashboard');

const outcome = await signIn({ email, password });
if (outcome.kind === 'session' && outcome.session.isNewUser) redirect('/onboarding');
```

`@rekey.dev/react`'s `RekeyBrowserClient` and `@rekey.dev/astro`'s `rekey()` return
the same `AuthResultDto`, so `result.isNewUser` is there too. A server that
wants the signal out of band can use the `session.created` webhook instead, whose
`firstSignIn` is also true for the first sign-in of an operator-created or
imported user (see [webhooks.md](webhooks.md#users)).

Rekey never holds a user in onboarding. Sign-in, refresh and every other route
behave the same whether onboarding is `pending`, `completed` or `skipped`.
Whether to send a returning user back to your form is your app's call: read
`onboardingStatus` on the user (`GET /users/me`, `GET /auth/me`) and decide.
If you offer a "skip" button, call `POST /api/v1/users/me/onboarding/skip` so
the choice is recorded. See [profile-fields.md](profile-fields.md#onboarding).

## What's deliberately not here yet

Everything this section once listed has shipped: refresh tokens (documented above), OAuth providers (`modules/oauth`), magic link, TOTP MFA (`modules/mfa`), passkeys, orgs + invitations (`modules/organizations`), email verification, and per-account lockout. Kept as a pointer so the gap isn't re-filed as a roadmap item.

Genuinely open:

- **Lockout parameter tuning** — thresholds and windows are picked, not measured. Revisit with real sign-in telemetry.
- **SCIM / directory sync** and **SAML** — not built.
