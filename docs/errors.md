# Errors

Every error from a Rekey API or SDK has the same shape:

```json
{
  "success": false,
  "error": {
    "code": "TENANT_NOT_FOUND",
    "message": "Tenant \"ckxxx\" not found.",
    "fix": "List tenants with GET /api/v1/admin/tenants to see valid ids.",
    "requestId": "9f1c0a3e-8b47-4d21-9f0e-2c5a7b13d840"
  }
}
```

`code`, `message`, `fix` and `requestId` are always present. Two fields are optional and appear only where they apply:

- **`issues`** — on `VALIDATION_ERROR` (400): an array of `{ path, message }` naming each field that failed, capped at 10 entries. This is what tells you *which* key a `.strict()` endpoint refused.
- **`retryAfterSeconds`** — on the retryable codes listed below.
- **`details`** — on the few codes whose repair needs data the message cannot carry, such as `DEVICE_LIMIT_REACHED` (the devices to release) and `DEPENDENCY_UNAVAILABLE` (`details.reason` when the database is busy rather than down). Documented per code.

There is also a `docs` field in the envelope type, reserved for a per-code documentation URL. **No error the API emits sets it today**, so do not branch on its presence — this page is the reference it would point at.

**Read `error.fix` first.** It is the most actionable field. We treat the absence of a `fix` on any new error as a bug.

Every response also carries an `X-Request-Id` header (and, on errors, `error.requestId`) — grep the server logs for it to find the matching backtrace. It is a UUID, unique per request across restarts and replicas. If you send your own `X-Request-Id`, Rekey echoes it back so a trace spans your proxy and the API; the value is clamped to 64 characters of `[A-Za-z0-9._:@+=/-]` first, so anything longer or stranger comes back trimmed.

Retryable errors carry a `Retry-After` header **and** `error.retryAfterSeconds` (same value, in seconds): `RATE_LIMITED` (429), `TOO_MANY_FAILED_ATTEMPTS` / `MFA_TOO_MANY_ATTEMPTS` (429), `IDEMPOTENCY_KEY_IN_FLIGHT` (409), `EMAIL_RATE_LIMITED` (429), `AUTH_EMAIL_RECIPIENT_CAPPED` (429), `EMAIL_SEND_IN_FLIGHT` (409), `DEPENDENCY_UNAVAILABLE` (503), `PASSWORD_VERIFY_BUSY` (503), and `USAGE_RECORD_BUSY` (503). Honour it before retrying; nothing else in this document is worth retrying without a code change.

None of the SDKs retry for you, deliberately: a retry inside a server action or a request handler holds that request open and adds load to a server that is already shedding it, and the caller cannot see or cancel the wait. `@rekey.dev/nextjs` exposes `classifySignInError(err)` (from `@rekey.dev/nextjs/server` or the dependency-free `@rekey.dev/nextjs/errors`), which separates these from a wrong password and hands back `retryAfterSeconds`; elsewhere read `err.retryAfterSeconds` directly.

`error.code` is one of the codes listed below. Fastify's internal `FST_ERR_*` identifiers are normalised away before the response is written (`FST_ERR_VALIDATION` and `FST_ERR_CTP_INVALID_JSON_BODY` → `BAD_REQUEST`, `FST_ERR_CTP_INVALID_MEDIA_TYPE` → `UNSUPPORTED_MEDIA_TYPE`, and so on) — if you ever see one, that's a bug. Write your client so an unrecognised code degrades to "handle by status class" rather than throwing: a 4xx thrown by a plugin with a `code` of its own can still reach you verbatim, and this list grows.

## How errors propagate

- Service code throws `RekeyError({ statusCode, code, message, fix, docs? })`.
- Fastify's global error handler (`lib/error.ts`) turns it into the envelope above.
- `@rekey.dev/node` decodes the envelope into a typed `RekeyError` with `err.code`, `err.fix`, `err.docs`.

## Authoring guidelines

When you write a new error path:

1. **Code** — `SCREAMING_SNAKE_CASE`. Stable across versions; clients switch on it. Include the resource: `TENANT_NOT_FOUND`, `APPLICATION_SLUG_TAKEN`, `API_KEY_LIMIT_REACHED`.
2. **Message** — one sentence, includes the offending value when safe (`Slug "myapp" is not URL-safe.`).
3. **Fix** — concrete remediation. Imperative voice. If there's a CLI command or an API call that resolves it, name it. Avoid vague phrasing ("check your config").
4. **Status code** — match HTTP semantics. 401 for auth, 403 for authorized-but-not-allowed, 404 for missing, 409 for conflicts, 400 for validation, 402 for payment/quota, 429 for rate-limit, 5xx for server problems.

Bad error:

```ts
throw new Error('not found');
```

Good error:

<!-- snippet: no-check a fragment of API source, with `slug` and `appId` from its surroundings -->
```ts
throw new RekeyError({
  statusCode: 404,
  code: 'PLAN_NOT_FOUND',
  message: `Plan "${slug}" not found in application "${appId}".`,
  fix: 'Run `rekey plans list` to see available plans, or create one with POST /api/v1/admin/applications/:id/plans.',
});
```

## Code reference

The complete list of codes the API emits today, grouped by domain. This list is the spec for client compatibility — add new codes here when you introduce them.

