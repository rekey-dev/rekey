# Upgrading to 3.0

This page takes a deployment and its integrations from **2.4.x** to
**3.0.0**. Follow it from the top and you end on a working 3.0.0.

Most of 3.0 is new and off until you use it: offline licence files, releases
and update checks, app data, referral programs, Dodo Payments and Tebex. What
needs work on an upgrade is short: Node 24 on the API, fifteen migrations, a
removed dashboard, twelve metrics routes that are now off by default, emailed
link addresses without `{token}` that are now refused, stricter portal logo
and accent rules, two more Razorpay webhook events, and full refunds
that now end the one-time purchase they paid for. The full list of changes is in
[CHANGELOG.md](../CHANGELOG.md#300).

2.5.0 was never published on its own; its changes ship in 3.0.0. Read the
2.5.0 section of the changelog as well. Its migrations run in the same
`prisma migrate deploy`, so you go straight from 2.4 to 3.0.

The examples use `api.acme.example` for the API. Put your own in its place.

## Who needs to do what

| If you | Read |
|---|---|
| Self-host | [Before you start](#before-you-start), [Runtime](#runtime), [Database](#database), [Removed: the super-admin dashboard](#removed-the-super-admin-dashboard), [Deploy and verify](#deploy-and-verify) |
| Read `/api/v1/admin/metrics/*` from monitoring or a script | [Metrics routes are off by default](#metrics-routes-are-off-by-default) |
| Send `verifyUrl`, `resetUrl`, `signInUrl` or `confirmUrl` | [Emailed link addresses need `{token}`](#emailed-link-addresses-need-token) |
| Sell credit packs or lifetime licences, or use Razorpay | [A full refund ends a one-time purchase](#a-full-refund-ends-a-one-time-purchase) |
| Set a portal logo or accent colour | [Portal logo and accent rules](#portal-logo-and-accent-rules) |
| Register releases or read the update feed | [Releases have a format and a state](#releases-have-a-format-and-a-state) |
| Use the hosted service and only the SDKs | [Upgrade the SDKs](#upgrade-the-sdks), and the sections above that match what your code calls |

## Before you start

**1. Back up the database.** With the bundled Postgres in
`docker-compose.prod.yml`:

```bash
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U rekey -d rekey -Fc > rekey-$(date +%F).dump
```

On a managed database, take a snapshot the way your provider does it. The
dump is your way back: see [Rolling back](#rolling-back).

**2. Note the version you are on.**

```bash
curl -fsS https://api.acme.example/health/live
```

**3. Plan the order.** The migrations, then the API, the panel and the portal
together, then the `@rekey.dev/*` packages in your own apps.

## Runtime

The API needs **Node 24**. It signs licence files with ML-DSA-65, which Node
24 provides natively. On Node 22 the API still starts, but
`/.well-known/license-file-keys.json` and `POST /api/v1/licenses/refresh`
fail, and `POST /api/v1/licenses/verify` answers without a `licenseFile`.

The Docker image already builds on Node 24. From a source checkout, switch
your runtime before you start the 3.0 API. The published SDK packages still
run on Node 22.

New environment variables are all optional:

| Variable | What it does |
|---|---|
| `ADMIN_DEPLOYMENT_METRICS_ENABLED` | Turns the twelve metrics routes back on. See below |
| `RELEASE_STORAGE_S3_ENDPOINT`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_REGION` | A private bucket where every Application without its own can upload installers. Set the first four together or none: a partial set stops the API at boot |
| `RELEASE_STORAGE_MANIFEST_BUCKET`, `RELEASE_STORAGE_MANIFEST_PUBLIC_URL` | A second, public bucket for copies of the signed update manifests. Both or neither, and never the installer bucket. They need the four installer-bucket variables too: set without them, the API stops at boot |
| `RELEASE_STORAGE_MAX_FILE_BYTES`, `RELEASE_STORAGE_MAX_APPLICATION_BYTES` | Ceilings for managed storage: 2 GiB per file and 10 GiB per Application by default |

[docs/releases.md](releases.md) has the bucket setup and its CORS rule.

## Database

3.0 has fifteen migrations, from `20261211100000_license_file_key_sets` to
`20261217193859_release_signing_key`. Thirteen only add tables, types,
columns and indexes. Two change existing objects:

- `20261213114307_release_states_formats_download_access` replaces the unique
  index on releases with one that includes the new `format` column, and marks
  every existing release `PUBLISHED`.
- `20261216233904_referral_ledger_restrict_deletes` changes three referral
  foreign keys from cascade to restrict. The referral tables are new in 3.0,
  so on a 2.4 database they are empty.

The `api` container runs `prisma migrate deploy` when it starts. From a source
checkout, run it yourself before starting the API:

```bash
pnpm db:migrate:deploy
```

## Removed: the super-admin dashboard

`apps/admin` and its `admin-runtime` Docker target are gone. If you built or
ran it, drop that build and its container. The operator panel shows a
workspace's applications, users, billing, webhooks and audit log, and the
operator MCP server ([docs/mcp.md](mcp.md)) reads the same data for an agent.

`/api/v1/admin/*`, `SUPER_ADMIN_KEY` and `ADMIN_IP_ALLOWLIST` are unchanged, so
bootstrap and the CLI work as before.

## Metrics routes are off by default

These twelve routes answer 404 unless the API runs with
`ADMIN_DEPLOYMENT_METRICS_ENABLED=true`:

`GET /api/v1/admin/metrics/` `overview`, `services`, `retention`,
`applications`, `security-events`, `api-requests`, `webhook-events`,
`webhook-deliveries`, `webhook-endpoint-health`, `credit-liability`,
`locked-accounts` and `email-deliverability`.

If your monitoring reads one of them, set the variable. They are also left out
of the published OpenAPI document; with the variable set, your own `/docs`
lists them. `tenants`, `end-users`, `tenant-users`, `subscriptions`,
`payments`, `payments-by-app` and `billing-outbox` are unchanged.

## Emailed link addresses need `{token}`

`verifyUrl`, `resetUrl`, `signInUrl` and `confirmUrl` without the `{token}`
placeholder are refused with `AUTH_URL_INVALID`. Before, they were accepted and
the email went out with a link that carried no token, so those emails were
already broken. Add the placeholder:

```text
https://app.acme.example/reset?token={token}
```

[docs/auth.md](auth.md#where-emailed-links-go) lists each field, its default
page and where the token goes.

## A full refund ends a one-time purchase

When a payment's settled refunds reach its full amount, and that payment
bought a credit pack or a licence that is not timed, Rekey now:

- cancels the purchase (`subscription.canceled`),
- revokes the licences it issued,
- takes back the credits it granted (`credit.adjusted`, reason `REFUND`), even
  below zero. A negative balance refuses every consume with
  `CREDITS_INSUFFICIENT` until it is topped up.

A partial refund, a chargeback, and a refund of a renewing subscription's
payment end nothing, as before. If your app handles `subscription.canceled`
or `credit.adjusted`, check that it copes with these coming from a refund.

On **Razorpay**, add `refund.processed` and `refund.failed` to your webhook in
the Razorpay dashboard. Without them a Razorpay refund never settles in Rekey.

See [docs/billing.md](billing.md#refunds).

## Portal logo and accent rules

A portal logo must be an https address and not SVG; an accent colour must be
six-digit hex with white text on it at a contrast of 4.5:1 or better. A stored
logo on http or in SVG is no longer shown. A stored value that breaks a rule
stays until that field is next saved, and is then refused with
`PORTAL_LOGO_URL_INVALID` or `PORTAL_ACCENT_COLOR_INVALID`. Save an https PNG,
JPEG or WebP.

## Releases have a format and a state

If you registered releases on a 3.0 preview build:

- Existing releases become `PUBLISHED`.
- `format` (`exe`, `msi`, `dmg`, `zip`, `pkg`, `appimage`, `deb`, `rpm`,
  `apk`, `aab`, `tar.gz`, `other`) is read from the file extension when not
  sent, and is part of what identifies a release. One version can carry
  several formats for the same platform and architecture, so the
  electron-updater feed and `GET /api/v1/users/me/releases` can list more than
  one file per architecture. Pick by `format`.
- A `version` with build metadata (`1.4.0+build.7`) is refused with
  `RELEASE_VERSION_BUILD_METADATA`.

## Upgrade the SDKs

All `@rekey.dev/*` packages move to 3.0.0 together:

```bash
pnpm add @rekey.dev/node@3 @rekey.dev/react@3 @rekey.dev/nextjs@3
```

Add only the packages you already use. The SDKs gain releases, referrals and
release-document verification; nothing they had in 2.4 was removed.

## Deploy and verify

1. Deploy the API, the panel and the portal together.
2. Check the API is healthy and on 3.0.0:

   ```bash
   curl -fsS https://api.acme.example/health
   curl -fsS https://api.acme.example/health/live
   ```

3. Check licence file signing works, which also proves the Node version:

   ```bash
   curl -fsS https://api.acme.example/.well-known/license-file-keys.json
   ```

   A list of keys means it works. An error here usually means the API runs on
   Node 22.

## Rolling back

Rolling back means restoring the dump from [Before you start](#before-you-start)
and deploying 2.4 again. A 2.4 API does not know the new release index or the
new tables, and anything written after the upgrade (licence files, releases,
referral ledger entries) is lost with the restore.

## Sign-ups through a secret key

A backend that signs end users up with the secret key is now limited per
visitor when it sends `X-Rekey-Client-Ip` (10 a minute each), and per key when
it does not (120 a minute, `RATE_LIMIT_SIGN_UP_KEY_MAX`). Before, every sign-up
from one backend shared a single 10 a minute bucket for its server address, so
most backends get more room, not less. A bulk import that signs up more than
120 accounts a minute without naming visitors should raise
`RATE_LIMIT_SIGN_UP_KEY_MAX` for the job.