### General / platform

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `INTERNAL_ERROR` | 500 | Unhandled server-side exception (message is opaque to clients in production). | Don't retry blindly. Grep the server logs for `requestId`. |
| `DEPENDENCY_UNAVAILABLE` | 503 | A backing service this deployment owns could not serve the request. Without `details`: it is unreachable, and the `message` names which (PostgreSQL or Redis). With `details.reason`, the database is reachable but busy: `pool_busy` (every connection in the API instance's pool stayed checked out past the wait) or `transaction_timeout` (a transaction ran past its time limit and was rolled back); `/health/ready` checks the database through the same connection pool, so it can report `db` ok during a transaction timeout, and can report `db: unreachable` while the pool is saturated even though the database is up. Never carries a host, port, or connection string. | Honour `Retry-After`. Without a reason, `GET /health/ready` reports `db` and `redis` separately; restore the failed one. `pool_busy` that clears within seconds without a restart was load, not an outage; if it persists, raise `DATABASE_POOL_SIZE` or reduce load. `transaction_timeout` that persists: look for long-running queries or lock waits. |
| `ROUTE_NOT_FOUND` | 404 | No route matches the method + path. | Check the path against `/docs` (OpenAPI). Usually a typo or a missing trailing segment. |
| `METHOD_NOT_ALLOWED` | 405 | The path exists but not for this verb (e.g. `GET` on an MCP JSON-RPC endpoint). | Read the `Allow` header. |
| `BAD_REQUEST` | 400 | The route's JSON-schema validation failed (the `message` names the field and the constraint, e.g. `body/amount must be <= 100000000000`), or the JSON body didn't parse. Also the catch-all for any Fastify-native 4xx without a code of its own. | Compare the request body/query against the route schema in `/docs`. Money fields cap at 10^11 minor units and counts at the `int4` range — a value past those is refused here rather than 500-ing at the database. |
| `VALIDATION_ERROR` | 400 | A handler's own schema parse failed — as opposed to the route-level one that raises `BAD_REQUEST`. Carries an **`issues`** array of `{ path, message }` (max 10). This is what the config `PATCH` endpoints answer for an **unrecognised key**: `auth-config`, `billing-config`, `portal`, `access`, `application-roles` and `usage-meters` all reject keys they don't know rather than accepting the request and ignoring them, so a typo like `mfaa` for `mfa` can no longer report success while changing nothing. | Read `issues` — it names the offending keys verbatim (`Unrecognized key(s) in object: 'mfaa'`). |
| `INVALID_BODY` | 400 | The JSON body contains a **NUL byte** (`\u0000`), anywhere — nested objects, array entries, or object *keys*. Postgres cannot store it, so it is refused at the edge instead of surfacing as a 500. The guard runs ahead of routing, so a NUL body on a path that doesn't exist answers 400 rather than 404; a clean body on an unknown path still 404s. | Strip `\u0000` from the value before sending. It is almost always a truncation bug or a probe, not data you meant to store. |
| `INVALID_QUERY` | 400 | Same, for a `%00` sequence in the URL's query string. | Remove the `%00` from the request URL. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | The request body's `Content-Type` isn't JSON on an endpoint that only takes JSON. Form-encoded bodies are accepted **only** on the MCP OAuth endpoints, where RFC 6749/7662 require them. | Send `Content-Type: application/json`. A form-encoded body used to parse and then fail validation as a missing field — this is that mistake, reported honestly. |
| `PAYLOAD_TOO_LARGE` | 413 | The request body is over the limit for that endpoint, rejected by the HTTP layer before any handler runs. Most routes carry the global 1 MiB cap; the credential routes (sign-in, sign-up, magic link, password reset, MFA, passkeys, OAuth token and introspection) carry much smaller ones sized to their own schemas, so a body no route would have accepted is never parsed. The response names no number. Not to be confused with `METADATA_TOO_LARGE` (400) — see the note under [Auth — end-user sessions & passwords](#auth--end-user-sessions--passwords). | Send only the fields the route's schema documents. |
| `SSRF_BLOCKED` | 400 | A server-side fetch target (e.g. a webhook URL, or the host of an Application's own release bucket when a file uploaded there is registered) resolved to a private/loopback address. | Use a publicly routable URL. |
| `URL_NOT_HTTPS` | 400 | A URL Rekey would send data to is plain `http://` on a deployment running in production without `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`. Returned when creating or updating an outbound webhook endpoint (REST and the MCP tools), when saving an OIDC provider's `issuerUrl`, and when an OIDC sign-in or an external-billing import would call an http endpoint. A delivery to a webhook endpoint stored as http before the rule is not sent and records an error starting `URL_NOT_HTTPS:`. | Use an `https://` URL. A self-hosted deployment that sends to http services on its own private network sets `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`. |
| `RATE_LIMITED` | 429 | A **request-rate** limiter tripped: the deployment-wide limiter (one bucket per secret API key, operator, signed-in end user, or else client IP; budgets in [rate-limits.md](rate-limits.md)), the tighter per-identity cap on auth endpoints, the per-Application ceiling across auth endpoints, or, for auth traffic that carries no visitor address (a secret-key call without `X-Rekey-Client-Ip`), the per-Application cap on failed attempts, which past its limit refuses only sign-in and MFA attempts for an account that already failed in the window. | Back off for `Retry-After` seconds. `x-ratelimit-limit` / `-remaining` / `-reset` are on every response, so pace ahead of the limit rather than discovering it. |
| `TOO_MANY_FAILED_ATTEMPTS` | 429 | **Credential lockout**, not request-rate: 10 failed password sign-ins for one (Application, email) inside 15 minutes locks that account for 15 minutes — end-user and operator sign-in both. Even the correct password is refused for the window. | Wait for `Retry-After` seconds, then retry. Don't loop. A successful sign-in clears the counter. |

The two 429s are different systems and you handle them differently. `RATE_LIMITED` means *you* are sending too fast — back off and continue. `TOO_MANY_FAILED_ATTEMPTS` means one **account** has too many failed passwords — retrying with the same credentials won't help until the window ends, and if it wasn't your user typing, someone is guessing at that account.

### Idempotency (generic `Idempotency-Key` header)

Selected mutating routes accept an `Idempotency-Key` header for safe blind retries — see ["Idempotent requests" in concepts.md](concepts.md#idempotent-requests) for the full semantics (scoping, replay, 24 h TTL).

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `IDEMPOTENCY_KEY_INVALID` | 400 | The header is empty, longer than 200 chars, or sent more than once. | Send one header with a stable unique string (a UUID works well). |
| `IDEMPOTENCY_KEY_REUSED` | 409 | The key was already used for a **different** request (method, path, or body hash doesn't match the original). Also `POST /usage/record` when the body `idempotencyKey` was already used on that meter for that subject with a different `quantity`, or with an `occurredAt` in another UTC month (a retry with a regenerated timestamp in the same month replays the original); the original record stands and nothing new is recorded. | A key identifies one logical operation. Reuse it only for byte-identical retries; mint a fresh key for new operations. |
| `IDEMPOTENCY_KEY_IN_FLIGHT` | 409 | A request with this key is still executing (concurrent duplicate). | Honour `Retry-After` (1 s) and retry with the same key — you'll get the stored response once the original finishes. |

### Admin (bootstrap) & tenants

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `ADMIN_AUTH_MISSING` | 401 | `/api/v1/admin/*` called without `Authorization: Bearer <SUPER_ADMIN_KEY>`. | Send the deployment's `SUPER_ADMIN_KEY` as a bearer token. |
| `ADMIN_AUTH_INVALID` | 401 | The presented admin key doesn't match `SUPER_ADMIN_KEY`. | Check the env value on the deployment you're actually targeting. |
| `PANEL_URL_NOT_CONFIGURED` | 503 | Operator MCP consent needs `PANEL_URL`, which has no default — a default would send your operators to Rekey's panel. | Set `PANEL_URL` to your panel origin on the API and restart. |
| `ADMIN_IP_NOT_ALLOWED` | 403 | This deployment sets `ADMIN_IP_ALLOWLIST` and the request came from an address outside it. Raised *before* the key is examined, so it says nothing about whether the key was valid. | Call from an allowed address, or add yours to `ADMIN_IP_ALLOWLIST` and restart the API. Behind a proxy, the address checked is the one the proxy vouches for: set `API_PROXY_SECRET` and have the proxy send it as `X-Rekey-Proxy-Secret`, with `API_PROXY_HOPS` set to how many proxies append to `X-Forwarded-For` (`1` for Traefik alone, `2` with a CDN in front). Without that the API has only the proxy's own address and answers `ADMIN_IP_UNVERIFIABLE` instead. (`TRUSTED_PROXIES` covers the separate case of the panel and portal calling by fixed address; see [rate-limits.md](rate-limits.md).) |
| `ADMIN_IP_UNVERIFIABLE` | 403 | This deployment sets `ADMIN_IP_ALLOWLIST`, but the request arrived through a proxy the API cannot identify, so the only address it has is the proxy's, shared by everyone behind it. Matching it would admit them all, so the request is refused. | Set `API_PROXY_SECRET` and have the proxy send it as `X-Rekey-Proxy-Secret` (see DEPLOY.md), or clear `ADMIN_IP_ALLOWLIST`, then restart the API. |
| `TENANT_NOT_FOUND` | 404 | Tenant id doesn't exist (admin routes, workspace lookups). | List tenants with `GET /api/v1/admin/tenants`. |
| `TENANT_QUOTA_EXCEEDED` | 403 | An action would put the workspace over a limit set in `Tenant.limits` (see [concepts.md → Workspace limits](concepts.md#workspace-limits)). Three actions raise it: creating a **new** end-user (`maxActiveEndUsers`), and creating, promoting or re-enabling a **production application** (`maxProductionApps`). Existing end-users are unaffected (sign-in never returns this), and production applications already running are never taken offline by it. | Read the `fix` on the response: it differs per action and names the applications currently holding the production slots. Free capacity (erase end-users; disable a production application), or raise the ceiling. On a self-hosted deployment a super-admin sets it via `PUT /api/v1/admin/tenants/:id/limits`. On Rekey Cloud the production-application ceiling comes from the workspace's plan: [rekey.dev/pricing](https://rekey.dev/pricing) lists what each plan includes, and [rekey.dev/contact](https://rekey.dev/contact) is where to ask for more. |
| `INVALID_TENANT_LIMITS` | 400 | The `PUT /api/v1/admin/tenants/:id/limits` body has an unknown key or an out-of-range value. Unknown keys are rejected rather than ignored, so a typo can't silently leave a workspace uncapped. | Send only documented limit keys; `{}` clears every limit. |

### API keys & request auth

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `APPLICATION_DISABLED` | 403 | The application is disabled. Every end-user-facing request is refused on both the secret-key and publishable-key surfaces; the hosted portal answers as though the slug does not exist. Also returned (409) when promoting a disabled application. Nothing has been deleted and no session was revoked. | A workspace operator re-enables it in Panel → your product → Settings, or `DELETE /api/v1/tenant/applications/:id/disable`. Re-enabling a *production* application needs a free production slot. |
| `ALREADY_PROMOTED` | 409 | `POST /api/v1/tenant/applications/:id/promote` on an application already in the production environment. Promotion is one-way and happens once. | Nothing to do. There is no way to move an application back out of production. |
| `ENTITLEMENT_OVERRIDE_INVALID` | 400 | A per-subscription entitlement override would have been stored and then silently ignored, or worse, at resolve time: a malformed `KIND:key`; a CREDIT/LICENSE/USAGE key the plan does not carry (only FEATURE overrides may introduce a new entitlement); a value of the wrong shape for its kind; a quantity that is not a whole number in `0…2147483647` (the columns are 32-bit, and a fraction or a larger number is refused by the database at the next renewal rather than here); or a quantity its kind cannot carry — CREDIT must be positive, a SEATS licence needs at least one seat, and a USAGE row with no included units must carry a `creditsPerUnit`, since a quota of zero with no price reads as *uncapped* rather than as zero; or a quantity on a licence that has no seats, since a licence quantity means seats and no Rekey code reads one on a PERPETUAL or TIMED row. | Read the `fix`, which names which it was. For a key the plan lacks, add the entitlement first via `PUT /api/v1/tenant/applications/:id/plans/:slug/entitlements`, then override its quantity. |
| `PLAN_TRIAL_MATERIALISES_ENTITLEMENTS` | 400 | A plan that grants a CREDIT or LICENSE entitlement was given a non-zero `trialDays`, or such an entitlement was added to a plan that already carries one. A trial hands those over on day 0, before any payment, and neither has an inverse. | Sell the trial on a plan whose entitlements are FEATURE or USAGE only, or drop `trialDays` from the plan. |
| `TENANT_ROLE_INSUFFICIENT` on `/promote` or `/disable` | 403 | The three application-lifecycle routes require the **workspace OWNER**. An ADMIN role and an `APP_ADMIN` grant are both insufficient — unlike every other application mutation, which the ordinary write grant covers. | Ask the workspace owner to promote, disable or re-enable the application. |
| `API_KEY_MISSING` | 401 | Public-API call had no `Authorization: Bearer <secretKey>` header. | Send the Application secret key (`rp_live_…` / `rp_test_…`). |
| `API_KEY_INVALID` | 401 | Bearer credential is unknown / revoked / expired / wrong type (e.g. a public key or admin key sent to the public API). Single code on purpose — refusing to identify the kind of mistake stops credential-probing. | Mint a fresh secret key and check you're using the right credential type (see [api-keys.md](api-keys.md)). |
| `API_KEY_SCOPE_INSUFFICIENT` | 403 | The key's `scopes` don't cover this endpoint. | Mint a key with the needed scope (or `*`). |
| `IP_NOT_ALLOWED` | 403 | The key has an IP allowlist and your address isn't on it. | Update the key's allowlist in the panel, or call from an allowed address. |
| `PUBLISHABLE_KEY_INVALID` | 401 | The presented publishable key (`rp_pub_…`) is unknown or rotated out past its grace window. | Use the current publishable key from Panel → your product → Developers → API keys. If you just rotated, redeploy clients with the new key. |
| `ORIGIN_NOT_ALLOWED` | 403 | A publishable-key request carried an `Origin` not on the Application's CORS allowlist, or `Origin: null`. A request with no `Origin` (a desktop or mobile app) is not checked. | Call from an allowlisted origin, or add it in Panel → your product → Settings → Allowed origins & IPs. |
| `PUBLIC_KEY_ROTATION_IN_GRACE` | 409 | Rotate-public-key called while a previous key is still in its grace window (only one previous-key slot exists). | Wait for the window to end, or pass `force: true` to drop the previous key now (leaked-key path). |
| `API_KEY_LIMIT_REACHED` | 400 | Application already has 25 active keys. | Revoke unused keys before creating more. |
| `API_KEY_NOT_FOUND` | 404 | Key id doesn't exist or belongs to a different Application. | List the Application's keys to find the right id. |
| `API_KEY_EXPIRY_IN_PAST` | 400 | `expiresAt` on key creation is already in the past. | Pass a future timestamp or omit it. |
| `API_KEY_SCOPE_UNKNOWN` | 400 | Key creation named a scope no route enforces. Checked on create only; stored keys are unaffected. | Use only `*`, `auth:read`, `auth:write`, `billing:read`, `billing:write`, `webhooks:read`, `contacts:write`, `credits:grant`, `email:send`, `contacts:read`, `data:read`, `data:write`, or omit `scopes` for `*`. `details.unknown` lists the rejected entries. |
| `SIGNUP_REQUIRES_SECRET_KEY` | 403 | Sign-up was called with a publishable key on an Application whose signup posture is `secret_only`. | Call sign-up server-side with a secret key; keep the publishable key for browser sign-in. |

### Applications

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `APPLICATION_NOT_FOUND` | 404 | Application id or slug doesn't exist (or isn't in your workspace). | Verify the id/slug; list applications for your tenant. |
| `APPLICATION_SLUG_INVALID` | 400 | Slug fails the URL-safe regex. | Lowercase alphanumerics and hyphens. |
| `APPLICATION_SLUG_TAKEN` | 409 | Slug already exists. | Pick another slug. |
| `PORTAL_NOT_FOUND` | 404 | Hosted-portal config lookup for a slug/domain with no portal enabled. | Enable billing on the Application first (the Portal tab is hidden until you do), then turn it on in Panel → your product → Settings → Portal, or check the URL. |
| `PORTAL_DOMAIN_TAKEN` | 409 | Another Application has already verified that custom portal hostname. A claim another Application has not verified blocks nobody. | Pick a different hostname. |
| `PORTAL_DOMAIN_INVALID` | 400 | `portalDomain` is not a bare hostname: it has a scheme, path, port or wildcard, or it is an IP address. | Send a hostname you control, such as `billing.yourapp.example`. |
| `PORTAL_DOMAIN_RESERVED` | 400 | The hostname is one this deployment serves itself (its API, panel or portal host). | Use a hostname under a domain you own. |
| `PORTAL_DOMAIN_NOT_SET` | 409 | `POST .../portal/domain/verify` on an Application with no custom portal domain. | Set one first with `PATCH /api/v1/tenant/applications/:id/portal` and `{ "portalDomain": "..." }`. |
| `PORTAL_DOMAIN_NOT_VERIFIED` | 422 | No TXT record at `_rekey-portal.<hostname>` has the expected value. The message says what was found. | Publish the record from `portalDomainTxtRecord` (or the panel), wait for it to propagate, and verify again. |
| `PORTAL_DOMAIN_DNS_UNAVAILABLE` | 503 | The TXT lookup did not complete. | Try again in a few minutes. If it keeps failing, check that the domain's name servers answer. |
| `PORTAL_DOMAIN_CHANGED` | 409 | The portal domain was changed while it was being verified. | Verify again; publish the record shown for the current domain. |

### Analytics and dashboards (`/stats`, `/billing/stats`, `/analytics/users`)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `REPORTING_TIMEZONE_UNSUPPORTED` | 400 | `PATCH /tenant/applications/:id/settings`: the zone is valid IANA but the database's zone list does not have it (a legacy alias such as `Asia/Calcutta` or `Europe/Kiev`). | Send the current name (`Asia/Kolkata`, `Europe/Kyiv`). |
| `ANALYTICS_BUSY` | 503 | Dashboard numbers are computed at most two at a time per API process, and this request could not start within 3 seconds, or another request is computing the same numbers and they were not ready in time. | Retry after the `Retry-After` seconds. |
| `ANALYTICS_RANGE_INVALID` | 400 | `/analytics/users`: `from` after `to`, `to` after today, a day that does not exist, `range=custom` without both days, or `from`/`to` with a preset. | Use `range=7d\|30d\|90d\|12m`, or `range=custom` with `from` and `to` as `YYYY-MM-DD`. |
| `ANALYTICS_RANGE_TOO_LONG` | 400 | `/analytics/users`: longer than 366 days, or longer than the 63 days the live path answers when the daily rollup cannot serve the request. | Shorten the range, or drop the filters that force the live path (see the `fix`). |
| `ANALYTICS_FILTER_UNSUPPORTED` | 400 | `/analytics/users`: a section this deployment does not serve. | Ask for the sections the `fix` lists. |
| `ANALYTICS_TIMEOUT` | 503 | The dashboard query exceeded its statement budget. On `/analytics/users` it is reported inside the section instead. | Retry in a minute; on `/analytics/users`, narrow the range or remove a filter. |

### Auth — end-user sessions & passwords

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `AUTH_METHOD_DISABLED` | 400 | Sign-up/sign-in via a method (`password`, `magic_link`) not enabled in `Application.authConfig.methods`. | Enable the method in the panel, or use an enabled one. |
| `SIGNUP_DISABLED` | 403 | Public sign-up is off for this Application (invite-only posture). | Add the customer yourself (in the panel, Customers, "+ New customer", or `POST /api/v1/tenant/applications/:id/end-users`) or import it with `POST /api/v1/users/import`, or set `signupMode` to `public` or `secret_only`. |
| `SIGNUP_EMAIL_DOMAIN_NOT_ALLOWED` | 403 | The address's domain is refused by `authConfig.signupRestrictions`: blocked, not on a non-empty allow list, or a disposable inbox with `blockDisposable` on. Raised by password sign-up, magic-link consume for a new address and a first OAuth sign-in; the magic-link request itself stays silent. Existing users still sign in. | Ask the person to sign up with a different address. The message never names the allowed domains, so it is safe to show. Operators change the rules in Panel → your product → Settings → Sign-in methods → Sign-up email rules, or create the user with `POST /api/v1/tenant/applications/:id/end-users`, which is never checked. |
| `PASSWORD_TOO_SHORT` | 400 | Password below `authConfig.passwordMinLength`. | Surface the minimum to the user. |
| `PASSWORD_BREACHED` | 400 | Password appears in known breach corpora (k-anonymity check). | Ask the user for a different password. |
| `PASSWORD_ALREADY_SET` | 409 | `POST /auth/set-password` on an account that already has a password. | Use `POST /auth/change-password` with the current password, or a reset. |
| `EMAIL_ALREADY_EXISTS` | 409 | Sign-up hit the `(applicationId, email)` unique constraint (also operator sign-up). A secret key always gets it. A publishable key gets it only while the Application has `authConfig.requireEmailVerification` off; with it on, a taken address answers `EMAIL_NOT_VERIFIED` exactly like a new one. | Route the user to sign-in / password reset instead. |
| `EMAIL_VERIFIED_REQUIRES_SECRET_KEY` | 403 | A publishable key sent `emailVerified: true` to `POST /api/v1/auth/sign-up`. Only a server can vouch for an address. Nothing was created. | Drop the field from the browser call and let the user confirm by email, or create the account from your server with a secret key after verifying the address yourself. |
| `INVALID_CREDENTIALS` | 401 | Sign-in failed (wrong email *or* wrong password, never disclosed which), or wrong `currentPassword` on change. Also the answer to a password that was correct when checked but was removed or replaced (a claim, a reset, a change) before the session could be written. | Show a generic "email or password is incorrect". |
| `CREDENTIAL_SUPERSEDED` | 401 | A sign-in by link, provider, passkey or second factor verified, and every session on the account was ended (a claim, a password change or reset, sign-out everywhere, a refresh-token replay) before its session could be written. No session was started. End-user and operator sign-in alike. | Sign in again from the start. A one-time link or code the attempt used is spent, so request a new one. |
| `EMAIL_NOT_VERIFIED` | 403 | Three situations. **(1) No session:** the Application sets `authConfig.requireEmailVerification` and this end-user's address is still unconfirmed. Raised wherever a session would be minted: **sign-up** (only the session is refused), sign-in, MFA verification, org switching and **refresh**. On sign-in it always follows a verified credential. On a publishable-key sign-up it is the answer for a new address (the account is created and a verification link sent) and, identically, for an address that already has an account (nothing is created and the owner is mailed what to do), so it does not say which. **(2) No new sign-in method:** an account whose address is unconfirmed tried to register a passkey, enrol MFA or link a provider, whatever `requireEmailVerification` says. **(3) Operators:** an operator whose address is unconfirmed is refused anything that creates lasting access or sends data out: invitations, member roles, scopes and grants, another workspace, template test sends and reset or verification mail to an end user, Application API keys and the publishable-key rotation, webhook endpoints and their secrets, billing provider credentials, sign-in provider config, `appUrl` and `redirectUrls`, the IP allowlist and CORS origins, email credentials, sender and built-in templates, passkeys, two-factor, personal access tokens and MCP client approval, over REST and over the operator MCP tools. Not refused on a deployment with no way to confirm an address (`emailConfirmation.required: false` on `GET /tenant/auth/me`). | (1) Tell the user to open the email sent to their address, and offer a "send it again" button wired to `POST /api/v1/auth/resend-verification`; that route takes `{ email }` and needs no session, because this refusal is what denies them one. (`POST /api/v1/auth/send-verification` is the authenticated sibling and is not reachable here.) Never show "wrong password". (2) Verify the address first (`POST /api/v1/auth/send-verification`, then `POST /api/v1/auth/verify-email`), then offer passkeys, MFA or linking. (3) An operator opens the link in their confirmation email while signed in (`POST /api/v1/tenant/auth/resend-verification` sends another, `POST /api/v1/tenant/auth/verify-email` with the session consumes it), which keeps the password, tokens and grants. Signing in with an emailed link, Google or GitHub, or completing a reset, also confirms and removes what was set before; with two-factor on those remove nothing and a reset confirms nothing. The `fix` lists only what the deployment offers. See [tenant-auth.md](tenant-auth.md#confirming-an-operators-email-address). |
| `END_USER_BANNED` | 403 | An operator banned this end-user from the Application. Returned only after the credential checks out (a wrong password on a banned account is still `INVALID_CREDENTIALS`), and on any live access token. On refresh, a token the ban revoked answers `REFRESH_TOKEN_REVOKED`; only a session minted by a sign-in that raced the ban gets `END_USER_BANNED`. The operator's reason is never included. The OAuth/OIDC surface answers `invalid_grant` / `invalid_token`, as for `END_USER_ERASED`. | Show the person a suspended-account message with your support contact. Do not retry: only an operator can lift the ban. |
| `BAN_REASON_INVALID` | 400 | An operator ban request sent a `reason` that is empty after trimming or longer than 500 characters. The reason is stored for your team and is never shown to the end-user. | Send a reason of 1 to 500 characters. |
| `END_USER_ERASED` | 410 | The account was permanently erased on a GDPR data-subject request and can no longer authenticate. The per-Application OAuth/OIDC surface enforces the same rule in the OAuth dialect instead: `invalid_grant` at the token endpoint, `invalid_token` at `/userinfo` and the MCP endpoint. | Not recoverable — create a fresh account if the person returns. |
| `METADATA_KEY_RESERVED` | 400 | A metadata write named the reserved `oidc` key from an end-user session or a publishable key. That namespace holds the OIDC identity claims the Application asserts about the user, so only the operator may write it. | Store your own profile fields under any other key. To set claims, use a secret key or `PATCH /api/v1/tenant/applications/:id/end-users/:endUserId`. |
| `METADATA_TOO_LARGE` | 400 | `EndUser.metadata` would exceed 16KB serialized. Enforced on every writer — sign-up, the self-service PATCH (measured *after* the merge) and the operator end-user routes. | Keep large values (files, documents, long text) in your own storage and store a reference here. |
| `END_USER_UPDATE_INVALID` | 400 | The body of `PATCH /api/v1/users/me` named a field that is not self-service. The allowlist is closed and holds exactly one key, `metadata`; anything else — `email`, `role`, `password`, erasure state — is refused loudly rather than dropped silently, so an integrator finds out at once instead of shipping a call that appears to work. | Send `{ "metadata": { … } }` only. Email, role and password changes have their own routes. |
| `END_USER_NOT_FOUND` | 404 | EndUser id unknown, or belongs to a different Application than the calling secret key. | Verify the id and that you're using the right Application's key. |
| `USER_TOKEN_MISSING` | 401 | Per-user endpoint called without the `X-Rekey-User-Token` header. | Pass the user's access JWT as the per-user argument in the SDK. |
| `USER_TOKEN_INVALID` | 401 | User JWT malformed, expired, or signed with a different secret. | Refresh the session (`auth.refresh`) and retry once. |
| `USER_TOKEN_WRONG_APPLICATION` | 401 | JWT issued by a different Application than the calling secret key. **The cross-tenant guard.** | You're mixing credentials from two Applications — fix your config. |
| `IMPERSONATION_SESSION_ENDED` | 401 | The presented token is an operator impersonation token whose `impersonation_audits` row has been ended (`POST /api/v1/tenant/applications/:id/end-users/:euid/impersonate/end`), or that names no live row at all. Impersonation is revocable: ending the row invalidates the token immediately, ahead of its 5-minute expiry. | Mint a fresh token via the impersonate route if the session is still needed. |
| `IMPERSONATION_ACTION_FORBIDDEN` | 403 | An impersonating operator tried a credential-changing route — password change, MFA setup/disable, passkey enrolment or removal. Those changes outlive the 5-minute token permanently and the user cannot tell who made them, so they are refused for impersonated sessions regardless of who holds the token. Reads, billing, organizations and profile edits are unaffected. | Ask the user to perform the action themselves, or act through the operator panel. |
| `REFRESH_TOKEN_INVALID` | 401 | Refresh token unknown to the server (or not valid for session refresh). | Send the user through sign-in again. |
| `REFRESH_TOKEN_REUSED` | 401 | A refresh token from the account's current sessions was used a second time. **Treat as a compromise signal**: all sessions for the user are revoked as a precaution. A used token from before the last time every session was ended (a claim, a password change or reset, sign-out everywhere, an earlier reuse) answers `REFRESH_TOKEN_REVOKED` instead and revokes nothing. | Force re-authentication; investigate where the old token leaked. |
| `REFRESH_TOKEN_RACED` | 401 | The token was rotated moments ago by another request (within `REFRESH_TOKEN_REUSE_WINDOW_SECONDS`, 15 by default) and the replacement has not been used yet: two tabs or two server instances refreshing at once, or a retry after a lost response. **Nothing was revoked** and nothing was issued. Recorded as a `user.refresh_token_raced` (or `operator.refresh_token_raced`) security event. | Do not retry with this token: presenting it again after the window is `REFRESH_TOKEN_REUSED`. Use the replacement the other request stored (re-read the cookie or token store); if this client never received it, sign in again. Other devices are unaffected. |
| `DEVICE_FINGERPRINT_REQUIRED` | 400 | `authConfig.deviceBinding` is `required` and a primary sign-in (password, sign-up, OAuth, magic link, passkey) carried no `device`. Checked before an account is created, so a sign-up refused this way leaves nothing behind. Refresh is never gated. | Send `device: { fingerprint, label? }`. See [devices.md](devices.md). |
| `DEVICE_LIMIT_REACHED` | 403 | A new (or released) device would exceed the end-user's `max_devices` entitlement. No token was issued. `details` carries `{ selfRelease, limit, devices: [{ id, label, firstSeenAt, lastSeenAt }] }`, the active devices filling the cap; `selfRelease` is false when `authConfig.deviceRelease` is `server_only`. On refresh, the presented token is NOT spent; a refusal that lands after the rotation (a race with another sign-in of the same user) is `REFRESH_TOKEN_REVOKED` instead. | Offer the user the list to release (via a session without `device` when `selfRelease` is true, your backend's `POST /api/v1/devices/:id/release`, or an operator), or upgrade the plan. |
| `DEVICE_BLOCKED` | 403 / 409 | 403: sign-in from a fingerprint an operator blocked. 409: an end-user tried to release a blocked device. | Only an operator can unblock (`POST …/devices/:id/unblock`). |
| `DEVICE_SELF_RELEASE_DISABLED` | 403 | `DELETE /users/me/devices/:id` with a publishable key on an Application whose `authConfig.deviceRelease` is `server_only`. Refused before the device is looked up, so any id gets the same answer. | Have the user contact support (an operator releases it under End-users), or release it from your backend with a secret key: `POST /api/v1/devices/:id/release`. See [devices.md](devices.md). |
| `DEVICE_NOT_FOUND` | 404 | No device with that id belongs to that end-user in this Application; a device from another user or Application looks the same as a typo. | List the user's devices. |
| `SESSION_DEVICE_RELEASED` | 401 | A refresh or organization switch on a session bound to a device that has since been released. A re-mint never brings a released device back. | Sign the user in again from this device. |
| `REFRESH_TOKEN_DEVICE_MISMATCH` | 401 | A refresh chain bound to one device was refreshed with a different fingerprint. **Treated as a compromise signal**: every session for the user is revoked. | Sign the user in again from this device. |
| `REFRESH_TOKEN_REVOKED` | 401 | The token was explicitly revoked — sign-out, sign-out-everywhere, an operator ending the session, a device release or block, or the family being burned by a `REFRESH_TOKEN_REUSED` elsewhere. Also returned when a refresh spent the token and the device was then refused (`DEVICE_LIMIT_REACHED` or `DEVICE_BLOCKED` won a race with the rotation): `details.reason` carries that code, plus `limit` and `devices` for a limit. Distinct from `_REUSED`: this token was never presented twice, it was invalidated by something else. | Send the user through sign-in again. Not on its own a compromise signal. |
| `REFRESH_TOKEN_EXPIRED` | 401 | Refresh token past its window (`END_USER_REFRESH_TOKEN_TTL_DAYS`, 30 by default). | Send the user through sign-in again. |
| `USER_TOKEN_INVALID` (revoked) | 401 | Either the access token predates the user's last password change or reset, sign-out everywhere or refresh-token reuse (every session ended), or its own session was revoked or its device released or blocked (only that session ended; the user's others are unaffected). The message says which. Same code as an unverifiable token, so existing SDKs refresh on it. | Refresh; if the refresh token is gone too, sign in again. |
| `REFRESH_TOKEN_WRONG_APPLICATION` | 401 | Refresh token belongs to a different Application. | Fix the credential mix-up. |

**`METADATA_TOO_LARGE` (400) and `PAYLOAD_TOO_LARGE` (413) are different errors and want different handling.** The 413 is the HTTP layer refusing an over-sized *request*, before any handler runs, on every endpoint (1 MiB in general, and a good deal less on the credential routes); the 400 is one handler refusing a `metadata` object that would push a single `EndUser` row past 16KB. A client switching on "too large" must switch on the code, not the phrase: the 413 says *split this request*, the 400 says *this field will never fit, move the value out of it*. On sign-up the two meet: a `metadata` blob a little over 16KB earns the 400, and one many times over it is refused as a 413 before the handler ever runs, because the route's own body cap is smaller than the global one. The name is also the one code in this document that breaks the resource-prefix convention above (its peers are `END_USER_*`, `COUPON_*`) — it shipped that way in 2.0.0-rc.1, which is published, so it stays. Nothing about it is deprecated.

### Auth — importing users (`POST /api/v1/users/import`)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `PASSWORD_HASH_UNSUPPORTED` | 400 | A row's `passwordHash` is not a well-formed argon2id PHC string within the parameter budget (`m` ≤ 262144 KiB, `t` ≤ 10, `p` ≤ 8) or a bcrypt hash at cost 12 or below. The ceilings exist because sign-in honours whatever the stored hash asks for, and an unbounded import would let one tenant make sign-in a memory and CPU sink. The whole batch is refused before any write. | Send hashes as the old system stores them, or omit `passwordHash` and let the user reset. |
| `IMPORT_DUPLICATE_EMAIL` | 400 | The same address (case-insensitively) appears twice in one batch. | Send each address once. |
| `PASSWORD_VERIFY_BUSY` | 503 | A password check against an imported bcrypt hash (one not yet upgraded to argon2id) arrived while every bcrypt worker was busy and the wait queue was full. Answered by sign-in, password change and step-up. The password was not checked, so nothing was counted toward lockout. | Honour `Retry-After` and retry. Sustained, it means a burst of sign-ins against imported accounts. |

### Profile fields (`/profile-schema`, `/users/me/profile`, `/users/:id/profile`)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `PROFILE_SCHEMA_INVALID` | 400 | `PUT .../profile-schema` sent fields that do not parse: a bad or reserved key (`constructor`, `prototype`), an unknown type, a `select` without options, options on another type, or a duplicate key. `details.issues` lists each. | Fix the fields `details.issues` names. |
| `PROFILE_FIELD_KEY_IMMUTABLE` | 409 | The new schema removes or retypes a field that users have answered. `details.fields` counts the answers per key. | Keep the key and type and change the label instead. |
| `PROFILE_OPTION_IN_USE` | 409 | The new schema removes a select option that users picked. `details.options` lists each key, option and user count. | Keep the option, or change those users' answers first. |
| `PROFILE_SCHEMA_CHANGED` | 409 | The PUT named a `version` that is no longer current: someone saved the fields since you read them. `details.expected` and `details.current` give both. | Read the fields again, reapply your change, and send the new `version`. |
| `PROFILE_FIELD_UNKNOWN` | 400 | A profile write names a key the schema does not define. `details.unknown` and `details.defined` list the keys. | Define the field first, or drop it from the request. |
| `PROFILE_FIELD_READ_ONLY` | 403 | The signed-in user tried to set a `writableBy: "server"` field. `details.fields` names them. | Set it with a secret key (`rekey.users.updateProfile`) or as an operator. |
| `PROFILE_FIELD_INVALID` | 400 | An answer is not the shape its field takes. `details.issues` says what each field expected. | Send the value in the field type's shape; `null` clears an answer. |
| `PROFILE_TOO_LARGE` | 400 | The user's answers would exceed 16 KB after the merge. | Shorten answers or clear ones you no longer need. |
| `PROFILE_INCOMPLETE` | 409 | `onboarding/complete` was called with required fields unanswered. `details.missing` lists their keys. Only `complete` returns it: `onboarding/skip` needs no answers, and nothing else is gated on onboarding. | Answer those fields, then call it again. To let the user move on without answering, call `onboarding/skip` instead. |

### Auth — email flows (reset, verification, magic link)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `PASSWORD_RESET_TOKEN_INVALID` | 401 | Reset token unknown. | Ask the user to request a new reset. |
| `PASSWORD_RESET_TOKEN_USED` | 401 | Reset token already consumed. **Treat as a compromise signal.** | Issue a fresh reset; consider notifying the user. |
| `PASSWORD_RESET_TOKEN_EXPIRED` | 401 | Reset token past its 1-hour window. | Issue a fresh reset. |
| `PASSWORD_RESET_TOKEN_WRONG_APPLICATION` | 401 | Reset token from a different Application. | Fix the credential mix-up. |
| `EMAIL_CODE_INVALID` | 401 | The `emailCode` sent to `POST /auth/set-password` or `DELETE /users/me` is wrong, already used, past its 10 minutes, or the code had five wrong tries. | Ask for a new code with `POST /auth/email-code` and the same `purpose`, then send the code from the newest email. |
| `EMAIL_CODE_REQUIRED` | 401 | A browser `DELETE /users/me` for an account with no password and no two-factor, without `emailCode`. | Ask for a code with `POST /auth/email-code { "purpose": "delete_account" }` and send it as `emailCode`. |
| `EMAIL_CODE_NOT_ACCEPTED` | 409 | `POST /auth/email-code` with `delete_account` for an account that has a password or an authenticator: it confirms deletion with that, so no code is sent. | Send `password` or `code` to `DELETE /users/me`. |
| `EMAIL_CODE_NOT_SENT` | 503 | `POST /auth/email-code` could not email the code: no working email delivery for the Application, or its send failed or was switched off. Nothing is returned in its place. | Check the Application's email settings in the panel, then ask again. |
| `EMAIL_CHANGE_SAME_ADDRESS` | 400 | `POST /users/me/email` with the account's current address. | Send a different `newEmail`. |
| `EMAIL_CHANGE_DOMAIN_NOT_ALLOWED` | 403 | The new address fails the Application's sign-up domain rules (`signupRestrictions`), at the request or at the confirmation. | Use an address the Application accepts. |
| `EMAIL_CHANGE_URL_REQUIRED` | 400 | No `confirmUrl` and no app URL or hosted portal to link the confirmation to. | Send `confirmUrl` with `{token}` on a registered origin, set `authConfig.appUrl`, or turn on the hosted portal. |
| `EMAIL_CHANGE_NOT_SENT` | 503 | The confirmation email could not be sent: no working email delivery for the Application. Nothing was requested. | Check the Application's email settings, then ask again. |
| `EMAIL_CHANGE_TOKEN_INVALID` | 401 | The email change link is unknown, used, over an hour old, for another Application, replaced by a newer request, or cancelled by a password change, reset or sign-out everywhere. A plain verification link answers this too. | Ask for the change again and use the newest link. |
| `EMAIL_CHANGE_PROOF_REQUIRED` | 401 | `POST /auth/email-change/confirm` came with no session of the account the link belongs to and no `password`. Another account's session does not count. | Confirm with that account's `X-Rekey-User-Token`, or send its current `password`. An account with no password signs in first. |
| `EMAIL_ALREADY_VERIFIED` | 400 | `POST /auth/send-verification` (the authenticated route) for an already-verified address. Never raised by `POST /auth/resend-verification`, which answers 200 whatever the address's state — telling an anonymous caller "that one is already confirmed" is an account oracle. | Nothing to do — treat as success in UI. |
| `EMAIL_VERIFICATION_TOKEN_INVALID` / `EMAIL_VERIFICATION_TOKEN_USED` / `EMAIL_VERIFICATION_TOKEN_EXPIRED` / `EMAIL_VERIFICATION_TOKEN_WRONG_APPLICATION` | 401 | Verification token unknown / consumed / past 24 h / cross-Application. The first three are also what `POST /api/v1/tenant/auth/verify-email` answers for an operator's confirmation link, with `EMAIL_VERIFICATION_STALE` when the link was sent to an address the account no longer uses. | Re-send the verification email. |
| `EMAIL_VERIFICATION_WRONG_ACCOUNT` | 403 | `POST /api/v1/tenant/auth/verify-email` with a confirmation token that belongs to a different operator account than the session. The token was not used up. | Sign in as the account the confirmation email was sent to, then open the link again. |
| `EMAIL_TEST_RECIPIENT_NOT_ALLOWED` | 403 | A built-in template test send (`POST …/email-templates/:eventKey/test-send`) to an address other than the calling operator's own, on an Application with no email provider of its own: the mail would leave through the deployment's shared transport. Nothing was sent. | Send the test to your own address, or connect the Application's own email provider (`PUT …/email-credentials`) to test with other addresses. |
| `OPERATOR_CONFIRMATION_EMAIL_UNAVAILABLE` | 409 | `POST /api/v1/tenant/auth/resend-verification` on a deployment that cannot send panel mail (no `PANEL_URL` with `RESEND_DEFAULT_API_KEY` and `RESEND_DEFAULT_FROM`). Nothing was sent. | Confirm another way: the `fix` lists what the deployment offers (a sign-in provider, the sign-in handoff). To send confirmation emails, set those three variables on the API. |
| `EMAIL_VERIFICATION_STALE` | 401 | Token was issued for a different email than is currently on the account. | Re-send verification for the current address. |
| `MAGIC_LINK_INVALID` / `MAGIC_LINK_USED` / `MAGIC_LINK_EXPIRED` / `MAGIC_LINK_WRONG_APPLICATION` | 401 | End-user magic-link token unknown / consumed / expired / cross-Application. | Request a new magic link. |
| `MAGIC_LINK_STALE` | 401 | Magic-link token issued for a different email than is currently on the account. | Request a new magic link. |
| `EMAIL_EVENT_UNKNOWN` | 404 | Tenant email-template route given an unknown event key. | Use one of the documented email event keys. |
| `EMAIL_FROM_NAME_INVALID` | 400 | `PATCH .../email-sender` or `PUT .../email-credentials` given a `fromName` over 120 characters, or containing a line break or other control character (which would start a new mail header). | Send a single-line display name, or `null` to clear it. |
| `EMAIL_REPLY_TO_INVALID` | 400 | `PATCH .../email-sender` given a `replyTo` that is not a single email address. | Send one address, or `null` to clear it. |
| `EMAIL_SUPPORT_EMAIL_INVALID` | 400 | `PATCH .../email-sender` given a `supportEmail` that is not a single email address. | Send one address, or `null` to clear it. |
| `AUTH_URL_INVALID` | 400 | A `resetUrl` / `verifyUrl` / `signInUrl` / `confirmUrl` / `inviteUrl` you passed isn't a parseable absolute URL, or has no `{token}` placeholder (see [Where emailed links go](auth.md#where-emailed-links-go)). (`signInUrl` is the magic-link destination; not to be confused with the React `<SignIn>` `magicLinkUrl` prop, which is a form action.) | Pass an absolute URL on an origin this Application has registered. |
| `AUTH_URL_NOT_ALLOWED` | 400 | The URL parsed but is either not `http(s)`, carries credentials (`https://user@host`, refused even on an allowed origin or portal page), or its origin is not one this Application declared. The allowed set is `authConfig.appUrl` plus `authConfig.redirectUrls`, by origin, plus, while the hosted portal is on, this Application's own portal pages: `<PUBLIC_PORTAL_URL>/<slug>/...` on the shared host (path-scoped: another app's slug, dot segments, encoded slashes, backslashes and empty segments are refused) and the whole origin of its **verified** custom portal domain. A freshly created Application with no portal has none of these, so the first `requestPasswordReset({ resetUrl })` of a new integration lands here. Checked before the address is looked up, so the answer is the same for a known and an unknown address. | Add the origin to the Application's redirect URLs (Panel → your product → Settings → Sign-in methods) or set its Product URL. The link is emailed carrying a live login token, so an unrecognised destination is refused rather than sent. |
| `EMAIL_VERIFICATION_URL_REQUIRED` | 409 | An auth-config update would require a verified email while this Application has no `appUrl`, no http(s) redirect URL, no hosted portal turned on (on a deployment that sets `PUBLIC_PORTAL_URL`) and the deployment sets no `DEFAULT_APP_URL`. No verification link could be built, so every new sign-up would be stranded. Also raised when such an update clears the last URL while verification is required, and when turning the hosted portal off would leave its verify-email page as the link nobody can reach. | Set the Product URL or an http(s) redirect URL (Panel → your product → Settings → Sign-in methods, or `appUrl` / `redirectUrls` in an auth-config update), or turn on the hosted portal so the link goes to its verify-email page, then require a verified email. To turn the portal off, set one of those URLs first. |
| `AUTH_EMAIL_RECIPIENT_CAPPED` | 429 | This address has been sent its share of auth email for the hour or the UTC day (`AUTH_EMAIL_RECIPIENT_HOURLY_CAP`, default 5; `AUTH_EMAIL_RECIPIENT_DAILY_CAP`, default 15), counted per mailbox per Application across every caller. Returned to a **secret key** on `/auth/forgot-password`, `/auth/magic-link/request` and `/auth/resend-verification`, to any caller on the signed-in `/auth/send-verification`, and to an operator sending a reset or a verification from the panel. Also to an operator on `/tenant/auth/resend-verification`. A publishable key on the first three gets the usual 200 body instead, so the limit says nothing about the address. A request that mails nobody (no account, nothing to verify) does not use up the address's allowance; a secret key is refused after the same number of those, counted on their own, so the 429 does not say whether the address has an account. Nothing was sent. | Wait `Retry-After` (also `error.retryAfterSeconds`). Links already in that inbox keep working until they expire. |

### Email: custom templates (`POST /api/v1/email/send` and the template routes)

A suppressed recipient is **not** an error: the send answers `202` with `status: "suppressed"`. A one-click unsubscribe suppresses `notification` mail only; built-in and `critical` mail still go to that address.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `EMAIL_TRANSPORT_NOT_CUSTOM` | 403 | Publish, send or test send on an Application that uses the shared pool or has no provider. Custom templates only go out through the Application's own Resend key or SMTP server, and never fall back to the pool. | Connect your own Resend or SMTP in Panel → your product → Settings → Email sending. |
| `EMAIL_TEMPLATE_NOT_FOUND` | 404 | No custom template with that key in this Application, or the pinned `version` does not exist (the message names the latest). | Check the key; omit `version` to send the latest. |
| `EMAIL_TEMPLATE_NOT_PUBLISHED` | 409 | The template has never been published. Drafts are never sent. | Publish it in the panel, then send again. |
| `EMAIL_SENDER_DOMAIN_MISMATCH` | 409 | The Application has no From address, or its domain changed since this version was published. | Set the From address, or review the template and publish it again. |
| `EMAIL_VARIABLES_INVALID` | 400 | A variable is undeclared, missing while required, too long, the wrong type, a `url` that is not https or not on the template's link domains, or a `date` that is not ISO 8601. `details.issues` lists every problem as `{ path, message }`. Also returned by the draft preview when a value passed in `variables` breaks the same rules (`required` aside). | Fix each listed variable. Nothing was sent. |
| `EMAIL_RECIPIENT_NOT_END_USER` | 403 | The Application has "Only send to customers" on and `to` is not one of its end users. | Send to an end user's address, or turn the setting off. |
| `EMAIL_RECIPIENT_NOT_FOUND` | 404 | `to: { endUserId }` names no end user of this Application, or one that was erased. The two read the same, so a send never reveals that an erased person existed. | Check the id. Nothing was sent. |
| `EMAIL_RECIPIENT_BANNED` | 409 | `to: { endUserId }` names a banned end user. | Stop the send, or unban them first. Nothing was sent. |
| `EMAIL_RECIPIENT_UNVERIFIED` | 409 | `to: { endUserId }` names an end user who has not verified their address. Sending by id never mails an address nobody proved they own. | Send once they verify (`email.verified` webhook), or send to the address with `to` as a string. Nothing was sent. |
| `EMAIL_TOPIC_UNKNOWN` | 400 | `PATCH /users/:id/email-preferences` named a topic no notification template of this Application was ever published with. | Use a topic that `GET /users/:id/email-preferences` lists. |
| `EMAIL_SEND_AT_INVALID` | 400 | `sendAt` on `POST /email/send` is not in the future, or is more than 30 days ahead. | Pass an ISO 8601 instant with an offset within the next 30 days, or leave it out to send now. |
| `EMAIL_SEND_NOT_SCHEDULED` | 409 | `DELETE /email/sends/:id` named a send that already fired, was canceled, or was never scheduled. | Read it with `GET /email/sends/:id`; only a scheduled send can be canceled. |
| `ACCOUNT_SELF_DELETION_DISABLED` | 403 | `DELETE /users/me` on an Application whose `authConfig.accountDeletion` is `off`, or `server_only` with a publishable key. | Erase the account as an operator, delete it from your backend with a secret key (`server_only`), or change Account deletion in the panel. |
| `ACCOUNT_HAS_ACTIVE_SUBSCRIPTION` | 409 | `DELETE /users/me` while the caller has a subscription still billing through a payment provider (live, not set to cancel). | Cancel it with `POST /billing/subscription/cancel`, then delete the account. |
| `EMAIL_SEND_NOT_FOUND` | 404 | `GET /email/sends/:id` or `?idempotencyKey=` matched no send of this Application, or the row is older than `LOG_RETENTION_DAYS`. | Use the `id` a send returned or the key it was sent with. |
| `EMAIL_RATE_LIMITED` | 429 | The workspace sent its daily allowance (`Tenant.limits.emailSendDailyCap`, else `EMAIL_SEND_DAILY_CAP`, default 1000 per UTC day) or this recipient's hourly allowance (`emailSendRecipientHourlyCap`, else `EMAIL_SEND_RECIPIENT_HOURLY_CAP`, default 10; `+tags` count as one address). Counted across every Application in the workspace. Carries `retryAfterSeconds`. | Wait for `Retry-After`. Nothing was sent, so the same idempotency key still works. |
| `EMAIL_IDEMPOTENCY_KEY_REUSED` | 409 | The idempotency key was already used for a send with a different template, recipient, version or variables. | Use a new key for a different email. |
| `EMAIL_SEND_IN_FLIGHT` | 409 | A send with this key started and has not finished. Carries `retryAfterSeconds`. | Retry with the same key after `Retry-After`. If it persists past a minute the first attempt was interrupted; check Email → Logs before sending with a new key. |
| `EMAIL_SEND_OUTCOME_UNKNOWN` | 409 | The first send with this idempotency key started more than five minutes ago and never recorded an outcome (the process stopped, or the log write failed), so it is not known whether the provider accepted it. `details.id` is the email log row, now `unknown`. | Check the recipient or your provider's log. If it was not delivered, send again with a new idempotency key. |
| `EMAIL_DELIVERY_FAILED` | 502 | The Application's own provider refused the message or timed out. `details.id` is the email log row. A repeat with the same idempotency key returns this same failure and sends nothing. | Fix the provider credentials or From address, then send with a new idempotency key. |
| `EMAIL_TEMPLATE_INVALID` | 400 | Publish found a problem in the draft: an undeclared variable, a non-`url` variable where it decides a link or image address's scheme or host (`href`, `src`, `srcset`, `background`, `action`, `formaction`, `poster`, `xlink:href`, CSS `url()`), or `url` variables with no link domains. `details.issues` lists them. | Fix the draft and publish again. |
| `EMAIL_TEMPLATE_KEY_TAKEN` | 409 | Create with a key the Application already uses. | Pick another key or edit the existing template. |
| `EMAIL_TEMPLATE_LIMIT_REACHED` | 409 | The Application already holds 200 custom templates. | Delete one you no longer send. |
| `EMAIL_ADDRESS_SUPPRESSED` | 409 | A test send to an address on the suppression list (also the built-in template test send). | Remove the address from Email → Suppressions, or test from another address. |

### Lists and contacts (`/api/v1/lists` and `/api/v1/tenant/applications/:id/lists`)

A publishable-key subscribe, or a secret-key subscribe that names the visitor in `X-Rekey-Client-Ip`, answers `202 {status:"received"}` whatever happened to the address, so none of the outcomes below that depend on who is already on a list reach a browser.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `LIST_NOT_FOUND` | 404 | No list with that id (operator routes) or key in this Application, or it is archived. On the public routes a secret key also gets `details.available`, the live keys; a publishable key gets the same code for a list whose Public capture is off or whose Application has no browser origins. | Use a key or id that exists. For a browser, turn on Public capture (it needs an origin in Access). |
| `LIST_KEY_TAKEN` | 409 | Create with a key the Application already uses, including an archived list's key. | Pick another key, or restore the archived list with `DELETE .../lists/:listId/archive`. |
| `CONTACT_LIST_QUOTA_EXCEEDED` | 403 | Creating or restoring a list would pass the workspace's `maxContactLists` (`Tenant.limits`). Archived lists do not count. | Archive a list you no longer use, or raise the limit (a super-admin on self-host; the plan on Rekey Cloud). |
| `LIST_CAPTURE_UNPROTECTED` | 409 | Turning on `publicCapture` for a list on an Application with no browser origins (`corsOrigins`). | Add the site that hosts the form in Panel → your product → Settings → Allowed origins & IPs, then turn Public capture on. |
| `CONTACT_CONSENT_REQUIRED` | 400 | Subscribe to a list whose lawful basis is `consent` without `consent: { granted: true, version }`. `details.currentVersion` is the version to send. | Show the list's consent text and send the version `GET /api/v1/lists/:key` returned. |
| `CONTACT_CONSENT_STALE` | 409 | The `consent.version` sent is not the list's current one: the text changed after the form loaded. `details.currentVersion`. | Re-fetch the list, show the new text, send its version. |
| `CONTACT_FIELDS_INVALID` | 400 | A field is unknown, missing while required, the wrong type, too long, not one of a select's options, or `fields` is over 8 KB. `details.issues` lists each as `{ path, message }`. | Fix each listed field. Nothing was stored. |
| `CONTACT_EMAIL_DOMAIN_NOT_ALLOWED` | 403 | The address is at a disposable email domain and the list blocks them (`blockDisposable`, on by default). | Use a permanent address, or turn `blockDisposable` off for the list. |
| `CONTACT_QUOTA_EXCEEDED` | 403 | A secret-key subscribe with no visitor address would add a new contact past the workspace's `maxContacts`. A publishable key, or a secret key naming the visitor, is never told: it gets its usual `202`, nothing is stored, and the operator sees an `app.contact_quota_reached` security event (at most one an hour). | Erase contacts you no longer need, or raise the limit. Existing contacts still join and leave lists. |
| `CONTACT_CURSOR_INVALID` | 400 | `GET /api/v1/lists/:key/members` got a `cursor` it did not issue. | Pass `nextCursor` from the previous page unchanged, or omit it to start over. |
| `LIST_MEMBER_NOT_FOUND` | 404 | An operator unsubscribe named a member id that is not on this list. | Take the `memberId` from `GET .../lists/:listId/members`. |
| `CONTACT_NOT_FOUND` | 404 | Erase named a contact id that is not in this Application. | Use `contactId` from a secret-key subscribe response, or `data.contact.id` from a `contact.*` webhook. |
| `CONTACTS_RATE_LIMITED` | 429 | A browser subscribe (publishable key, or secret key naming the visitor in `X-Rekey-Client-Ip`) over 5 a minute or 30 an hour from one address, 120 a minute on one list, or the workspace's `contactCaptureDailyCap`; or a secret key with no visitor address over 1200 a minute on one list. Carries `retryAfterSeconds`. | Wait for `Retry-After`. Nothing was stored. |

### App data (`/api/v1/data` and `/api/v1/tenant/applications/:id/app-data`)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `APP_DATA_DISABLED` | 403 | App data is off for the Application (the default). | An operator turns it on with `PUT .../app-data { "enabled": true }`. |
| `APP_DATA_COLLECTION_NOT_FOUND` | 404 | No collection with that key in the Application. | Check the key, or create the collection. |
| `APP_DATA_DOCUMENT_NOT_FOUND` | 404 | No document with that id that this caller may see. An end-user gets it for another owner's document too. | Use an id from a create or list made with the same credential. |
| `APP_DATA_ACCESS_DENIED` | 403 | An end-user token on a `server_only` collection, or an end-user writing to an application-owned collection. | Call from your server with a secret key and no user token. |
| `APP_DATA_ORGANIZATION_REQUIRED` | 403 | An organization-owned collection and a session with no active organization, or one the user no longer belongs to. | Switch the session to an organization, then use the new token. |
| `APP_DATA_OWNER_REQUIRED` | 400 | A secret key without a user token created a document in a user- or organization-owned collection without `ownerId`. | Send `ownerId`. |
| `APP_DATA_OWNER_NOT_ALLOWED` | 400 | An end-user sent `ownerId`, or a server sent one for an application-owned collection. | Leave `ownerId` out. |
| `APP_DATA_OWNER_NOT_FOUND` | 404 | `ownerId` is not an end-user (not erased) or organization of this Application. | Use an id from this Application. |
| `APP_DATA_DOCUMENT_INVALID` | 400 | `data` does not match the collection's JSON Schema. `details.issues` lists `{ path, message }`. | Fix each issue. Nothing was stored. |
| `APP_DATA_VALIDATION_TIMEOUT` | 422 | Checking `data` against the collection's JSON Schema took more than 50 ms and was stopped. Nothing was stored. | Send a smaller document, or simplify the schema: fewer `anyOf`/`oneOf` branches, no branching `$ref` chains, no `uniqueItems` on long arrays of objects. |
| `APP_DATA_DOCUMENT_TOO_LARGE` | 413 | `data` is over 64 KB as JSON. | Split it, or store large values elsewhere and keep a reference. |
| `APP_DATA_VERSION_CONFLICT` | 409 | A replace or versioned delete sent a `version` the document has moved past. `details.currentVersion`. | Read the document again, reapply the change, send the new version. |
| `APP_DATA_FILTER_INVALID` | 400 | A list `filter` that is not a JSON object of string, number or boolean values on the collection's `indexedFields`. | Filter only on indexed fields. |
| `APP_DATA_CURSOR_INVALID` | 400 | A list `cursor` this API did not issue. | Pass `nextCursor` back unchanged. |
| `APP_DATA_SCHEMA_INVALID` | 400 | A collection's JSON Schema does not compile, is over 32 KB or 32 levels, takes more than 500 ms to compile, uses `$id`, `pattern`, `patternProperties` or a `$ref` outside itself, has a root that is not `{ "type": "object" }`, or an indexed field is not a root property. | Fix the schema. |
| `APP_DATA_PRESET_SCOPE_MISMATCH` | 400 | `private` with an owner scope other than `user`, or `organization` with one other than `organization`. | Pick a matching pair. |
| `APP_DATA_COLLECTION_KEY_TAKEN` | 409 | The Application already has a collection with that key. | Choose another key. |
| `APP_DATA_COLLECTION_NOT_EMPTY` | 409 | Deleting a collection that holds documents. | Delete its documents first. |
| `APP_DATA_COLLECTION_QUOTA_EXCEEDED` | 403 | Creating a collection past `maxAppDataCollections` (`Tenant.limits`, per Application). | Delete one, or raise the limit. |
| `APP_DATA_DOCUMENT_QUOTA_EXCEEDED` | 403 | Creating a document past `maxAppDataDocuments` (`Tenant.limits`, per Application). Existing documents can still change. | Delete documents, or raise the limit. |

### MFA (end-user and operator)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `MFA_NOT_ENABLED` | 403 | MFA endpoints called but two-factor is not enabled for the Application. | Enable MFA in `authConfig` first. |
| `MFA_ENROLLMENT_REQUIRED` | 403 | The Application sets `authConfig.mfa: 'required'` and this user has no confirmed authenticator, so the session only answers the routes needed to enrol (`GET /auth/mfa/status`, `POST /auth/mfa/setup`, `POST /auth/mfa/setup-confirm`, `POST /auth/send-verification`), `GET /auth/me` and `GET /users/me` without `include`, and `POST /auth/sign-out-everywhere`. A passkey does not count. Operator impersonation sessions are never refused. | With the same session, `POST /auth/mfa/setup`, show the returned `otpauthUrl` and backup codes, then `POST /auth/mfa/setup-confirm` with a current code. If setup answers `EMAIL_NOT_VERIFIED`, confirm the address first. |
| `MFA_NOT_ENROLLED` | 409 | `POST /auth/mfa/backup-codes` on an account with no confirmed authenticator. | Turn on two-factor first (`/auth/mfa/setup`, then `/auth/mfa/setup-confirm`); setup returns the first backup codes. |
| `MFA_NOT_INITIATED` | 400 | `/mfa/setup-confirm` called before `/mfa/setup`. | Call setup first; confirm with the code from the authenticator. |
| `STEP_UP_REQUIRED` | 401 | A privileged self-service action was attempted without re-proving identity. End-user: enrolling a passkey (publishable callers only — secret-key callers are exempt). Operator: enrolling a passkey, and re-running `/tenant/auth/mfa/setup` or `/tenant/auth/mfa/disable` while MFA is enrolled. | Send `password` with the account password, or `code` with a current authenticator or unused backup code. **While an operator has MFA enrolled, the MFA routes accept only `code`** — the password is deliberately refused, since someone holding a stolen session and the password is who the second factor exists to stop. |
| `STEP_UP_UNAVAILABLE` | 400 | The account has neither a password nor enrolled MFA, so there is no second factor to confirm with. The access token is its only credential. Raised by passkey enrolment; deleting such an account takes an emailed code instead (`EMAIL_CODE_REQUIRED`). | Have the user set a password or enroll MFA first, then retry. |
| `MFA_CODE_INVALID` | 401 (sign-in verify, re-enrolling MFA from a browser, new backup codes) / 422 (setup-confirm) | TOTP or backup code didn't verify, or was not sent when re-running `/auth/mfa/setup` over a completed enrollment. `POST /auth/mfa/backup-codes` accepts only the authenticator's current code, never a backup code. | Prompt the user to retry; codes are time-based. |
| `MFA_CHALLENGE_INVALID` | 401 | MFA challenge token invalid, past its 5-minute lifetime, or issued before every session on the account was ended. | Restart sign-in to get a new challenge. |
| `MFA_CODE_REUSED` | 401 (sign-in verify, step-up, new backup codes) / 422 (setup-confirm) | The TOTP code matched, but it (or a later code) was already accepted for this user. Every TOTP code works once, including the one that confirmed enrolment. | Wait for the authenticator to show the next code (up to 30 seconds) and send that, or send an unused backup code at sign-in. Not counted toward the MFA lockout. |
| `MFA_BACKUP_CODE_USED` | 401 (sign-in verify) | The code is a backup code this account was issued and has already spent. Each backup code works once. Only sign-in verify names it; step-up and disable keep their usual refusal. | Send a different unused backup code, or the current authenticator code. Counted toward the MFA lockout like any wrong code. |
| `MFA_CHALLENGE_USED` | 401 | The MFA challenge token already completed a sign-in. Each token completes one. | Sign in again to get a new challenge token. |
| `MFA_CHALLENGE_WRONG_APPLICATION` | 401 | Challenge token issued under a different Application. | Fix the credential mix-up. |
| `MFA_TOO_MANY_ATTEMPTS` | 429 | MFA verification throttled after repeated failures. | Wait for `Retry-After`, then retry. |

### Passkeys / WebAuthn

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `WEBAUTHN_NOT_CONFIGURED` | 400 | The Application (or the panel) has no WebAuthn RP config — ceremonies can't run. | Configure `authConfig.webauthn` (or `PANEL_WEBAUTHN_RP_ORIGINS` for operators). |
| `WEBAUTHN_CHALLENGE_INVALID` | 401 | Challenge unknown, expired, already used, or for a different ceremony. | Restart the ceremony from `start…`. |
| `WEBAUTHN_ALREADY_REGISTERED` | 409 | This passkey credential is already registered (end-user). | Treat as success or prompt for a different authenticator. |
| `WEBAUTHN_AUTH_INVALID` | 400/401 | Authentication response malformed (400) or didn't verify (401). | Restart authentication. |
| `WEBAUTHN_REGISTRATION_FAILED` | 401 | Registration response didn't verify. | Restart registration. |
| `PASSKEY_ALREADY_REGISTERED` | 409 | Operator-side duplicate authenticator. | Same as above, operator panel flows. |
| `PASSKEY_AUTHENTICATION_FAILED` | 401 | Operator passkey authentication didn't verify. | Restart the ceremony. |
| `PASSKEY_REGISTRATION_FAILED` | 400 | Operator passkey registration didn't verify. | Restart the ceremony. |
| `PASSKEY_RESPONSE_INVALID` | 400 | Operator passkey response missing a credential id. | Send the full WebAuthn response object. |
| `PASSKEY_UNKNOWN` | 401 | No operator account matches that passkey. | Sign in another way and (re-)register the passkey. |
| `PASSKEY_NOT_FOUND` | 404 | Passkey id isn't registered to this account (delete). | List passkeys to get a valid id. |

### OAuth (social sign-in) & MCP

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `OAUTH_PROVIDER_UNKNOWN` | 404 | Provider name isn't one Rekey knows. | Use a supported provider slug. |
| `OAUTH_PROVIDER_NOT_CONFIGURED` | 400 | Application (or operator panel) has no client id/secret for this provider. | Configure the provider's credentials first. |
| `OAUTH_REDIRECT_URI_NOT_ALLOWED` | 400 | `redirectUri` on end-user OAuth `start` or `callback` is not this Application's hosted portal sign-in page, or the portal is off. | Leave `redirectUri` out to use the configured one; only the hosted portal passes it. |
| `OAUTH_PROVIDER_NOT_IN_PORTAL` | 400 | `redirectUri` names the hosted portal's sign-in page, but the operator has not turned on `hostedPortal` for this provider. | Register the portal page in the provider console, then turn on "Offer in the hosted portal" for the provider. |
| `OAUTH_NOT_CONFIGURED` | 503 | Operator OAuth redirect base not configured on the deployment. | Set the panel OAuth env config. |
| `OAUTH_NO_EMAIL` | 400 | Provider returned no email — can't create/sign in a user. | Ask the user to use a provider account with an email, or another method. |
| `OAUTH_EMAIL_NOT_VERIFIED` | 401 | Provider didn't verify the email — auto-linking to an existing account is refused. | User must verify the email at the provider, or sign in with the original method and link explicitly. |
| `OAUTH_IDENTITY_TAKEN` | 409 | This provider account is already linked to a different user. | Unlink it from the other account first. |
| `OAUTH_IDENTITY_WRONG_APPLICATION` | 401 | Provider account already linked under a different Application. | Fix the credential mix-up. |
| `OAUTH_UNLINK_WOULD_LOCK_OUT` | 409 | Unlinking would leave the account with no sign-in method. | Add a password or another provider before unlinking. |
| `INVALID_REDIRECT_URI` | 400 | MCP OAuth dynamic registration: `redirect_uris` empty, >20 entries, or a URI fails validation. | Register 1–20 valid redirect URIs. |
| `CLIENT_REGISTRATION_DISABLED` | 403 | `POST /oauth/register` on an Application with `authConfig.dynamicClientRegistration = false`, or on the **operator** MCP authorization server with `OPERATOR_MCP_DYNAMIC_REGISTRATION=disabled`. The endpoint exists and the deployment is real; the operator has closed registration, and `registration_endpoint` is absent from the discovery documents. | Ask the operator to register your redirect URIs and issue a `client_id`, or to re-open registration. |
| `MCP_NOT_FOUND` | 404 | No MCP server at this path — the Application is missing, or neither `mcpEnabled` nor (for the shared OAuth endpoints) `oidcEnabled` is set. | Check the Application slug in the MCP URL, and the toggle. |
| `OIDC_NOT_FOUND` | 404 | No OpenID Provider at this path (`/.well-known/openid-configuration`, `/oauth/userinfo`). The Application is missing or `oidcEnabled` is off. | Set `authConfig.oidcEnabled = true`, and check the slug. |
| `OPERATOR_MCP_UNAUTHORIZED` | 401 | Operator MCP called without a PAT (`rp_op_…`) or OAuth access token. | Pass a valid operator credential. |
| `OPERATOR_MCP_ADMIN_REQUIRED` | 403 | An operator MCP tool call that needs admin access, made with a token that has write access only: an admin tool (`update_auth_config`, the webhook endpoint tools, `change_member_role`, `mint_api_key`, `configure_billing_provider`, `cancel_subscription`, `create_refund`), or a capped tool used on an OWNER or ADMIN (see [mcp.md](mcp.md#what-write-access-cannot-do)). Returned inside the tool result with `isError: true`, like every tool error. | Connect the client through the operator MCP OAuth flow and approve admin access on the consent page. A personal access token never carries admin access, so use OAuth or the panel. |
| `MCP_GRANT_INVALID` | 400 | Operator-MCP consent POST (`/oauth/grant`) body didn't parse. | Send the OAuth params the authorize redirect carried, plus `tenant_id` and `approve`. |
| `MCP_GRANT_INVALID_CLIENT` | 400 | Consent named an unknown `client_id`, or a `redirect_uri` that client never registered. Deliberately not a redirect — we don't bounce to an unvalidated URI. | The client must complete RFC 7591 registration first. |
| `MCP_GRANT_PKCE_REQUIRED` | 400 | `code_challenge_method` wasn't `S256`. | Use PKCE with S256; `plain` is not accepted. |
| `TENANT_MEMBERSHIP_REQUIRED` | 403 | Operator-MCP consent chose a workspace the signed-in operator doesn't belong to. | Pick a workspace from your memberships. |
| `OAUTH_CLIENT_NOT_FOUND` | 404 | Operator-facing OAuth-client management named a client id this Application doesn't have. | List the registered clients to get a current id. |
| `OAUTH_TOKEN_EXCHANGE_FAILED` | 502 | The upstream identity provider refused the authorization-code exchange. The provider's own `error` code is forwarded in the message; its free-text `error_description` deliberately is not. | `invalid_grant` means the code was already used, expired, or was issued for a different client or redirect URI — start the sign-in again. Otherwise check client id, redirect URI and issuer against what the provider expects. |
| `OAUTH_ID_TOKEN_INVALID` | 502 | The OIDC issuer described an identity in a way that does not bind it to this exchange: an ID token with no `sub`, an `iss` that is not the configured issuer, an `aud` without this client id, an `azp` naming another party when the token has several audiences, or an `exp` in the past (a minute of clock skew is allowed). Also raised when a userinfo response carries no `sub`. Refused rather than used, because an empty subject would fold every user of the provider onto one account. | Check the issuer URL and client id configured for the provider against what the identity provider issues. |
| `OAUTH_TOKEN_EXCHANGE_DISABLED` | 403 | `POST /auth/oauth/:provider/token-exchange` on a provider with no `tokenExchangeAudiences`, or one that cannot check access tokens (anything but `oidc`). Nothing is sent to the issuer. | Set `tokenExchangeAudiences` on the provider's OAuth config. See [oauth-token-exchange.md](oauth-token-exchange.md). |
| `OAUTH_TOKEN_EXCHANGE_UNSUPPORTED` | 400 | The issuer's discovery document advertises no `userinfo_endpoint`, so an access token cannot be checked. | Use the authorization code flow, or have the issuer advertise UserInfo. |
| `OAUTH_ACCESS_TOKEN_REJECTED` | 401 | The issuer's UserInfo endpoint answered 401 or 403 for the access token: expired, revoked, or not an access token. | Sign in with the identity provider again and exchange the new token. |
| `OAUTH_ACCESS_TOKEN_AUDIENCE` | 401 | The issuer accepted the access token, but its answer names no party listed in `tokenExchangeAudiences` (`azp`, `client_id` or `aud`), or names none at all. | Have the issuer state who the token was issued to, and list that value. |
| `OAUTH_ACCESS_TOKEN_REUSED` | 401 | The access token was already exchanged once. | Obtain a new token from the identity provider. |
| `OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY` | 401 | The end-user holding this verified email is already linked to a different account at the same provider, so this one is not auto-linked to it. | Sign in with the linked provider account, or have an operator erase the old end-user. |
| `OAUTH_USERINFO_FAILED` | 502 | The issuer's UserInfo endpoint answered something other than success or a refusal. | Retry; check the issuer is reachable from the deployment. |
| `INVALID_GRANT_REQUEST` | 400 | Operator-MCP OAuth: unknown `client_id`, or a `redirect_uri` not registered for it. From `POST /oauth/authorize/grant` also a scope nothing can grant, or a bad `organization_id`. When the client and `redirect_uri` were valid, `details` carries `oauth_error` and the registered `redirect_uri`. | Register the client and its exact redirect URI at `POST /oauth/register`. A hosted authorize page redirects the browser only when `details` is present, with `error=<oauth_error>` and the original `state`; without it, show the error on your own page. |
| `SESSION_HANDOFF_FORBIDDEN` | 403 | A publishable key tried to hand off a session. Publishable keys ship in browsers, so this is refused by key kind, not by scope. Also a publishable key on `POST /api/v1/mcp/:slug/oauth/authorize/preview`, `/grant` or `/deny` without the deployment's `X-Rekey-Caller-Secret`: only the hosted portal's server may answer an authorization request with one. | Call it from your server with the Application secret key. |
| `AUTHORIZATION_REQUEST_UNKNOWN` | 400 | The hosted portal named an authorization request (`request_id`) that has expired (they live 15 minutes), was already answered, belongs to another Application, or names a redirect URI its client no longer has registered. | Start again from the app that asked: it sends the browser back to `/oauth/authorize`, which issues a new request. |
| `AUTHORIZATION_NEEDS_DEVICE_SESSION` | 403 | A hosted-portal session asked to preview or grant an authorization request on an Application that binds sign-in to a device (`deviceBinding: 'required'`). The portal's session holds no device, so it cannot approve another app. `details.client_name` is the client's own name. | End user: sign in from the application itself. Operator: set `authConfig.hostedAuthorizeUrl` to your own page, backed by your server. See [oidc-provider.md](oidc-provider.md). |
| `OIDC_ASSERTION_INVALID` | 401 | An operator ID-Token assertion (one-click handoff) failed validation, or was replayed. These are single-use and short-lived. | Start the sign-in again from the site that sent the operator here. |
| `OIDC_ASSERTION_NOT_CONFIGURED` | 404 | This deployment doesn't accept ID-Token assertions. | Set `OPERATOR_OIDC_ISSUER` and `OPERATOR_OIDC_CLIENT_ID` to opt in. |

### Billing — checkout, providers, credentials

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `BILLING_DISABLED` | 403 | Billing endpoints called but billing isn't enabled for the Application. | Enable billing in the panel. |
| `CHECKOUT_RETURN_URL_INVALID` | 400 | Checkout's `successUrl` or `cancelUrl` parsed but is not `http(s)` (`javascript:`, `data:`, …). Nothing was created. | Pass an absolute https URL on an origin the Application registered. |
| `CHECKOUT_RATE_LIMITED` | 429 | Too many checkouts started: 10 an hour or 30 a day by this end-user, `CHECKOUT_LIMIT_PER_IP_HOUR` (default 20) from this client address, or `CHECKOUT_LIMIT_PER_APP_HOUR` (default 1000) for the Application. Applies to every provider and both checkout pages. A checkout that failed does not count. | Retry after the time the `fix` names; finish or abandon an open checkout instead of starting new ones. |
| `CHECKOUT_EMBEDDED_NOT_READY` | 409 | The Application has the Rekey checkout page on for this checkout's payment mode, its failure behaviour is "refuse", and a readiness check failed. Nothing was created at the provider and nothing was reserved. | `details.check` names the failed check. The operator sees its message and repair in Panel → your product → Settings → Billing setup → Checkout page and in the `app.checkout_embedded_refused` security event; the buyer is not shown them. |
| `CHECKOUT_EMBEDDED_FELL_BACK` | warning, 200 | Not an error: a `warnings[]` entry. The Rekey checkout page is on, a readiness check failed, and `url` is the provider's page instead. `check` names the check. | Follow the `fix`. The Checkout page tab under Panel → your product → Settings → Billing setup lists every check. |
| `CHECKOUT_READINESS_FAILED` | 409 | Switching a payment mode to the Rekey checkout page while one of its readiness checks FAILs. `details.checks` lists all of them. | Fix each FAIL (each carries its own `fix`), then switch again. Switching back to the provider's page is never refused. |
| `CHECKOUT_SESSION_NOT_FOUND` | 404 | No Rekey checkout page exists for this token (unknown, malformed, or the Application is disabled). | Start the checkout again from the app. |
| `CHECKOUT_SESSION_COMPLETE` / `CHECKOUT_SESSION_EXPIRED` | 409 | The checkout page's session is already paid, or can no longer be paid (24 hours passed, or it was replaced). | Return to the app. |
| `CHECKOUT_MODE_MISMATCH` | 409 | The checkout was started on sandbox credentials and the provider's credentials are now live, or the reverse. The session is expired and stays refused. | Start the checkout again so it runs on the current credentials. |
| `CHECKOUT_CONFIRMATION_REFUSED` | 409 | The checkout page reported an approval the provider does not confirm for this checkout. PayPal: another subscription or order, a subscription id on a one-time checkout or the reverse, another plan, buyer, amount or currency, or not approved yet. Razorpay: the handler's signature does not verify with the key secret, it names another subscription or order or the wrong kind of id, Razorpay's record of the payment is for another order, amount or currency, or Rekey could not read the Application's Razorpay credentials. Stripe: another Checkout Session, Application, buyer, plan or amount, or the session is not `complete` yet. Nothing was activated or captured. | PayPal, when it is only not approved yet: approve again with the PayPal button on the page, or continue on PayPal; otherwise return to the app and start the checkout again. Razorpay: do not pay again; a payment Razorpay took completes from its webhook within a few minutes, or Razorpay refunds it. Stripe, when it is only not complete yet: pay again with the form on the page, or continue on Stripe. |
| `CHECKOUT_PAYMENT_IN_PROGRESS` | 409 | This buyer's earlier subscription checkout for the same plan was approved at PayPal or Razorpay, or completed at Stripe (including a bank debit still settling), and is waiting for the provider's webhook. A second checkout would create a second subscription. | Wait a few minutes for the subscription to activate (`GET /billing/subscription`); do not start another checkout. |
| `CHECKOUT_PAYMENT_STATUS_UNAVAILABLE` | 503 | PayPal, Razorpay or Stripe could not be asked whether an earlier open subscription checkout for this plan was paid, so a new one was not started. | Retry in a minute. |
| `CHECKOUT_CONFIRMATION_LIMIT` | 409 | Five approvals for this checkout were refused (another subscription or order id, the wrong kind of id, another plan or buyer, another amount or currency, or for Razorpay a signature that does not verify), so it takes no more. Not-yet-approved answers, checks Rekey could not run because the Application's credentials cannot be read, and Stripe refusals from the page-load return path do not count. | Start the checkout again from the app. |
| `CHECKOUT_EMBEDDED_UNSUPPORTED` | 400 | The Rekey checkout page was asked for a flow the provider cannot take there. | Use the provider's page for that purchase (`mode: 'redirect'`). |
| `CHECKOUT_FALLBACK_UNAVAILABLE` | 409 | The checkout page asked for the provider's own page for this order and none was recorded, or Stripe could not open one, or a Stripe checkout expires in under half an hour. | Try again in a moment, or start the checkout again from the app. |
| `CHECKOUT_RETURN_URL_UNREGISTERED` | warning, 200 | Not an error: a `warnings[]` entry on a checkout that went through. `successUrl` or `cancelUrl` is on an origin the Application has not registered (App URL, redirect URLs, or its hosted portal). The next minor release refuses this with 400 `CHECKOUT_RETURN_URL_NOT_ALLOWED`. | Add the origin to the Application's redirect URLs (Panel → your product → Settings → Sign-in methods) or set it as the Product URL. See [billing.md](billing.md#where-checkout-sends-the-buyer-afterwards). |
| `BILLING_ORGANIZATION_REQUIRED` | 400 | The Application bills per organization (`billingSubject: 'org'`) but checkout had no `organizationId`. Also an external billing `subscription.activated` for a new subscription id (or one naming a different plan or subscriber) with no `subscriber.organizationId`: recorded on the receipt, left unprocessed and answered `500`, so the sender retries. A renewal under the subscription id Rekey already holds keeps that row's organization and need not name it. | Pass the active org's id to `createCheckout`; read `billingConfig.billingSubject` from `applications.me()`. For an external event, re-send it under the same `eventId` with `subscriber.organizationId`. |
| `PROVIDER_CANCEL_FAILED` | 502 | Deleting an end-user was refused because the payment provider would not cancel their still-active subscription. The user was NOT deleted. | Cancel it in the provider dashboard, or fix the stored credentials, then retry. To satisfy an erasure request without waiting on the provider, use the erase endpoint — it tombstones the user and does not block. |
| `BILLING_REQUIRED_PLAN_NOT_HELD` | 409 | Checkout, or `POST /billing/subscribe` for a free plan, naming a plan whose `requiresPlan` the buyer does not currently hold. Holding means a purchase of that plan for the same subject (the organization when the checkout names one, else the buyer alone) that is ACTIVE, TRIALING or PAST_DUE and not canceled or expired, nor a plan given for a set time that has run out; a paid one-time purchase holds, and a refund alone does not end it. Refused before the provider is called and before any row is written. `details` carries `planSlug` and `requiredPlan` (`slug`, `name`). | Buy `details.requiredPlan.slug` first, then retry once that purchase is paid. A pricing page can read `requiresPlan` from `GET /api/v1/billing/plans` to hide or disable the plan until then. |
| `BILLING_PROVIDER_SWITCH_BLOCKED` | 409 | Checkout named a `provider` other than the one this buyer is bound to, anywhere in the Application. A subscription cannot move between processors, so this would create a second one and bill twice. One-off purchases (credit packs, perpetual licences) neither trigger this nor cause it. Only raised when the bound provider is still enabled; when it is not, `BILLING_BOUND_PROVIDER_UNAVAILABLE` is raised instead, whether or not the caller named one. | Check out through the bound provider, which is `provider` on the active subscription, or cancel that subscription, let it terminate, and start a new one elsewhere. A checkout that names no `provider` is pinned to the bound one instead of refused. When the binder is a PENDING checkout rather than a paid subscription the message says so and there is nothing to cancel: finish it, or let it expire. |
| `BILLING_SUBSCRIPTION_PAUSED` | 409 | Checkout of a plan whose subscription for this buyer is paused at the provider (`status = PENDING` with a `providerSubId`, as a paused Stripe or Dodo Payments subscription is). A new checkout would start a second provider subscription beside it, and both would bill once the paused one resumes. A completion that arrives for such a row anyway is not applied over it, and an operator grant of the plan is refused with this code too. `details.subscriptionId` names the paused subscription; `GET /api/v1/billing/subscriptions` lists it after the live ones. | Resume the paused subscription at the provider, or cancel it with `POST /api/v1/billing/subscription/cancel` and `subscriptionId` set to `details.subscriptionId` (this cancels it at the provider too, and the portal shows a Cancel button for it), then check out again. |
| `BILLING_SUBSCRIPTION_SUBJECT_CONFLICT` | 409 | Checkout, or an operator or free-tier grant: the buyer already holds a live subscription to this plan billed to a different subject — their personal account when the checkout names an organization, or another organization. A subscription to one plan is stored once per buyer, so this checkout or grant would MOVE the existing one rather than start a second: the current holder would lose the entitlement while the provider kept charging for it. An external billing `subscription.activated` hitting the same conflict is not answered with this status: it is acknowledged, recorded on the receipt as `BILLING_SUBSCRIPTION_SUBJECT_CONFLICT`, and applies nothing. | Cancel the existing subscription and let it terminate before starting one for a different billing subject, or bill the two subjects on separate plans. `GET /billing/subscription` (with `organizationId` for an org's) says which subject holds it. |
| `BILLING_FREE_TIER_ALREADY_CLAIMED` | 409 | `POST /billing/subscribe` for a free plan that grants credits or a licence, naming a beneficiary other than the one this end-user already claimed it for. Such a plan is claimable once per person across their personal account and every organization they administer, and the claim survives cancellation. Reactivating for the beneficiary that holds the claim is allowed and issues nothing new. Free plans with only FEATURE or USAGE entitlements are not limited. | An operator can grant the plan to the other beneficiary (`POST /api/v1/tenant/applications/:id/end-users/:euid/subscriptions` with `organizationId`), or the buyer can purchase a plan for it through checkout. |
| `BILLING_BOUND_PROVIDER_UNAVAILABLE` | 409 | The buyer is bound to a provider that is no longer configured or enabled for the Application, so no checkout can be issued for them. Answered before the caller's own `provider` is judged, because it does not depend on what they asked for. Distinct from `BILLING_PROVIDER_NOT_AVAILABLE`, which is about a provider the CALLER named. Also returned where an Application has NO enabled providers at all and the buyer is bound to one of them; that case previously answered 400 `BILLING_CREDENTIALS_NOT_CONFIGURED`, which named a provider unrelated to this buyer. | Depends on which state it is, and the message says which. DISABLED: re-enable that provider, or cancel the subscription there, let it terminate, and buy again through an enabled one. DELETED: re-add the credentials, which restores both cancellation and checkout because a re-added credential is enabled unless you say otherwise. While they are deleted, any buyer whose row carries a `providerSubId` (a paid subscription or a trial alike) can neither buy nor cancel, because cancellation dials the processor; cancelling in the processor's own dashboard leaves the subscription live in Rekey. Three binder states get three wordings on both this and `BILLING_PROVIDER_SWITCH_BLOCKED`: a paid subscription, a trial (which has not paid, though it is cancellable while the credentials exist), and an unfinished checkout. The last is identified by `status = PENDING` AND `providerSubId = null`, not by status alone: Stripe's `paused` and every unrecognised status also map to PENDING while keeping the id, and those rows are paid and cancellable. A genuine unfinished checkout has nothing provider-side to dial, so it stays cancellable whatever the credentials say, and its text says no completed payment has been RECORDED rather than that nothing was charged, because PENDING means no completion has been applied, which a lost webhook also produces. Note that completions do not consult `enabled`, so a checkout opened at a provider that is later DISABLED still completes; only DELETED credentials refuse it. |
| `BILLING_PROVIDER_NOT_AVAILABLE` | 400 | Checkout requested a provider that isn't enabled for this Application. | Omit `provider` (geo router picks) or use one from `billing.getProviders()`. |
| `BILLING_PROVIDER_CURRENCY_UNSUPPORTED` | 400 | Checkout named a provider whose account is not set up to charge the plan's currency (Panel → your product → Settings → Billing setup → Providers → Edit → Currencies this account can charge). Naming the provider routing would pick for the buyer's country anyway is not treated as a choice and is routed by currency instead. | Omit `provider`, or add the currency to that provider's list. |
| `BILLING_PROVIDER_CURRENCY_NOT_OFFERED` | 400 | Saving a provider's currencies (PUT or PATCH `/tenant/applications/:id/billing-credentials/:provider`, the MCP provider tool) with a code the provider cannot charge at all, such as INR on PayPal. The message names the codes and the provider. Nothing is saved. | Remove the named codes from `currencies` and save again. `GET /tenant/applications/:id/billing/providers` lists what each provider can charge in `supportedCurrencies`. |
| `BILLING_REPORTING_CURRENCY_INVALID` | 400 | `PUT /tenant/applications/:id/billing/reporting-currency` named a code that is not a currency a plan can be priced in: unknown to ISO 4217, not money (such as XAU), withdrawn, or three-decimal (such as KWD). The message says which. Nothing is saved and no billing event is written. | Send `reportingCurrency` as the three-letter code of a sellable currency, such as USD, EUR or INR. |
| `BILLING_LOG_PERIOD_INVALID` | 400 | `GET /tenant/applications/:id/billing/reconciliation` or `GET /tenant/applications/:id/billing/price-fallbacks` was asked for a period that ends before it starts, or that covers more than 31 days. | Send `from` earlier than `to`, at most 31 days apart, both ISO 8601, or omit both for the last 7 days. Cover a longer span one month at a time. |
| `BILLING_BOUND_PROVIDER_CURRENCY_UNSUPPORTED` | 409 | The buyer already has a subscription or an unfinished checkout at a provider that cannot charge this plan's currency. | The buyer contacts support. The operator adds the currency to that provider's list, or offers the plan in a currency it charges. |
| `BILLING_NO_PROVIDER_FOR_CURRENCY` | 400 | Checkout, or a coupon quote: no enabled provider this checkout can use lists the currency to charge, and there is nothing to fall back to. Either the plan's default price cannot be charged, or your server named a `currency` and the rule for it is `refuse`: the request passed `onUnavailableCurrency: 'refuse'`, or passed nothing and the Application's `billingConfig.onUnavailableCurrency` is `refuse`. A price selected by the buyer's country, or a named `currency` under the `fallback` rule, does not raise this: the checkout charges the default price and says so in `priceFallback`. A plan whose default price cannot be charged also shows the `PLAN_CURRENCY_UNSUPPORTED` blocker in the panel. | Add the currency to a provider that can charge it (Panel → your product → Settings → Billing setup → Providers), or price the plan in a currency a provider can charge. To charge the default price instead when a named currency cannot be charged, pass `onUnavailableCurrency: 'fallback'` on the request, or set the Application's default back to `fallback`: `PATCH /api/v1/tenant/applications/:id/billing-config` with `{ "onUnavailableCurrency": "fallback" }`. |
| `BILLING_SUBSCRIPTION_CURRENCY_KEPT` | 409 | An operator grant named a `currency` other than the one the subscriber's live subscription to that plan is in. A grant does not change the currency of a live subscription. | Omit `currency` to confirm the subscription as it stands, or cancel it and grant again in the new currency. |
| `BILLING_SUBSCRIPTION_PRICE_UNSETTLED` | 409 | An operator grant named a `currency` for a live subscription that a checkout opened and that has no price recorded. No currency is on record for it, so the grant can neither confirm the one named nor change to it. | Omit `currency` to confirm the subscription as it stands, or cancel it and grant again with the `currency` you want. |
| `BILLING_CREDENTIALS_MODE_CONTRADICTED` | 400 | The submitted `mode` disagrees with what the credential itself says (e.g. an `sk_live_…` key sent as `mode: test`). The key decides — the provider SDK authenticates with the key, not with our label. | Send the credentials for the mode you meant, or omit `mode` and let it be read from the key. |
| `BILLING_CREDENTIALS_NOT_CONFIGURED` | 400/404/503 | No credentials for the provider. **400** on checkout and on webhook auto-registration; **404** when an operator route addresses credentials that were never stored (e.g. setting the mode on them); **503** when a provider webhook arrives for an Application with no BYO credentials / webhook secret. There is no stub fallback in any environment. | Set the provider credentials + webhook secret in the panel. |
| `BILLING_CREDENTIALS_INVALID` | 400 | Submitted credentials fail shape validation (wrong fields for the provider). | Match the documented per-provider body shape. |
| `BILLING_CREDENTIALS_DECRYPT_FAILED` | 500 | Stored credentials can't be decrypted (e.g. `ENCRYPTION_KEY` changed). | Re-save the credentials; keep `ENCRYPTION_KEY` stable. |
| `BILLING_CREDENTIALS_PROVIDER_MISMATCH` / `BILLING_CREDENTIALS_SHAPE_INVALID` | 500 | Stored credentials are internally inconsistent. | Re-save the provider credentials. |
| `BILLING_WEBHOOK_AUTOCONFIG_UNSUPPORTED` | 400 | Automatic webhook registration isn't supported for this provider. | Create the webhook in the provider dashboard and paste the secret. |
| `BILLING_WEBHOOK_BASE_NOT_PUBLIC` | 400 | Webhook auto-config needs a public base URL but the deployment's base is private/localhost. | Use a public URL (or a tunnel in dev). |
| `BILLING_WEBHOOK_REGISTRATION_FAILED` | 502 | The provider's API rejected webhook registration. | Read the message; fix credentials/permissions at the provider, retry. |
| `BILLING_PROVIDER_ERROR` | 502 | A call to the payment provider's API failed: checkout, plan registration, or subscription cancellation. Most often the stored credentials are wrong or for the other mode (live keys with `mode=test`). **Branch on this** for "the provider, not the caller, is at fault": before 2.0.0-rc.3 these surfaced as `500 INTERNAL_ERROR` or as the provider's own `401` relabelled `BAD_REQUEST`, so there was no billing-specific code to switch on. | Operator responses carry the provider's own message; end-user responses deliberately do not (it can contain credential fragments); those are in the server log against the `requestId`. Re-check the Application's billing credentials + mode, then retry. On plan creation the plan already exists, inactive with registration FAILED: `details` carries `planId`, `planSlug` and `registrationStatus`, and the retry is `POST /api/v1/tenant/applications/:id/plans/:slug/register`, not a second create (which answers `PLAN_SLUG_TAKEN`). |
| `BILLING_PROVIDER_UNKNOWN` | 400 | A provider name that isn't in the module registry at all (distinct from `BILLING_PROVIDER_NOT_AVAILABLE`, which is a real provider this Application hasn't enabled). | Use a registered provider name. |
| `BILLING_PROVIDER_INBOUND_ONLY` | 400 | An outbound call (checkout, plan registration) reached the external billing provider, which only receives events. The router never picks it, so this means a caller named it explicitly, a row bound to it was asked to do something only a hosted provider can, or it is the only enabled provider and a checkout or `GET /billing/trial-eligibility` needed a hosted one. From trial eligibility the message says no trial can be started through Rekey, since that is the question asked. | Do it in your billing system, which then posts the resulting event (a trial it runs arrives as `subscription.activated` with `trialEndsAt`). For self-serve checkout or trials, connect a hosted provider. |
| `SUBSCRIPTION_MANAGED_EXTERNALLY` | 409 | A cancel through Rekey (portal, operator, MCP) for a subscription an external billing system created. Rekey cannot stop the money there, and cancelling only the entitlement would leave the buyer paying for nothing. | Cancel in the billing system that sold it; it posts `subscription.canceled` and Rekey mirrors the change. |
| `BILLING_DISCOUNT_UNSUPPORTED` | 400 | Checkout carried a `couponCode`, but the provider it routed to cannot apply a discount on that flow (PayPal and Razorpay: recurring subscriptions). Nothing is charged and nothing is redeemed. The `message` is written for a buyer and names no provider; `details` carries `provider` and `flow`. | Retry without the coupon, or pass an explicit `provider` that supports it — see `capabilities.discounts` in `GET /billing/providers`. |
| `SUBSCRIPTION_NOT_FOUND` | 404 | Subscription id unknown in this Application/workspace. | List subscriptions to get a valid id. |
| `SUBSCRIPTION_CHECKOUT_UNFINISHED` | 409 | `POST /billing/subscription/cancel` named, by `subscriptionId`, a checkout that was never completed (PENDING with no provider subscription). It bills nothing and grants nothing. | Leave it; a new checkout for the same plan reuses it. `GET /billing/subscriptions` lists what can be cancelled. |
| `SUBSCRIPTION_NOT_CANCELABLE` | 409 | `POST /billing/subscription/cancel` reached a one-time purchase: a credit pack or a perpetual licence. It was paid once and never renews, so there is nothing to stop. | Leave it. To end a recurring plan, pass its `subscriptionId` from `GET /billing/subscriptions`. |
| `BILLING_CHECKOUT_RACE` | 409 | Two checkouts for the same account raced and another one bound the subscription to a provider first. Serialised deliberately so concurrent checkouts cannot reach two processors. | Retry. The retry is sent to the same provider as the checkout that won. |
| `BILLING_ORGANIZATION_NOT_ACCEPTED` | 400 | Checkout named an organization, but this Application bills individual users (`billingSubject: user`). | Drop the organization from the call, or switch the Application to organization billing. |
| `BILLING_PROVIDER_REFUSED` | 502 | The provider rejected the operation. The provider's own error name is forwarded when it sends one. | `INSTRUMENT_DECLINED` means the customer's payment method was declined and they should use another. Otherwise check the Application's billing credentials and retry; the full provider response is in the server log. |
| `BILLING_TRIAL_NOT_APPLICABLE` | 400 | The plan carries a trial but the purchase is one-off, so there is no subscription for the trial to convert into. | Remove the trial from the plan, or make it a subscription plan. |
| `BILLING_TRIAL_UNSUPPORTED` | 400 | The plan offers a free trial and the routed provider cannot start a subscription in one. | Route the plan to a provider that supports trials, or remove the trial. |
| `BILLING_SUBJECT_CHANGE_BLOCKED` | 409 | Switching an Application between user-billing and organization-billing while live subscriptions exist on the current subject. Blocked because the change would strand them. | Cancel or migrate the named subscriptions first, then change the subject. |
| `TEBEX_BUYER_ADDRESS_REQUIRED` | 400 | Tebex requires the buyer's IP address on a basket a server creates, and Rekey has no address it can vouch for as the buyer's: a secret-key call that declared none, or a browser request through a proxy Rekey cannot identify. Nothing was charged. | A checkout started with a secret key declares the buyer's address: `rekey.with({ clientIp }).billing.createCheckout(...)`, or the `X-Rekey-Client-Ip` header. From a browser behind a proxy, set `API_PROXY_SECRET` and `API_PROXY_HOPS` so the API can read the buyer's address (see [rate-limits.md](rate-limits.md)). |
| `TEBEX_CURRENCY_NOT_STORE_CURRENCY` | 400 | The checkout is priced in a currency the Tebex store does not charge in. A Tebex store has one currency. | Give the plan a price in the store's currency, or tick only that currency for Tebex under Providers so other currencies route elsewhere. |
| `TEBEX_CHECKOUT_API_REFUSED` | 502 | Tebex answered 401 or 403 to a caller-priced basket. Caller-priced packages use the Tebex Checkout API, which Tebex enables per store only after approval from a Tebex account manager. | Ask Tebex for Checkout API approval, or check the project id and private key. A one-time plan can instead be mapped to an existing package with `metadata.tebex.packageId`. |
| `TEBEX_MAPPED_SUBSCRIPTION_UNSUPPORTED` | 400 | The plan is a subscription mapped to a Tebex package, and Tebex's Headless API does not report a package's renewal period, so Rekey cannot check it against the plan. | Remove `metadata.tebex.packageId` so the plan is sent with its own price and period (needs Checkout API approval), or sell it through another provider. |
| `TEBEX_PACKAGE_MISMATCH` | 409 | The Tebex package a one-time plan is mapped to is not a single purchase at the plan's price and currency. Nothing was charged. | Make the package match the plan in the Tebex panel, or change the plan's price. |
| `TEBEX_STORE_REQUIRES_USERNAME` | 400 | The Tebex store identifies buyers by a game or Overwolf username, which a Headless basket for a mapped package must carry and Rekey does not hold. | Remove `metadata.tebex.packageId` from the plan so it is sold through the Checkout API, which takes no username (needs Tebex approval), or use a store that does not identify buyers by username. |
| `TEBEX_NO_RECURRING_PAYMENT` | 409 | The subscription has no Tebex recurring payment reference to cancel. | Nothing is billing at Tebex for it; cancel it in Rekey only. |
| `TEBEX_PARTIAL_REFUND_UNSUPPORTED` | 400 | Tebex refunds a payment in full only; the amount asked for is not the whole payment. | Leave the amount out, or enter the full amount. |
| `TEBEX_PAYMENT_NOT_REFUNDABLE` | 409 | Tebex refuses to refund a payment whose status is not Complete (already refunded, disputed or pending). | Check the payment in the Tebex panel. |
| `DODO_TAX_CATEGORY_INVALID` | 400 | The plan's `metadata.dodo.taxCategory` is not one of Dodo's tax categories, so its price cannot be registered. Nothing was charged. | Set it to `digital_products`, `saas`, `e_book`, `edtech` or `live_tutoring`, or remove it. |
| `DODO_NO_SUBSCRIPTION` | 409 | The subscription has no Dodo Payments subscription id to cancel. | Nothing is billing at Dodo for it; cancel it in Rekey only. |
| `DODO_PARTIAL_REFUND_UNSUPPORTED` | 409 | A partial Dodo refund names one product of the payment, and this payment does not name exactly one. Rekey reads the payment from Dodo, then refuses before asking for a refund. | Refund the whole payment, or make the partial refund in the Dodo dashboard. |
| `SUBSCRIPTION_PERIOD_END_IN_PAST` | 400 | An operator-granted subscription was given a period end earlier than now. | Pass a future end date, or omit it for an open-ended grant. |

### Billing — refunds & unapplied payments

An **unapplied payment** is money that arrived without Rekey being able to attribute it to a subscription. Each one is a case an operator resolves: refund it, or extend the payer's subscription.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `UNAPPLIED_PAYMENT_NOT_FOUND` | 404 | No unapplied payment with that id in this Application. | Reload the list. The id may belong to another Application, or the case may have been removed with its payment. |
| `UNAPPLIED_PAYMENT_ALREADY_RESOLVED` | 409 | The case was already resolved. Refused rather than repeated, because resolving twice would refund or grant twice. | Reload the list to see the current state. |
| `UNAPPLIED_PAYMENT_UNATTRIBUTED` | 409 | Rekey could not work out which customer the payment came from, so it cannot extend anyone. | Find the payer in the provider dashboard using the charge id, then either refund them there and dismiss the case, or extend their subscription from their end-user page. |
| `UNAPPLIED_PAYMENT_NO_SUBSCRIPTION` | 409 | The payer has no subscription to extend. | Refund the payment instead, or create a subscription for them first and then extend it. |
| `BILLING_PAYMENT_NOT_REFUNDABLE` | 409 | The payment has no provider charge id, so Rekey has nothing to ask the provider to refund. For a Stripe invoice it also means the invoice was paid partly or wholly outside Stripe, or by several separate payments. | Refund it in the provider dashboard directly, then dismiss the case with a note saying so. |
| `BILLING_REFUND_UNSUPPORTED` | 409 | Rekey cannot issue refunds through this provider. | Refund it in the provider dashboard directly, then dismiss the case with a note saying so. |
| `BILLING_REFUND_PARTIAL_UNSUPPORTED` | 400 | The payment's provider refunds only whole payments (Tebex), and the amount asked for is not what remains of it. Refused before the provider is called. | Leave the amount out, or set it to the full amount. |
| `BILLING_REFUND_AMOUNT_EXCEEDED` | 400 | The requested amount is more than the un-refunded remainder of the payment. | Lower the amount, or leave it blank to refund everything that remains. |
| `BILLING_PAYMENT_ALREADY_REFUNDED` | 409 | The payment has already been refunded in full, by Rekey's record or by the provider's. | Nothing to do: the buyer has their money. `GET /api/v1/tenant/applications/:id/payments/:paymentId/refunds` lists the refunds. For an unapplied case, resolve it as refunded. |
| `BILLING_REFUND_ALREADY_REQUESTED` | 409 | This exact refund was already sent to the provider. Refused because a second one would pay the buyer twice. | Check the payment in the provider dashboard for the outcome. |
| `BILLING_REFUND_WINDOW_CLOSED` | 409 | The provider will not refund a payment this old (Razorpay caps at 6 months). | The provider cannot move this money back. Settle with the buyer another way, or extend their entitlements instead and resolve the case that way. |
| `BILLING_REFUND_REJECTED` | 502 | The provider refused the refund. A charge outside its window, or one whose funding source is gone, lands here. | Check the charge in the provider dashboard; it has to be settled with the buyer another way. |
| `PAYMENT_NOT_FOUND` | 404 | `GET /api/v1/tenant/applications/:id/payments/:paymentId`, or `GET` or `POST .../payments/:paymentId/refunds`, named a payment that is not in this Application. | List payments with `GET /api/v1/tenant/applications/:id/payments` and use an `id` from it. |
| `BILLING_REFUND_EXCEEDS_PAYMENT` | 409 | `POST .../payments/:paymentId/refunds`: the provider refunded more than Rekey had recorded as left on the payment, so its own record of the payment is ahead of Rekey's. The refund went through at the provider and was not recorded here. (The same code is a receipt note on an inbound refund event, listed under webhooks.) | Compare the payment's refunds in the provider dashboard with `GET /api/v1/tenant/applications/:id/payments/:paymentId/refunds`. |

### Billing money model

The codes raised by prices, currencies, coupons, refunds, the billing log and
the reporting currency are exported as one closed list,
`BILLING_MONEY_ERROR_CODES`, from `@rekey.dev/node` and
`@rekey.dev/shared-types`. `isBillingMoneyError(err)` says whether a caught
value carries one of them:

```ts
import { isBillingMoneyError } from '@rekey.dev/node';

export async function startCheckout(userAccessToken: string) {
  try {
    return await rekey.billing.createCheckout(userAccessToken, {
      planSlug: 'pro',
      currency: 'INR',
      onUnavailableCurrency: 'refuse',
      successUrl,
      cancelUrl,
    });
  } catch (err) {
    if (isBillingMoneyError(err) && err.code === 'BILLING_NO_PROVIDER_FOR_CURRENCY') return null;
    throw err;
  }
}
```

A newer API can raise a code the list does not hold yet. Match the ones you
handle and treat the rest by `statusCode`.

**Two codes are gone.** `COUPON_CURRENCY_MISMATCH` and
`COUPON_CURRENCY_REQUIRED` are no longer raised. A coupon that does not work in
the currency charged answers `COUPON_CURRENCY_NOT_COVERED`, and a fixed-amount
coupon created with no currency answers `COUPON_AMOUNTS_REQUIRED`.

Every code of the list, and where its entry is:

| Group | Codes | Entry |
|---|---|---|
| Removed fields and headers | `BILLING_FIELD_REMOVED` | [Coupons](#coupons) |
| Price selection at checkout | `BILLING_CURRENCY_NOT_ALLOWED`, `BILLING_CURRENCY_CONFLICT`, `BILLING_PLAN_CURRENCY_UNAVAILABLE`, `BILLING_PLAN_PRICE_NOT_FOUND`, `BILLING_AMOUNT_NOT_CHARGEABLE`, `BILLING_UNIT_AMOUNT_INVALID` | Below |
| | `BILLING_NO_PROVIDER_FOR_CURRENCY`, `BILLING_SUBSCRIPTION_PRICE_UNSETTLED` | [Billing: checkout, providers, credentials](#billing--checkout-providers-credentials) |
| Plan prices | `PLAN_PRICE_CURRENCY_INVALID`, `PLAN_PRICE_CURRENCY_UNSUPPORTED`, `PLAN_PRICE_AMOUNT_INVALID`, `PLAN_PRICE_COUNTRY_INVALID`, `PLAN_PRICE_IS_DEFAULT`, `PLAN_PRICE_NOT_APPLICABLE`, `PLAN_PRICE_NOT_FOUND`, `PLAN_PRICE_IN_USE`, `PLAN_PRICE_REFERENCED` | Below |
| | `PLAN_PRICE_IMMUTABLE` | [Billing: plans and entitlements](#billing--plans--entitlements) |
| Provider currencies and the reporting currency | `BILLING_PROVIDER_CURRENCY_NOT_OFFERED`, `BILLING_REPORTING_CURRENCY_INVALID` | [Billing: checkout, providers, credentials](#billing--checkout-providers-credentials) |
| Coupons | `COUPON_CURRENCY_NOT_COVERED`, `COUPON_AMOUNTS_REQUIRED`, `COUPON_AMOUNT_INVALID`, `COUPON_CURRENCY_INVALID`, `COUPON_DISCOUNT_SHAPE_INVALID`, `COUPON_DISCOUNT_EXCEEDS_PRICE`, `COUPON_FULL_DISCOUNT_UNSUPPORTED`, `COUPON_LIMIT_BELOW_REDEEMED` | [Coupons](#coupons) |
| Refunds | `PAYMENT_NOT_FOUND`, `BILLING_PAYMENT_NOT_REFUNDABLE`, `BILLING_PAYMENT_ALREADY_REFUNDED`, `BILLING_REFUND_AMOUNT_EXCEEDED`, `BILLING_REFUND_PARTIAL_UNSUPPORTED`, `BILLING_REFUND_EXCEEDS_PAYMENT`, `BILLING_REFUND_UNSUPPORTED`, `BILLING_REFUND_REJECTED` | [Billing: refunds and unapplied payments](#billing--refunds--unapplied-payments) |
| The billing log | `BILLING_LOG_PERIOD_INVALID` | [Billing: checkout, providers, credentials](#billing--checkout-providers-credentials) |

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `BILLING_CURRENCY_NOT_ALLOWED` | 400 | Checkout or a coupon quote opened with a publishable key sent `currency`. A browser may not choose the currency it is charged in. | Drop `currency`: the price follows the buyer's country. To charge a named currency, open the checkout from your server with the secret key and pass `currency` there. |
| `BILLING_CURRENCY_CONFLICT` | 409 | The buyer already pays in one currency and this checkout cannot be in it. Either the request named a different `currency`, or no enabled provider (or the provider they pay through) can charge their currency any more. A subscriber is never moved to another currency, so no checkout is opened. | When a `currency` was named: omit it, or pass the one they pay in. Otherwise the operator adds the currency back to a provider that can charge it; their renewals fail until then. To sell to this buyer in another currency, cancel their subscription, let it end, and open the checkout again. |
| `BILLING_PLAN_CURRENCY_UNAVAILABLE` | 400 | A `currency` was named and the plan has no price in it: at checkout, on a coupon quote, or on an operator grant. Also when the plan has no flat price at all. | Pass one of the currencies the plan is priced in (the message lists them), or omit `currency`. To sell in that currency, add the price: Panel → your product → Products and pricing → Plans → Edit, or `PUT /api/v1/tenant/applications/:id/plans/:planId/prices/:currency`. |
| `BILLING_PLAN_PRICE_NOT_FOUND` | 409 | A subscription was to be put on a price, by id, that its plan does not have. | Read the plan's `prices` with `GET /api/v1/tenant/applications/:id/plans` and name one of them, or name no price and the plan's default price is used. |
| `BILLING_AMOUNT_NOT_CHARGEABLE` | 400 | A provider cannot be given this amount exactly, or reported one that is not a whole number of minor units. The message names the provider and the reason, for example a HUF amount at PayPal that does not end in `00`. Nothing is rounded. | Follow `fix`: usually set a price that ends in `00` for a whole-unit currency. See [currencies.md](currencies.md#how-an-amount-is-sent-to-each-provider). |
| `BILLING_UNIT_AMOUNT_INVALID` | 400 | A subscription was given an amount that is not a whole number of minor units, 0 or more. | Send the amount as an integer in the minor unit of the currency, never as a decimal. |
| `PLAN_PRICE_CURRENCY_INVALID` | 400 | Setting a price: the currency is not an ISO 4217 code. | Use a three-letter code such as INR, EUR or GBP. |
| `PLAN_PRICE_CURRENCY_UNSUPPORTED` | 400 | Setting a price: the currency is not one a price may be in. It has three decimal places (BHD, IQD, JOD, KWD, LYD, OMR, TND), is withdrawn, or is not money. | Price the plan in a currency with two decimals or none. See [currencies.md](currencies.md#which-currencies-a-price-may-be-in). |
| `PLAN_PRICE_AMOUNT_INVALID` | 400 | Setting a price: the amount is not a whole number above 0, is above 2,147,483,647, does not end in `00` in a whole-unit currency (HUF, TWD, MGA), or is missing when the price does not exist yet. | Send the amount as an integer in the minor unit of the currency. For 5,000 Ft send `500000`. |
| `PLAN_PRICE_COUNTRY_INVALID` | 400 | Setting a price: a value in `countries` is not an ISO 3166-1 alpha-2 code, or there are too many. | Send two-letter codes such as IN, DE or GB. Send an empty list to apply the price wherever its currency is the local one. |
| `PLAN_PRICE_IS_DEFAULT` | 400 / 409 | 400: `PUT .../prices/:currency` named the currency of the plan's default price. 409: a plan `PATCH` would make its default currency one the plan already has an additional price in, or would make a plan free while it has prices in other currencies. | Change the default price with `PATCH .../plans/:slug` (unregistered plans only). For the 409, delete the additional price first with `DELETE .../plans/:planId/prices/:currency`, then repeat the change. |
| `PLAN_PRICE_NOT_APPLICABLE` | 400 | Adding a price in another currency to a plan that cannot take one: a free plan, or a USAGE plan. | Add prices to a plan with a non-zero amount. For usage in another currency, create a separate USAGE plan. |
| `PLAN_PRICE_NOT_FOUND` | 404 | `DELETE .../prices/:currency` for a currency the plan has no price in. | `GET /api/v1/tenant/applications/:id/plans` lists each plan's `prices`. |
| `PLAN_PRICE_IN_USE` | 409 | `DELETE` on a price a live subscription or an open checkout is on. A subscriber keeps their currency for the life of the subscription. | Delete it once those subscriptions have ended and the open checkouts have completed or expired (24 hours after they were opened). |
| `PLAN_PRICE_REFERENCED` | 409 | `PUT .../plans/:planId/prices/:currency` tried to change the amount of a price a record names: a live subscription, an open checkout, an ended subscription, a payment or a credit grant. No provider holds the price (that is `PLAN_PRICE_IMMUTABLE`). | `countries` can still change. Once no live subscription or open checkout is on the price, `DELETE` it (it is kept, archived, so the records keep their amount) and `PUT` the new amount to the same URL. |

### Billing — plans & entitlements

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `PLAN_NOT_FOUND` | 404 | Plan slug unknown for this Application. | `GET /billing/plans` for the plans on sale; the operator sees every plan in Panel → your product → Products and pricing → Plans or `GET /api/v1/tenant/applications/:id/plans`. |
| `PLAN_SLUG_INVALID` | 400 | Plan slug fails the regex (lowercase alphanumerics + `-` + `_`). | Fix the slug. |
| `PLAN_SLUG_TAKEN` | 409 | Plan slug already exists for this Application. The message says whether that plan is archived or failed provider registration (which leaves it inactive but not archived). | Pick another slug — or, if the existing plan failed provider registration, repair it in place (`PATCH .../plans/:slug`, then `POST .../plans/:slug/register`). The `fix` says which. |
| `PLAN_PRIORITY_NOT_APPLICABLE` | 400 | `priority` was sent for a CREDIT or LICENSE plan. A one-off purchase is not a tier and is never ranked. | Drop `priority`; the plan counts alongside whichever ranked plan the buyer holds. |
| `PLAN_PRIORITY_TAKEN` | 409 | A plan was created or edited with a `priority` another plan of the Application already has. `details` carries `planSlug` (the holder) and `priority`. | Pick a number no other plan uses, or move the other plan first: `PATCH` it with a different `priority`, or `{"priority": null}` to take it out of the ranking. |
| `PLAN_REQUIREMENT_INVALID` | 400 | A plan create or edit sent a `requiresPlan` that names no plan in this Application, the plan itself, or a plan that already requires this one, directly or through other plans. `details.requiresPlan` is the slug sent. | Send the slug of another plan in this Application, or `null` to sell the plan to anyone. For a loop, clear the requirement at the other end first: `PATCH` that plan with `{"requiresPlan": null}`. |
| `DEFAULT_PLAN_HAS_REQUIREMENT` | 409 | The Application's default plan (`billingConfig.defaultPlanSlug`) and `requiresPlan` met: a plan edit gave the default plan a requirement, or a billing-config change nominated a plan that has one. The default applies to every signed-in user without a purchase, so its requirement could never hold. `details.planSlug` is the plan. | The `fix` names which side to change: for a plan edit, leave `requiresPlan` null or first nominate another default (or none) with `PATCH /api/v1/tenant/applications/:id/billing-config`; for a nomination, clear the plan's requirement with `PATCH .../plans/:slug` and `{"requiresPlan": null}`, or nominate a plan with none. |
| `PLAN_INACTIVE` | 400 | Checkout requested for a deactivated plan. | Point checkout at an active plan, or reactivate this one (Panel → your product → Products and pricing → Plans, or `PATCH /api/v1/tenant/applications/:id/plans/:slug` with `{ "active": true }`). A plan whose provider registration failed or never finished cannot be reactivated that way (`PLAN_NOT_REGISTERED_WITH_PROVIDER`); register it with `POST .../plans/:slug/register`, which puts it back on sale. The `fix` says which applies. |
| `PLAN_NOT_REGISTERED_WITH_PROVIDER` | 409 | The plan has no price at the payment provider — its registration was refused, or it predates the registration column. Raised at checkout, and when an operator tries to activate such a plan. | Operator: fix the provider credentials if they were the cause, then `POST /api/v1/tenant/applications/:id/plans/:slug/register`. |
| `PLAN_PRICE_IMMUTABLE` | 409 | `PATCH` tried to change `price` or `interval` on a plan already registered with a provider, or `PUT .../plans/:planId/prices/:currency` tried to change the amount of a price a provider has registered or is registering. | A provider price object cannot be re-priced. `countries` on a price can still change. To charge a different amount, retire the plan (`{"active": false}`) and create a replacement under a different slug. Price edits are accepted only while nothing is registered. |
| `PLAN_CREDITS_AMOUNT_REQUIRED` | 400 | CREDIT-kind plan missing a positive credit amount. | Set `creditsAmount`. |
| `PLAN_LICENSE_KIND_REQUIRED` / `PLAN_LICENSE_DURATION_REQUIRED` / `PLAN_LICENSE_SEATS_REQUIRED` | 400 | LICENSE-kind plan missing its kind / TIMED duration / SEATS count. | Fill the license config for the chosen kind. |
| `PLAN_USAGE_CONFIG_REQUIRED` / `PLAN_USAGE_METER_UNKNOWN` | 400 | USAGE-kind plan sent without `meterSlug`, or naming a meter that does not exist. | Create the meter first, then send its slug as `meterSlug`. |
| `PLAN_ENTITLEMENT_INVALID` | 400 | Entitlement row fails validation for its kind. | Match the entitlement schema for the kind. |
| `PLAN_ENTITLEMENT_NOT_FOUND` | 404 | Entitlement id not on this plan. | List the plan's entitlements. |
| `DEFAULT_PLAN_NOT_FOUND` | 400 | Setting an Application's free-tier `defaultPlanSlug` to a plan that doesn't exist or isn't active. | Pass an existing active plan slug, or `null` to clear it. |
| `BILLING_FREE_PLAN_NOT_FREE` | 409 | The free tier must cost nothing: setting `defaultPlanSlug` to a plan whose `isFree` is false (it has a price, or it is a USAGE plan), or `POST /billing/subscribe` on an Application whose default plan is not free. | Nominate a plan whose `isFree` is true, or `null` for no free tier. Sell a priced plan through `POST /billing/checkout`. |
| `NO_BILLING_PROVIDER` | — | **Checkout blocker**, not an HTTP error: appears in a plan's `checkout.blockers[]` when the Application has no provider configured, so nothing can be bought. | Connect Stripe, PayPal or Razorpay on the Billing tab. Plans created before that need registering afterwards. |
| `PLAN_NOT_REGISTERED` | — | **Checkout blocker**: the plan has no provider price behind it, so a buyer sent to checkout is refused. Plans register when they are created, so this is a plan that existed before the credentials did. | Repair it in place with `POST /api/v1/tenant/applications/:id/plans/:slug/register`. |
| `PLAN_REGISTRATION_FAILED` | — | **Checkout blocker**: the provider refused to register the plan, so it has no price. The provider's objection is carried in the message. | Fix what the provider objected to, then retry with `POST /api/v1/tenant/applications/:id/plans/:slug/register`. |
| `PROVIDER_INBOUND_ONLY` | — | **Checkout blocker**: the only provider configured is the external billing provider, which receives events and cannot host a checkout. Reported on every plan, since it is a property of the provider rather than of the plan. | Sell through your own billing system and let it post `subscription.activated`, or connect a hosted provider for self-serve checkout. The HTTP refusal for the same cause is `BILLING_PROVIDER_INBOUND_ONLY`. |

### Coupons

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `COUPON_NOT_FOUND` | 404 | No coupon with that code in this Application: at validate and checkout, and on `GET` or `PATCH .../coupons/:code`. | Check the code; list coupons in the panel. |
| `COUPON_CODE_INVALID` | 400 | Create — code fails the regex (alphanumerics + `_-`, ≤ 40 chars). | Fix the code. |
| `COUPON_AMOUNT_INVALID` | 400 | Create or change: a PERCENT coupon has no `basisPoints` or one outside 1 to 10000; or an entry of `amounts` is not a chargeable amount in its currency (zero or negative, past 2,147,483,647, or not whole units in HUF, TWD or MGA); or `amounts` names a currency twice. | Follow `fix`: it names the field and the form the value takes. |
| `COUPON_CODE_TAKEN` | 409 | Create — `(applicationId, code)` collision. | Pick another code. |
| `COUPON_LIMIT_BELOW_REDEEMED` | 409 | Change (`PATCH .../coupons/:code`): `maxRedemptions` is below the redemptions the coupon already holds, or `maxRedemptionsPerUser` is below what one buyer already holds. Settled redemptions and checkouts still open both count, as they do against the limit at checkout. Nothing was changed. `details` is `{ field, requested, redeemed, settled, reserved }`. | Send the cap as `details.redeemed` or more, or `null` for no cap. A slot held by an open checkout is given back if that checkout expires unpaid, within 24 hours. |
| `COUPON_INACTIVE` | 400 | Validate — `active === false`. | Surface "coupon not valid" to the user. |
| `COUPON_NOT_YET_STARTED` / `COUPON_EXPIRED` | 400 | Validate — outside the `startsAt`/`endsAt` window. | Surface to the user. |
| `COUPON_NOT_APPLICABLE` | 400 | Validate and checkout: the plan is not one of the coupon's `planSlugs`. The plans it does apply to are not named. | Surface to the user. |
| `COUPON_AMOUNTS_REQUIRED` | 400 | Create or change: an AMOUNT coupon has no `amounts`. It takes nothing off in a currency it has no amount for, so one with none could never be used. | Send `amounts` with one `{ currency, amountOff }` per currency the coupon should work in. |
| `COUPON_CURRENCY_INVALID` | 400 | Create or change: a currency in `amounts` or `currencies` is not one a price can be in (unknown, not money, withdrawn, or three-decimal such as KWD). | Send the ISO 4217 code of a currency your plans are priced in, such as `USD`. |
| `COUPON_DISCOUNT_SHAPE_INVALID` | 400 | Create or change: a field that belongs to the other discount type was sent (`amounts` on PERCENT; `basisPoints` or `currencies` on AMOUNT). | Remove the field `message` names. PERCENT takes `basisPoints` and optionally `currencies`; AMOUNT takes `amounts`. |
| `COUPON_CURRENCY_NOT_COVERED` | 400 | Where a code is entered (`POST /billing/coupons/validate`) and at checkout: the coupon does not work in the currency being charged. A fixed-amount coupon has no amount in it, or a percentage coupon is limited to other currencies. After a price fallback the currency charged is the default price's, and `message` then names both it and the currency that could not be charged. `details` is `{ chargedCurrency, requestedCurrency }`, the second null without a fallback. The currencies the coupon does cover are never named. Nothing is discounted, converted or reserved. | Show `message` to the buyer and let them continue without the code at full price. The operator makes the code work by adding an amount in that currency to `amounts` (AMOUNT), or the currency to `currencies` (PERCENT), with `PATCH /api/v1/tenant/applications/:id/coupons/:code`. |
| `COUPON_REDEMPTION_LIMIT_REACHED` / `COUPON_USER_LIMIT_REACHED` | 400 | Validate — total / per-user redemption cap hit. `COUPON_REDEMPTION_LIMIT_REACHED` also fires at **checkout** when every remaining redemption is reserved by a checkout already in progress: the global limit counts recorded redemptions plus in-flight checkouts, so a one-use coupon cannot be discounted by five concurrent buyers. Reservations expire within 30 minutes, so an abandoned checkout frees its slot. | Surface to the user. If the coupon has redemptions left on paper, another buyer is mid-checkout — retrying shortly may succeed. |
| `COUPON_NO_DISCOUNT` | 400 | Where a code is entered and at checkout: the coupon takes nothing off this price. Only a coupon an earlier build created with a percentage of 0, or a plan with no flat price, can reach it. | Check out without the code. The operator sets a rate by sending `basisPoints` from 1 to 10000 to `PATCH .../coupons/:code`. Nothing is redeemed. |
| `COUPON_FULL_DISCOUNT_UNSUPPORTED` | 400 | Where a code is entered and at checkout: the coupon covers the whole price of a ONE-TIME purchase (a percentage of 100, or a fixed amount at or above the price in the currency charged), and no provider will check out a zero-value order. | Use a smaller coupon, or grant the credits/licence directly. (A 100% coupon on a recurring plan is fine.) |
| `COUPON_CHECKOUT_ALREADY_OPEN` | 409 | Checkout — this end-user already has a live checkout holding this coupon's reserved slot. One buyer cannot hold two reservations against the same code; the discount already minted is still payable. | Finish or abandon the open checkout — the reservation frees itself within 24 hours. Do **not** advise a different coupon; the one they have still works. |
| `COUPON_DISCOUNT_EXCEEDS_PRICE` | 500 | Checkout: the discount came out larger than the price. This is a Rekey bug: a discount is capped at the price it is taken off. | Report it with the coupon code and plan slug. |
| `COUPON_PROVIDER_REJECTED` | 502 | Checkout — the payment provider refused to create the ad-hoc discount object (currency or amount restrictions on the operator's account). Nothing is charged and nothing is redeemed. | Retry without the coupon, or check the provider account. Previously surfaced as an opaque 500. |
| `BILLING_FIELD_REMOVED` | 400 | A request used something the money model removed. Create or change a plan (`POST` or `PATCH .../plans`): the body sends `amount`, `currency` or `pricePerUnitCents` at the top level. Create or change a coupon: the body sends `amountOff` or `currency` at the top level. Any billing route that reads the buyer's country (plans, providers, checkout, coupon validate, trial eligibility): the request carries the `x-country` header. | Plans: send the default price as `price`, `{ "currency": "USD", "amount": 1900 }`, leave it out for a free plan, and on `PATCH` send `"price": null` to make a plan free. Nothing replaces `pricePerUnitCents`: remove it. Coupons: for PERCENT send `basisPoints`; for AMOUNT send `amounts`, one `{ currency, amountOff }` per currency; to limit a PERCENT coupon to some currencies send `currencies`. Country: send it as `country` in the body (POST) or as `?country=` (GET) and remove the header. The SDKs from 2.2.0-rc.7 do this already. |

### Usage (metering)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `USAGE_METER_NOT_FOUND` | 404 | Meter slug unknown for this Application. | Create the meter, or check the slug. |
| `USAGE_METER_INACTIVE` | 400 | Recording against a deactivated meter. | Reactivate or use another meter. |
| `USAGE_METER_SLUG_INVALID` | 400 | Meter slug fails the regex. | Fix the slug. |
| `USAGE_METER_SLUG_TAKEN` | 409 | Meter slug already exists. | Pick another slug. |
| `USAGE_QUOTA_EXCEEDED` | 402 | Record would exceed the subject's included quota (record-time hard cap). | Upsell: prompt an upgrade or credit purchase; don't retry the same record. |
| `USAGE_SUBJECT_AMBIGUOUS` | 400 | Both `endUserId` and `organizationId` passed. | Pass at most one. |
| `USAGE_CHARGE_TOO_LARGE` | 400 | Quantity multiplied by the meter's `creditsPerUnit` exceeds the maximum chargeable amount. Refused at the edge rather than overflowing the ledger. | Record the usage in smaller batches, or lower the meter price. |
| `USAGE_RECORD_BUSY` | 503 | A capped record waited more than 2s for another record of the same subject and meter, so it gave up. Nothing was recorded or charged. | Retry after `Retry-After`. Safe to retry, with or without an idempotency key. |
| `USAGE_IDEMPOTENCY_KEY_REUSED` | 409 | The record's idempotency key was already spent against the credit ledger. Keys are namespaced per meter, so this means a direct credits call already used it. | Use a fresh idempotency key for this usage record. |
| `USAGE_METER_PRICE_INVALID` | 400 | `creditsPerUnit` is not a non-negative whole number of credits (or `null`). | Use a whole number like `1`, or `null` to stop charging for the meter. |
| `USAGE_NEGATIVE_ON_PRICED_METER` | 400 | A negative quantity was recorded on a **priced** meter. Corrections that move money have to be auditable, so they can't ride in as negative usage. | Refund the credits with an explicit credits adjustment, which records who did it and why. |
| `USAGE_OCCURRED_AT_IN_FUTURE` | 400 | `occurredAt` is in the future. | Record usage as it happens, or omit `occurredAt` to use the current time. |
| `USAGE_OCCURRED_AT_TOO_OLD` | 400 | `occurredAt` predates the current quota period, so it cannot be attributed to it. | Record usage within the calendar month it happened in. Backfilling an earlier period is an operator correction, not a record. |

### Credits (prepaid)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `CREDITS_SUBJECT_REQUIRED` | 400 | Neither `endUserId` nor `organizationId` given. | Pass exactly one subject. |
| `CREDITS_AMOUNT_INVALID` | 400 | Consume amount not a positive integer (or grant amount zero). | Whole credits only. |
| `CREDITS_INSUFFICIENT` | 402 | Balance below the requested drawdown (atomic guard — never overspends). | Prompt a credit-pack purchase; don't retry the same consume. |

### Licenses

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `LICENSE_NOT_FOUND` | 404 | License id unknown (operator routes), or on `/users/me/licenses/:licenseId/...` not a licence issued to the caller nor pooled to an organization they belong to. | List licenses for the Application, or the caller's own with `GET /api/v1/users/me/licenses`. |
| `LICENSE_ACTIVATION_NOT_FOUND` | 404 | No activation with that id under that license. | List the license's activations (`GET /api/v1/users/me/licenses/:licenseId/activations` for the holder). |
| `LICENSE_REVOKED` | 409 | Key rotation attempted on a revoked license. | Issue a new license instead. |
| `LICENSE_EXPIRES_AT_REQUIRED` | 400 | TIMED license created without `expiresAt`. | Set the expiry. |
| `LICENSE_SEATS_REQUIRED` | 400 | SEATS license created without a seat count. | Set the seats. |

Note: the public `licenses.verify` endpoint **never throws for an invalid key**: it returns 200 with `{ ok: false, reason: 'unknown' | 'wrong_application' | 'revoked' | 'expired' | 'seats_exhausted' | 'suspended' }`. `suspended` means an operator banned the end-user who holds the key; organization-pooled licences are not affected. Branch on `result.ok`.

`POST /api/v1/licenses/refresh` answers the same way: `{ ok: false, reason: 'unknown' | 'wrong_application' | 'revoked' | 'expired' | 'suspended' | 'not_activated' | 'device_blocked' }`. `not_activated` means this machine holds no seat (it never verified, or released it); `device_blocked` means an operator blocked this machine, under any customer of the Application. A successful verify for a blocked machine keeps the seat and carries no `licenseFile`.

The same licence state, route by route:

| State | `POST /licenses/verify` | `POST /licenses/refresh` | Update feed and download | Lemon Squeezy `validate` |
|---|---|---|---|---|
| Machine blocked by an operator | `ok: true`, no `licenseFile` | `device_blocked` | 403 `device_blocked` | 200 `valid: true` (no file to withhold) |
| Seat released | `ok: true`, takes the seat again, with a file | `not_activated` | 403 `not_activated` | 404 `instance_id not found.` |
| Licence revoked | `revoked` | `revoked` | 403 `revoked` | 400 `This license key is disabled.` |
| Licence expired | `expired` | `expired` | 403 `expired` | 400 `This license key is expired.` |
| Holder banned (personal licence) | `suspended` | `suspended` | 403 `suspended` | 400 `This license key is disabled.` |
| Key from another Application | `wrong_application` | `wrong_application` | 403 `unknown` | 404 `license_key not found.` |

A licence that is both expired and held by a banned holder is `suspended` on verify and `expired` on the other three, which check expiry first.

### Offline licence files (verifiers, `rekey-client`)

A licence file is checked with no network, by the app. These codes come from the verifier, not from an HTTP response, and the server's reference verifier and the Rust client use the same ones. Checks run in this order, so a file with several faults gets the first code: version, key set, Ed25519, ML-DSA-65 (`dual` profile only), fingerprint, lease.

| Code | When | How to handle |
|---|---|---|
| `LICENSE_FILE_UNKNOWN_VERSION` | `v` is not a version this verifier knows. | Update the client. |
| `LICENSE_FILE_UNKNOWN_KID` | The file's `kid` is not among the embedded public keys. | Ship the keys from `GET /.well-known/license-file-keys.json` in the app. |
| `LICENSE_FILE_BAD_ED25519_SIGNATURE` | The Ed25519 signature is missing or does not verify: the file was altered or signed elsewhere. | Refresh or activate again. |
| `LICENSE_FILE_BAD_ML_DSA_SIGNATURE` | A `dual` verifier found the ML-DSA-65 signature missing or wrong. | Refresh or activate again. |
| `LICENSE_FILE_WRONG_FINGERPRINT` | The file is bound to another machine. | Activate on this machine. |
| `LICENSE_FILE_LEASE_EXPIRED` | The lease has ended (the Rust client reports it once grace has ended too). | Refresh while online. |

The Rust client adds `LICENSE_FILE_WRONG_APPLICATION`, `LICENSE_FILE_MALFORMED`, `LICENSE_FILE_INVALID_PUBLIC_KEY`, `LICENSE_FILE_CLOCK_ROLLED_BACK`, `LICENSE_FILE_NOT_ISSUED` (the server took the seat and sent no file), `LICENSE_NOT_ACTIVATED`, `LICENSE_STORAGE_FAILED` and `LICENSE_REJECTED` (with the server's `reason`). Each carries its own `fix()`.

For release documents and downloads the Rust client reports its own codes, never a licence-file one: `RELEASE_DOCUMENT_BAD_SIGNATURE` (a signature does not verify), `RELEASE_DOCUMENT_UNKNOWN_KEY` (the document's `kid` names a key set this build does not embed), `RELEASE_DOCUMENT_INVALID_PUBLIC_KEY` (a key set in `Config.public_keys` is not valid base64url), `RELEASE_DOCUMENT_MISMATCH` (the document is of another type, Application, channel or platform; the error names the field), `RELEASE_DOCUMENT_STALE` (signed longer ago than the maximum age given), `RELEASE_DOCUMENT_MALFORMED` (not JSON, a `v` other than 1, a missing or unreadable member, a top level with files or a floor but no version, or a rollout percentage outside 1 to 100), `RELEASE_VERSION_INVALID` (a version that is not a semantic version), `RELEASE_DOWNLOAD_REFUSED` (the file's host answered with an error status), `RELEASE_DOWNLOAD_MISMATCH` (the download answer or the bytes are not the size and SHA-512 the verified manifest names; nothing is kept), `RELEASE_DOWNLOAD_PART_EXISTS` (a `<destination>.part` file is already there; it is left alone) and `RELEASE_DOWNLOAD_WRITE_FAILED`. A refusal from the API keeps the API's own code.

### Releases and the update feed (`/api/v1/releases` and `/api/v1/tenant/applications/:id/releases`)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `RELEASE_LICENSE_REFUSED` | 403 | The licence cannot read the feed: `details.reason` is `unknown` (also a key from another Application), `revoked`, `expired`, `suspended`, `not_activated` or `device_blocked`. | Follow `fix` for the reason; `not_activated` needs `POST /api/v1/licenses/verify` from this machine first. |
| `RELEASE_FEED_NOT_FOUND` | 404 | The file name is not a feed file. | Request `{channel}.yml`, `{channel}-mac.yml` or `{channel}-linux.yml`. |
| `RELEASE_TAURI_TARGET_UNKNOWN` | 404 | The Tauri updater endpoint was called with an OS other than `windows`, `darwin` or `linux`, or an architecture other than `x86_64`, `aarch64`, `i686` or `armv7`. | Put `{{target}}` and `{{arch}}` in the endpoint URL as Tauri writes them. |
| `RELEASE_NOT_FOUND` | 404 | No published release the licence may install on that channel and platform; a download for a release that is gone, withdrawn, back in draft or no longer allowed; a download request that matches no published release the caller may have; an unknown release id on an operator route. | Publish a release, or check its entitlement key. For a download request, read the manifest for the versions and files on offer. |
| `RELEASE_MANIFEST_NOT_FOUND` | 404 | Nothing to serve at a manifest or changelog address. The same answer for an unknown or disabled Application, one with billing off, an unknown channel, platform or file name, and a channel and platform with no published release that has no entitlement key. | Check the address: `/api/v1/releases/manifest/{applicationId}/{channel}/{platform}/latest.yml` or `changelog.yml`. Publish a release with no entitlement key on that channel and platform. See [releases.md](releases.md). |
| `RELEASE_DOWNLOAD_LICENSE_REQUIRED` | 403 | The update feed, the Tauri endpoint or `POST /api/v1/releases/downloads` with no licence headers and no user token, on an Application whose `releaseDownloadAccess` is `LICENSE`. | Send `X-Rekey-License-Key` and `X-Rekey-Machine-Fingerprint` for a machine that has activated the licence, or `X-Rekey-User-Token` if account access is on. To serve anyone with the publishable key, an operator sets `releaseDownloadAccess` to `PUBLIC`. |
| `PLAN_LICENSE_ISSUE_RUNNING` | 409 | `POST /api/v1/tenant/applications/{id}/plans/{plan}/issue-missing-licenses` while a run for the same plan is in progress. | Wait for that run to finish, then try again. |
| `RELEASE_ACCOUNT_ACCESS_OFF` | 403 | A user token was sent to the update feed, the Tauri endpoint or `POST /api/v1/releases/downloads`, and the Application's `releaseAccountAccess` is off. | An operator turns on account access with `PATCH /api/v1/tenant/applications/{id}/release-settings` `{ "releaseAccountAccess": true }`, or the app sends licence headers. |
| `VALIDATION_ERROR` / `BAD_REQUEST` | 400 | `rolloutPercentage` on a release is not a whole number from 1 to 100. | Send an integer from 1 to 100; 100 offers the version to everyone. To offer it to nobody, withdraw the release. |
| `RELEASE_DOWNLOAD_FORMAT_REQUIRED` | 409 | A download request names a version that has several files for that architecture and no `format`. | Send `format` as one of `details.formats`. |
| `RELEASE_VERSION_BUILD_METADATA` | 400 | Registering a release whose `version` carries build metadata, such as `1.4.0+build.7`. Two versions that differ only in it order as equal. | Send the version without the `+` part, and raise the version number for each new build. |
| `RELEASE_ARTIFACT_FORMAT_CHANGED` | 409 | A `PATCH` whose new `artifactUrl` ends in the extension of a format other than the release's own. | Register the other file as its own release, with the same version, channel, platform and architecture. Delete this one if its file is gone. |
| `RELEASE_MINIMUM_VERSION_ABOVE_VERSION` | 400 | Registering or updating a release with a `minimumVersion` above the release's own version. | Send the release's version or a lower one, or leave `minimumVersion` out. |
| `RELEASE_DOWNLOAD_LICENSE_HEADER` | 400 | A download request carries `X-Rekey-License-Key` or `X-Rekey-User-Token`, which electron-updater or Tauri would forward to the storage host. | electron-updater: set `autoDownload = false` and reset `requestHeaders` to `{ authorization: 'Bearer <publishable key>' }` alone, lowercase `authorization`, before `downloadUpdate()`. Tauri: pass `{ headers: { authorization: 'Bearer <publishable key>' } }` to `update.downloadAndInstall()`. |
| `RELEASE_DOWNLOAD_LINK_INVALID` | 404 | The download token is forged or older than 15 minutes. | Check for updates again, then download. |
| `RELEASE_STORAGE_NOT_CONFIGURED` | 409 | Starting an upload on an Application with no bucket of its own, on a deployment with no managed release storage. | Set the Application's own bucket with `PUT /api/v1/tenant/applications/{id}/release-storage`, or register the release with an `artifactUrl` to a file you host. |
| `RELEASE_UPLOAD_TOO_LARGE` | 413 | Starting an upload whose `size` is above the deployment's `RELEASE_STORAGE_MAX_FILE_BYTES`, or registering a release from one after the limit came down. `details.limitBytes` is the limit. | Host the file yourself and register the release with its `artifactUrl`. |
| `RELEASE_STORAGE_QUOTA_EXCEEDED` | 409 | Starting an upload, or registering a release from one, that would take the Application above its limit in managed storage: the lower of the deployment's `RELEASE_STORAGE_MAX_APPLICATION_BYTES` and the limit a workspace owner set for the Application. Every upload counts from the moment it is started until its file is deleted, registered or not. `details` carries `binding` (`APPLICATION`), `limitSource` (`DEPLOYMENT` or `APPLICATION`), `usedBytes` and `limitBytes`. | Delete releases of the Application you no longer offer, which deletes their uploaded files, then upload again, or register again when the refusal came at registration. An upload no release names frees itself a day after it was started; a file whose delete the bucket refused counts until a retry removes it, which the deployment owner checks in the bucket. When `details.limitSource` is `APPLICATION`, a workspace owner or admin can instead raise the limit with `PUT /api/v1/tenant/applications/{id}/release-storage-limit`, up to the deployment's ceiling. With a limit of 0 or nothing held, raising the limit is the only remedy. |
| `RELEASE_STORAGE_WORKSPACE_QUOTA_EXCEEDED` | 409 | Starting an upload, or registering a release from one, that would take the workspace above `maxReleaseStorageBytes` in its limits, counted across every Application it owns. Also after the limit was lowered below what the workspace holds: nothing is deleted, and uploads are refused until it holds less. `details` carries `binding` (`WORKSPACE`), `usedBytes` and `limitBytes`. | Delete releases you no longer offer, in any Application of the workspace, then upload again, or register again when the refusal came at registration. To hold more, raise the workspace limit: a super-admin sets `maxReleaseStorageBytes` with `PUT /api/v1/admin/tenants/:id/limits`, which replaces all of the workspace's limits, so send the others with it; on a deployment that sells plans, the plan or the subscription carries the higher total. With a limit of 0 or nothing held, raising the limit is the only remedy. See [releases.md](releases.md#limits). |
| `RELEASE_UPLOAD_NOT_FOUND` | 404 | Registering a release with an `uploadId` that is unknown, belongs to another Application, was already used by a release, or was started more than a day ago. | Start a new upload with `POST /api/v1/tenant/applications/{id}/release-uploads`, PUT the file, then register the release with that `uploadId`, once and within a day. |
| `RELEASE_UPLOAD_NOT_RECEIVED` | 409 | Registering a release from an upload whose file is not in the bucket. | PUT the file to the `url` the upload returned, with its `headers`, and wait for a 200 before registering. If the PUT was refused, its response body says why. |
| `RELEASE_UPLOAD_SIZE_MISMATCH` | 409 | The stored file is not the size the upload declared. | Start a new upload with the real size and SHA-512 of the file, and send it again. |
| `RELEASE_STORAGE_REFUSED` | 502 | The bucket refused Rekey's own request to look at an uploaded file. `details.status` is the bucket's HTTP status. Nothing else the bucket answered is passed on. | For your own bucket, check that the stored key may read and write objects and that the host is the bucket's own address. For managed storage, the deployment owner checks the `RELEASE_STORAGE_S3_*` settings. |
| `RELEASE_STORAGE_UNREACHABLE` | 502 | The bucket gave Rekey no answer: the host did not resolve or connect, it took longer than 30 seconds, or it answered with a redirect, which is never followed. | Send the request again. If it keeps failing with your own bucket, check that the host in the release storage settings is the bucket's own https address. With managed storage, the deployment owner checks that `RELEASE_STORAGE_S3_ENDPOINT` answers from the API. |
| `RELEASE_UPLOAD_NOT_VERIFIED` | 409 | Publishing a release whose uploaded file Rekey has not finished checking. | Read the release again in a few seconds and publish it once `upload.status` is `VERIFIED`. |
| `RELEASE_UPLOAD_FAILED_CHECK` | 409 | Publishing a release whose uploaded file failed its check: it does not have the declared size and SHA-512, it is gone from the bucket, it was stored with headers that change how it is served, or it could not be read in five attempts. The message says which. | Delete the release, then upload the file again with its real size and SHA-512 and only the headers the upload returned. |
| `RELEASE_SIGNATURE_INVALID` | 409 | Publishing while the Application has a release signing key, and a file's signature is by another key or does not match the file. `details.files` names each file and why. | Sign each file with the secret key that matches the signing key on the Releases Setup page, PATCH its `signature` with the new `.sig` while it is a draft, and publish again. If you rotated keys, set the new public key first. |
| `RELEASE_SIGNATURE_MISSING` | 409 | Publishing while the Application has a release signing key, and a file has no signature. | PATCH each file's `signature` with the minisign `.sig` written for that file, then publish again. |
| `RELEASE_SIGNATURE_UNVERIFIABLE` | 409 | Publishing while the Application has a release signing key, and Rekey has not read a file: it is registered by address, its upload check has not passed, or it carries a legacy (`Ed`) signature that was not attached when the upload was read. | Upload the file through Rekey with its signature, wait for `upload.status` `VERIFIED`, and publish again. Above 64 MiB, sign with minisign's default prehashed mode. |
| `RELEASE_SIGNING_KEY_INVALID` | 400 | Setting a release signing key that is not a minisign Ed25519 public key. | Paste the `RW...` line of the `.pub` file, the whole file, or Tauri's `plugins.updater.pubkey` value. |
| `RELEASE_UPLOAD_FILE_FIXED` | 409 | A `PATCH` that changes `artifactUrl`, `sha512` or `size` on a release whose file was uploaded through Rekey. | Delete the release and register a new one for the new file. |
| `RELEASE_ARTIFACT_URL_MANAGED` | 400 | An `artifactUrl` that points into the deployment's managed release storage. | Upload the file with `POST /api/v1/tenant/applications/{id}/release-uploads` and register the release with its `uploadId`. |
| `RELEASE_EXISTS` | 409 | A release with that channel, platform, architecture, version and format is already registered. Raised when the release is registered, and earlier when an upload for it is started. | Register a new version or another format, or update the existing release. |

### Lemon Squeezy licence import (`/api/v1/tenant/applications/:id/lemon-squeezy-imports` and `/api/v1/lemon-squeezy/:slug/v1/licenses/*`)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `LEMON_SQUEEZY_API_KEY_REJECTED` | 400 | Lemon Squeezy refused the API key sent with the step. | Create a key under Settings, API in Lemon Squeezy and send it as `apiKey`. |
| `LEMON_SQUEEZY_UNAVAILABLE` | 502 | Lemon Squeezy did not answer, or answered with an error. | Retry later. |
| `LEMON_SQUEEZY_IMPORT_TOO_LARGE` | 400 | The account holds more keys than one run reads. | Import one store at a time with `storeId`. |
| `IMPORT_RUN_NOT_FOUND` | 404 | No import run with that id in this Application. | List recent runs. |
| `IMPORT_RUN_NOT_READY` | 409 | The run was already applied, or is being applied. | Start a new dry run, or reload the run. |
| `IMPORT_CONFIRM_MISMATCH` | 400 | `confirm` is not the Application's slug. | Type the slug to confirm. |
| `IMPORT_HOLDER_UNVERIFIED` | 409 | An account that can sign in, at the buyer's address, has not confirmed it, so the licence is not attached to it. | Ask the buyer to confirm the address, then run a new dry run. |
| `END_USER_ERASED` | 409 | The buyer's address belongs to an erased end-user. | Leave the key out; an erasure is not undone. |
| `APPLICATION_NOT_FOUND` | 404 | On the License API: no Application with that slug, or it never applied an import. | Use the slug of the Application the import was applied to. |

The License API itself answers in Lemon Squeezy's own body shape (`{ activated | valid | deactivated: false, error }`) for an unknown key (404), a disabled, expired or full key (400) and a missing field (422), not in the Rekey envelope.

### Organizations (end-user teams)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `ORGANIZATIONS_NOT_ENABLED` | 400 | Org endpoints called, or a custom organization role authored, while orgs are off for the Application. | Turn on Team accounts in the panel (your product → Settings → Sign-in methods), `PATCH /tenant/applications/:id/auth-config` with `organizationsEnabled: true`, or the `update_auth_config` MCP tool. |
| `ORGANIZATION_NOT_FOUND` | 404 | Org id unknown in this Application. | Check the id via `organizations.listMine`. |
| `ORGANIZATION_NOT_MEMBER` | 403 | Caller isn't a member of the org. | Only members can read/act; invite them first. |
| `ORGANIZATION_ROLE_INSUFFICIENT` | 403 | Caller's role **tier** can't perform this action. Compared on `baseRole`, not on the role name, so a custom role named `studio-lead` on tier MEMBER is refused exactly like MEMBER. | Requires an OWNER- or ADMIN-tier role (per action). |
| `ORGANIZATION_ALREADY_MEMBER` | 409 | Inviting/adding someone already in the org. | Treat as success in UI. |
| `ORGANIZATION_MEMBER_NOT_FOUND` | 404 | Target user isn't a member. | Refresh the member list. |
| `ORGANIZATION_LAST_OWNER` | 409 | Demote/remove attempt against the only OWNER-**tier** member. Counted across every role whose `baseRole` is OWNER, not just the built-in `OWNER`. | Promote another member to an OWNER-tier role first. |
| `ORGANIZATION_OWNER_CANNOT_LEAVE` | 409 | An OWNER tried to leave (payment + benefits are tied to the owner). | Transfer ownership first. |
| `ORGANIZATION_SLUG_INVALID` / `ORGANIZATION_SLUG_TAKEN` | 400 / 409 | Slug fails the regex / collides. | Fix or change the slug. |
| `ORGANIZATION_INVITATION_NOT_FOUND` | 404 | Invitation token/id unknown. | Re-issue the invitation. |
| `ORGANIZATION_INVITATION_EXPIRED` / `ORGANIZATION_INVITATION_NOT_USABLE` | 400 | Invitation expired / revoked / already accepted. | Re-issue the invitation. |
| `ORGANIZATION_INVITATION_UNAVAILABLE` | 404 | `POST /auth/organizations/invitation-preview` was given a token that cannot be accepted: unknown, expired, revoked, already used or from another Application. One answer for all of them, so a token holder learns nothing about which. | Ask the person who invited you to send a new invitation. |
| `ORGANIZATION_INVITATION_NOT_PENDING` | 409 | Resend named an invitation that was already accepted or revoked. | Invite the address again with `POST /api/v1/users/me/organizations/:id/invitations`. |
| `ORGANIZATION_INVITATION_WRONG_APPLICATION` | 401 | Invitation belongs to a different Application. | Fix the credential mix-up. |
| `ORGANIZATION_INVITATION_EMAIL_MISMATCH` | 403 | The signed-in user's email is not the address the invitation names. Invite links travel by email or chat and can be forwarded, so acceptance is bound to the invited address. | Sign in as the invited address, or have an OWNER / ADMIN re-invite the address in hand. |

### Organization roles (the org-scoped catalog)

Per (organization, end-user). See the two-axis table in
[auth.md → Roles](auth.md#roles-two-axes-and-which-one-you-want) for why these
are distinct from the application roles below.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `ORGANIZATION_ROLE_UNKNOWN` | 400 | A role name was assigned that this Application's catalog doesn't define. | `GET /users/me/organizations/roles` lists the assignable names. |
| `ORGANIZATION_ROLE_NOT_FOUND` | 404 | Editing/deleting a role name that doesn't exist. | List the catalog to confirm the name. |
| `ORGANIZATION_ROLE_NAME_INVALID` | 400 | Name fails the regex (lowercase, 2–40 chars, alphanumeric edges). | Fix the name. |
| `ORGANIZATION_ROLE_NAME_TAKEN` | 409 | Role name collision within the Application. | Pick another name. |
| `ORGANIZATION_ROLE_NAME_RESERVED` | 409 | Tried to create `OWNER`, `ADMIN` or `MEMBER` (case-insensitive). | Those three are built in; pick a distinct name and set `baseRole` to the tier you wanted. |
| `ORGANIZATION_ROLE_BUILT_IN_IMMUTABLE` | 400 | Re-tiering or deleting a built-in. | Built-ins are permanent. Create a custom role instead. |
| `ORGANIZATION_ROLE_IS_DEFAULT` | 400 | Deleting the Application's default organization role. | Mark another role default first. |
| `ORGANIZATION_ROLE_IN_USE` | 400 | Deleting a role that memberships or **pending invitations** still reference, with no `reassignTo`. | Pass `reassignTo`, which moves holders and drops the role in one transaction. |
| `ORGANIZATION_ROLE_REASSIGN_SELF` / `ORGANIZATION_ROLE_REASSIGN_TARGET_UNKNOWN` | 400 | Reassign target is the role being deleted / unknown. | Pick a valid target role. |
| `ORGANIZATION_ROLE_DISABLED` | 403 / 400 | **403** on an organization-scoped request from someone whose role has been disabled. **400** when a disabled role is assigned, or an invitation naming one is redeemed. The role stays on the membership, so re-enabling restores the holder. | Ask an operator to re-enable the role, or an OWNER to move you to another one. |
| `ORGANIZATION_ROLE_RETIER_ORPHANS_OWNERS` | 409 | Disabling a custom role, or moving it off the OWNER tier, when some organization's only owner holds it. Neither a re-tier nor a disable changes a membership row, so the per-member last-OWNER guard never runs and this is the only thing standing between the edit and an ownerless organization. | Give those organizations another OWNER-tier member first, or create a second OWNER-tier role and move them to it. |
| `ORGANIZATION_ROLE_REASSIGN_DEMOTES_OWNER` | 400 | Bulk-reassigning an OWNER-tier role to a lower tier, which would leave organizations with no owner. The per-member last-OWNER guard does not sit on this path. | Pick a target whose `baseRole` is also OWNER, or move those members individually first. |
| `NO_ORGANIZATION_ROLES` | 500 | Application has no organization roles at all (invariant breach). | Contact support. The three built-ins are seeded with the Application. |

### Application roles (the app-wide catalog)

One value per (Application, end-user), governing `EndUser.role`. Served at
`/tenant/applications/:id/application-roles`; the former `/end-user-roles` path
still works. The `END_USER_ROLE_*` codes below are **unchanged**. They are wire
contract that integrations match on, and were left alone deliberately when the
route was renamed.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `END_USER_ROLE_NOT_FOUND` / `END_USER_ROLE_UNKNOWN` | 404 / 400 | Role id/name doesn't exist in this Application. | List roles first. |
| `END_USER_ROLE_NAME_INVALID` | 400 | Name fails the regex (lowercase, 2–40 chars, alphanumeric edges). | Fix the name. |
| `END_USER_ROLE_NAME_TAKEN` | 409 | Role name collision. | Pick another name. |
| `END_USER_ROLE_IN_USE` / `END_USER_ROLE_IS_DEFAULT` | 400 | Deleting a role users still hold / the default role. | Reassign users first; change the default first. |
| `END_USER_ROLE_REASSIGN_SELF` / `END_USER_ROLE_REASSIGN_TARGET_UNKNOWN` | 400 | Reassign target is the deleted role itself / unknown. | Pick a valid target role. |
| `NO_END_USER_ROLES` | 500 | Application has no roles defined at all (invariant breach). | Contact support — seed roles are created with the Application. |

### Support mode

Operator support cases on an end-user, and the Application's capability
catalogue. Served under `/tenant/applications/:id/end-users/:euid/support` and
`/tenant/applications/:id/support-capabilities`. See
[support-mode.md](support-mode.md). Opening a case on a banned or erased
end-user answers `END_USER_BANNED` or `END_USER_ERASED`, listed above.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `SUPPORT_CASE_ALREADY_OPEN` | 409 | Opening a case on an end-user who already has one open. `details.caseId` names it. | Change the open case with `PATCH`, or end it first. |
| `SUPPORT_CASE_NOT_OPEN` | 404 | Changing a case, or adding a note to one, when none is open. | Read `GET .../support`; open a case if one is wanted. |
| `SUPPORT_CAPABILITIES_REQUIRED` | 400 | `capabilities` is empty or has more than 32 names. | Send 1 to 32 names. |
| `SUPPORT_CAPABILITY_UNKNOWN` | 400 | A name in `capabilities` is not in the Application's catalogue. | List `GET .../support-capabilities` and send names from it, or add the name first. |
| `SUPPORT_REASON_INVALID` | 400 | `reason` is blank after trimming or longer than 500 characters when opening. A request with no `reason` field answers `BAD_REQUEST`. | Send 1 to 500 characters. |
| `SUPPORT_CASE_DEVICE_NOT_FOUND` | 404 | A `deviceIds` entry does not exist or belongs to another end-user. The answer is the same for both. | List the end-user's devices and send ids from that list. |
| `SUPPORT_CASE_DEVICE_NOT_ACTIVE` | 409 | A `deviceIds` entry is released or blocked. | A case covers ACTIVE devices only. Drop the id, or have the end-user sign in on the device again (a blocked device must be unblocked first) and then send it. |
| `SUPPORT_CASE_DEVICES_EMPTY` | 400 | `POST` or `PATCH` sent `deviceIds: []`. | Send a non-empty list. To cover every device, leave the field out when opening (`POST`) or send `null` when changing (`PATCH`). On `PATCH`, leaving the field out keeps the current devices. |
| `SUPPORT_NOTE_INVALID` | 400 | `POST .../support/notes`: `body` is blank after trimming or longer than 2000 characters. A request with no `body` field answers `BAD_REQUEST`. | Send 1 to 2000 characters. Split a longer note into several. |
| `SUPPORT_CAPABILITY_NAME_INVALID` | 400 | A catalogue name fails `^[a-z0-9]+(?:[._-][a-z0-9]+)*$` or is longer than 64 characters. | Fix the name. |
| `SUPPORT_CAPABILITY_NAME_TAKEN` | 409 | The catalogue already has that name. | Use the existing entry, or pick another name. |
| `SUPPORT_CAPABILITY_NOT_FOUND` | 404 | No catalogue entry has that name. | List the catalogue first. |
| `SUPPORT_CAPABILITY_IN_USE` | 409 | Deleting a capability an open case still uses. | Remove it from those cases or end them, then delete. |
| `SUPPORT_CAPABILITY_LIMIT` | 409 | The catalogue already holds 100 names. | Delete one that is no longer used. |

### Webhooks

Two directions — see the "Webhooks — two directions" section of [billing.md](billing.md) for the distinction.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `WEBHOOK_RAW_BODY_MISSING` | 400 | Internal — `fastify-raw-body` wasn't configured for the route. | Server bug; report it. |
| `WEBHOOK_SIGNATURE_MISSING` | 401 | Inbound provider webhook (Stripe) arrived with no `stripe-signature` header. | Point the provider at the correct Rekey endpoint; don't proxy through anything that strips headers. |
| `WEBHOOK_SIGNATURE_INVALID` | 401 | Provider webhook signature didn't validate against the configured secret. | The webhook secret in the panel must match the provider dashboard's signing secret. |
| `WEBHOOK_SOURCE_ADDRESS_REFUSED` | 401 | A Tebex webhook's signature verified, but the address Rekey vouches for as its sender is not one of the two Tebex documents (18.209.80.3, 54.87.231.232). Checked only when the sender's address can be vouched for; the signature is always the authentication. | Behind a proxy, set `API_PROXY_SECRET` and `API_PROXY_HOPS` so the API reads the sender from `X-Forwarded-For` rather than taking the proxy for it. A private or loopback peer is never checked. |
| `WEBHOOK_VERIFICATION_UNAVAILABLE` | 503 | PayPal's signature-verification call did not answer in time, so Rekey **could not tell** whether the signature was good. Deliberately not `WEBHOOK_SIGNATURE_INVALID` — telling PayPal a signature was bad when the real fault is that we could not reach PayPal to ask is how an endpoint gets disabled for an outage. Still fail-closed: the event is not processed. | Transient; PayPal retries. If it persists, check PayPal's status and this deployment's egress to `api-m.paypal.com`. |
| `WEBHOOK_PAYLOAD_INVALID` | 400 | PayPal webhook body isn't a recognisable event; or an external billing event fails envelope validation (the message names the first failing field). Stored nowhere. | Check the provider configuration; for the external provider, fix the field named and resend. |
| `WEBHOOK_SIGNATURE_STALE` | 401 | An external billing event's `t`, or a Dodo Payments event's `webhook-timestamp`, is more than five minutes from the server clock. The HMAC may well be correct; the delivery is refused so a captured body cannot be replayed later. | Sign at send time with the current unix time; synchronise the sending host's clock. |
| `WEBHOOK_APPLICATION_MISMATCH` | 400 | An inbound provider event named a different Application than the credential that signed it. Nothing is applied and the reason is recorded on the event's receipt. Expected when two Applications share one Stripe account: each endpoint receives the other's events (see docs/billing.md, Applications sharing one Stripe account). | Point the provider at the route for the Application whose webhook secret signs its events. |
| `WEBHOOK_MODE_MISMATCH` | 409 | A provider event that states its mode (Stripe `livemode`) contradicted the test/live mode of the credential that verified it. Recorded on the receipt's `processingError` and not applied; the receipt stays unprocessed, so the provider's retry is re-attempted. | Save credentials in the event's mode, or the signing secret of the endpoint in the credential's own mode. The provider's next retry then applies the event. |
| `BILLING_REFUND_EXCEEDS_PAYMENT` | 200 (receipt note) | Not an HTTP error. An inbound `payment.refunded` would take the payment's refunded total past its amount. Recorded on the receipt's `processingError`; the payment is unchanged. | Check the refund in your billing system: each `payment.refunded` carries the amount of that one refund, not a running total. |
| `WEBHOOK_ENDPOINT_NOT_FOUND` | 404 | Outbound-webhook endpoint id unknown in this Application. | List the Application's webhook endpoints. |
| `WEBHOOK_ENDPOINT_LIMIT_REACHED` | 400 | The Application already has 100 webhook endpoints, the most one may have. Every event fans out to at most 100 endpoints, so another would never receive anything. | Delete endpoints you no longer use, or subscribe one endpoint to more event types. |
| `WEBHOOK_URL_UNSAFE` | 400 | Outbound webhook URL points at a private/loopback address (SSRF guard). | Use a publicly routable HTTPS URL. |
| `WEBHOOK_PROVIDER_UNKNOWN` | 404 | The `/webhooks/billing/<provider>` path segment isn't a registered provider. | Fix the webhook URL at the provider. |
| `WEBHOOK_APPLICATION_UNRESOLVED` | 401 | An inbound provider webhook arrived on a URL with no Application slug, so it can't be attributed. | Point the provider at the per-Application endpoint (`…/webhooks/billing/<provider>/<appSlug>`). |
| `WEBHOOK_DELIVERY_NOT_FOUND` | 404 | Manual retry targeted a delivery id that isn't on this endpoint (or already succeeded). | List deliveries and retry a PENDING/FAILED row. |

### Support portal

Refusals of a support-level grant (`APP_SUPPORT`, `APP_SUPPORT_SENIOR`), and the
portal's own lookups. See [support-portal.md](support-portal.md).

| Code | Status | When | Fix |
|---|---|---|---|
| `SUPPORT_PORTAL_NOT_FOUND` | 404 | No support portal at this slug for the caller: unknown, a disabled Application, or the caller is not in its workspace. The public look-up also answers it for a portal that is switched off. | Check the address, or ask an owner or admin for access. |
| `SUPPORT_PORTAL_NO_LEVEL` | 403 | Finding a portal (`GET /tenant/support-portal/resolve`) or signing in to it from the panel: the caller is in the workspace but may not use this portal. Owners, admins, `APP_ADMIN` and the two support levels may; a portal-only account only by its support level. No `details`, and the same answer whether the portal is on or off. | Ask an owner or admin for a support level on the Application. |
| `SUPPORT_PORTAL_DISABLED` | 403 | The support portal is switched off for the Application, so a support grant reaches nothing on it. From `resolve` and the panel sign-in, answered only to someone who could use the portal, with `details.portalName` (the portal's public title). | An owner or admin switches it on in the Application's Settings, Support portal page. |
| `SUPPORT_HANDOFF_INVALID` | 401 | `POST /tenant/auth/support-handoff`: the sign-in code from the panel is unknown, expired (60 seconds), already used, for another portal, or the state does not match the one it was issued for. Also when the panel session that asked for it has ended, and for a code sent in a URL instead of a form post. A failed attempt spends the code. | Start the sign-in again from the portal ("Sign in another way"). |
| `SUPPORT_SESSION_REQUIRED` | 403 | A support grant was used with a personal access token or an MCP client. | Sign in to the support portal. |
| `SUPPORT_MFA_REQUIRED` | 403 | The Application requires a second factor for support access and the caller has neither TOTP nor a passkey. | Set up two-factor sign-in or a passkey, then try again. |
| `SUPPORT_ACTION_NOT_ALLOWED` | 403 | The caller's support level does not hold this action, or the route carries no support action. | Ask an owner or admin to do it, or to add the action to the level. |
| `SUPPORT_REASON_REQUIRED` | 400 | The Application requires a reason for every support action and the request carried none, a blank one, or one longer than 500 characters. | Send it percent-encoded in `X-Rekey-Support-Reason`. |
| `SUPPORT_PORTAL_ONLY` | 403 | The caller's membership is a support agent's (`kind: SUPPORT`) and the route is not one of its own account routes or a route of one Application. Also every request made with a personal access token or over MCP by such a membership, creating a token for it, creating a workspace from such an account, and approving an MCP connection for a workspace where the account is a support agent (`POST /tenant/mcp/oauth/grant`). The MCP token endpoint answers the OAuth error `invalid_grant` instead, with a description that starts with this code. | Use the support portal. To use the panel or the API, an owner or admin makes the person a workspace member (`PUT /tenant/workspace/members/:id/kind`). |
| `SUPPORT_MEMBERSHIP_GRANT_ROLE` | 409 | Setting a grant other than `APP_SUPPORT` / `APP_SUPPORT_SENIOR` on a membership whose panel access is support portal only (`kind: SUPPORT`), or resending such an invitation with one. | Make the person a workspace member first, then set the grant. For an invitation, revoke it and send a new one. |
| `SUPPORT_MEMBERSHIP_ROLE` | 409 | Changing the role of a support portal only membership to anything but `MEMBER`, or making an owner or admin support portal only. | A support portal only membership is always a Member. Change the kind or the role first, whichever applies. |
| `SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS` | 409 | Making a member support portal only while they hold a grant other than a support level. | Remove or change those grants, then try again. |

### Operator workspaces & sessions (panel)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `TENANT_SESSION_MISSING` | 401 | Tenant route called without an `Authorization` bearer. | Sign in to the panel / send the operator access token. |
| `TENANT_SESSION_INVALID` | 401 | Operator JWT bad / expired / signed wrong, or the account no longer exists. | Refresh or sign in again. |
| `TENANT_MEMBERSHIP_REVOKED` | 403 | Operator was removed from the workspace after the JWT (or PAT) was issued. | Ask a workspace OWNER/ADMIN to re-invite. |
| `TENANT_ROLE_INSUFFICIENT` | 403 | Operator's role can't perform this action (e.g. MEMBER trying to invite). | Requires a higher workspace role. |
| `NO_TENANT_MEMBERSHIPS` | 403 | Operator account exists but isn't a member of any workspace. | Accept an invitation or create a workspace. |
| `NOT_A_MEMBER` | 403 | switch-workspace targeted a tenant the user doesn't belong to. | Pick a workspace from the memberships list. |
| `TENANT_USER_NOT_FOUND` | 404 | Operator account lookup miss. | Check the id. |
| `WORKSPACE_NAME_INVALID` | 400 | Workspace name not 2–80 characters. | Fix the name. |
| `WORKSPACE_CREATION_DISABLED` | 403 | This deployment sets `WORKSPACE_CREATION=disabled`, so a signed-in operator cannot create additional workspaces. Creation only — switching, listing and renaming are unaffected. | Ask the deployment administrator to create the workspace, or set `WORKSPACE_CREATION=open` (the default) and restart the API. |
| `INVITE_TARGET_ALREADY_MEMBER` | 409 | Inviting someone already in the workspace. | Treat as success in UI. |
| `INVITATION_NOT_FOUND` / `INVITATION_REVOKED` / `INVITATION_ALREADY_ACCEPTED` / `INVITATION_EXPIRED` / `INVITATION_NOT_USABLE` | 404 / 400 | Invitation lookup or consumption failures. | Re-issue the invitation. |
| `INVITATION_EMAIL_MISMATCH` | 403 | Invitation was issued to a different email than the accepting account. Also returned for a workspace-bound operator invite (`rp_opinv_…`) accepted by another address. | Sign in with the invited address. |
| `MEMBERSHIP_NOT_FOUND` | 404 | Member-management target id is wrong. | Refresh the member list. |
| `CANNOT_REMOVE_LAST_OWNER` | 400 | Remove or demote attempt against the only OWNER of a workspace. | Promote someone else first. |
| `APP_ACCESS_DENIED` | 403 | A MEMBER's per-application grant (APP_VIEWER / APP_BILLING) doesn't allow this action on the granted Application. | Ask an OWNER/ADMIN to raise the grant (PUT /tenant/workspace/members/:id/grants). Note: an app the member holds NO grant for returns 404 `APPLICATION_NOT_FOUND`, not 403. |
| `APP_GRANT_MEMBER_ONLY` | 400 | Tried to set a per-application grant on an OWNER/ADMIN membership. | Grants only scope MEMBER roles — OWNER/ADMIN already have full access. Demote to MEMBER first if scoping is wanted. |
| `APP_GRANT_NOT_FOUND` | 404 | Deleting a grant that doesn't exist on that membership. | List grants via GET /tenant/workspace/members/:id/grants. |
| `MAGIC_LINK_TOKEN_INVALID` / `MAGIC_LINK_TOKEN_USED` / `MAGIC_LINK_TOKEN_EXPIRED` | 401 | Operator magic-link token failures (note: end-user codes drop the `_TOKEN`). | Request a new link. |
| `OPERATOR_NOT_FOUND` | 404 | Granting workspace access named an email with no operator account. This route grants access to an **existing** operator; it does not create one. | Have them register first, or send a workspace invitation instead. |

### Operator personal-access-tokens (PATs)

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `OPERATOR_TOKEN_INVALID` | 401 | PAT missing, invalid, revoked, or expired. | Mint a new PAT in the panel. |
| `OPERATOR_SCOPE_INSUFFICIENT` | 403 | PAT lacks the scope this action requires (e.g. `keys:mint`). | Mint a PAT with the right scope — default-deny by design. |
| `OPERATOR_SCOPE_UNKNOWN` | 400 | Operator token (PAT) creation named a scope that does not exist. Nothing is minted. | Use only `read`, `applications:write`, `keys:mint`, or omit `scopes` for a read-only token. `details.unknown` lists the rejected entries and `details.valid` the allowed ones. |
| `OPERATOR_TOKEN_EXPIRY_IN_PAST` | 400 | `expiresAt` already passed. | Pass a future timestamp or omit. |
| `OPERATOR_TOKEN_LIMIT_REACHED` | 400 | Operator already has the max active PATs. | Revoke unused tokens first. |
| `OPERATOR_TOKEN_NOT_FOUND` | 404 | PAT id unknown. | List your tokens. |

### Operator registration & invite keys

Gates who may create an operator account on this deployment — `OPERATOR_SIGNUP_MODE` is `open`, `invite`, or `closed`.

| Code | HTTP | When | How to handle |
|---|---|---|---|
| `OPERATOR_SIGNUP_CLOSED` | 403 | `OPERATOR_SIGNUP_MODE=closed` — no new operator accounts at all. | Sign in with an existing account, or ask the deployment administrator to open sign-up. |
| `OPERATOR_INVITE_REQUIRED` | 403 | `OPERATOR_SIGNUP_MODE=invite` and the sign-up carried no `inviteKey`. | Pass an invite key minted by the deployment administrator, or the token from a workspace invitation link (the person joins that workspace). |
| `OPERATOR_INVITE_INVALID` | 403 | The presented invite key is unknown or revoked. | Check the key, or ask for a fresh one. |
| `OPERATOR_INVITE_EXPIRED` | 403 | The invite key is past its `expiresAt`. | Ask for a fresh key. |
| `OPERATOR_INVITE_USED` | 409 | Each invite key creates exactly one operator; this one already did. | Ask for a fresh key. |
| `OPERATOR_INVITE_NOT_FOUND` | 404 | Admin invite management — no invite with that id. | Check the id against `GET /api/v1/admin/operator-invites`. |
| `OPERATOR_INVITE_ALREADY_USED` | 409 | Revoking an invite that has already created an operator. | Manage the resulting operator account instead. |
| `OPERATOR_INVITE_EXPIRY_IN_PAST` | 400 | Minting an invite with an `expiresAt` already in the past. | Pass a future timestamp, or omit it for a non-expiring key. |
| `OPERATOR_INVITE_EMAIL_MISMATCH` | 403 | Sign-up (password or OAuth) presented an invite key bound to a workspace for a different email. Nothing was created and the key is still usable. | Sign up with the email address the invite was sent to. |
| `OPERATOR_INVITE_TENANT_REQUIRED` | 400 | Minting an invite with `email` or `role` but no `tenantId`. Those two only mean something on a workspace-bound key. | Pass `tenantId` with them, or drop both for a key that creates a new workspace. |
| `OPERATOR_INVITE_EMAIL_REQUIRED` | 400 | Minting an invite with `tenantId` but no `email`. A workspace-bound key is redeemable only by one address. | Pass `email` with `tenantId`. |
| `WORKSPACE_NAME_REQUIRED` | 400 | Operator sign-up with no `workspaceName` and no invite key bound to an existing workspace, so there is a workspace to create and nothing to call it. | Pass `workspaceName` (1 to 120 characters). |

### SDK client-side codes (`@rekey.dev/node`)

Raised locally by the SDK before any network call:

| Code | When | How to handle |
|---|---|---|
| `CONFIG_MISSING_API_URL` | Constructor — `apiUrl` was empty. | Set `REKEY_URL`. |
| `CONFIG_INVALID_SECRET_KEY` | Constructor — `secretKey` didn't start with `rp_`. | Use the Application secret key, not the admin key or public key. |

Add new codes here when you introduce them. The list is the spec for client compatibility.
