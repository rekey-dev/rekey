# Deploying Rekey (Dokploy)

Deploys the API + operator panel + customer self-service billing portal from
`docker-compose.prod.yml`, each on a hostname **you** supply. Postgres + Redis
are bundled in the compose.

On Render instead? `render.yaml` is a Blueprint for the same three apps on
Render Postgres and Key Value: see [docs/deploy-render.md](docs/deploy-render.md).

On one plain server, AWS or Azure, with no Dokploy? [docs/deploy-single-server.md](docs/deploy-single-server.md)
runs this same compose file behind its own Traefik. On Railway:
[docs/deploy-railway.md](docs/deploy-railway.md).

The examples below use `api.example.com` / `panel.example.com` /
`portal.example.com`. Substitute your own throughout — nothing in the compose
file has a default hostname, and it will refuse to run until you set all three.

## 0. Prerequisites (you)
- **DNS** — A records → the Dokploy host IP, before deploying (Let's Encrypt needs them):
  - `api.example.com`, `panel.example.com`, `portal.example.com`.
- **Git source** — connect the repo to Dokploy (GitHub App or deploy key) if private.
- **Hostnames + secrets** — fill in `.env.production` (see `.env.production.example`):
  ```sh
  echo "API_HOST=api.example.com"
  echo "PANEL_HOST=panel.example.com"
  echo "PORTAL_HOST=portal.example.com"
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
  echo "REDIS_PASSWORD=$(openssl rand -hex 24)"
  echo "JWT_SECRET=$(openssl rand -hex 32)"
  echo "ENCRYPTION_KEY=$(openssl rand -hex 32)"
  echo "SUPER_ADMIN_KEY=$(openssl rand -hex 32)"
  ```
  `API_HOST` is not cosmetic: it is the origin Rekey registers with
  Stripe/PayPal as the destination for **your** payment webhooks, and the issuer
  it advertises for operator-MCP OAuth. Set it to a host you control.

## 1. Create the Dokploy project + compose service
- Project: **Rekey** (production environment).
- Add a **Compose** service:
  - Source: your fork/clone of the repo, branch `main`.
  - Compose path: `docker-compose.prod.yml`.
- Paste the hostnames and generated secrets into the service **Environment**.

## 2. Domains
On the Compose service, add domains (Dokploy wires Traefik):
| Host | Service | Port |
|---|---|---|
| `api.example.com` | `api` | 3030 |
| `panel.example.com` | `panel` | 3031 |
| `portal.example.com` | `portal` | 3050 |
HTTPS on, Let's Encrypt. (The compose also carries Traefik labels as a fallback.)

The `portal` service needs no per-app secret — it's the hosted multi-app portal
(see "Customer portal" below). If you don't want one, delete the service and its
three `PORTAL_HOST` references, as the note on it in the compose file explains.

### Support portal (optional)

The `support` service is the support team's portal
([docs/support-portal.md](docs/support-portal.md)). It is behind a compose
profile, so a deployment that does not ask for it is unchanged. To run it:

1. Point a DNS record for the portal's hostname at the server.
2. Add to the environment:
   ```sh
   echo "COMPOSE_PROFILES=support"
   echo "SUPPORT_HOST=support.example.com"
   echo "SUPPORT_PROXY_SECRET=$(openssl rand -hex 32)"
   echo "SUPPORT_PORTAL_URL=https://support.example.com"
   ```
3. Redeploy. On Dokploy, add a domain for the `support` service on port
   `3051` if you route by Dokploy domains rather than the compose labels.

`SUPPORT_PORTAL_URL` must be the exact origin the portal is served from:
`https`, the same host, no path, and not an address that redirects. The
panel's sign-in hand-off posts to it under a Content-Security-Policy that
allows that origin only, so a redirect to another origin (http to https, a
bare domain to `www`) stops the sign-in. The portal must be served over HTTPS
in production: its sign-in state cookie is a `__Host-` cookie, which a browser
keeps only over HTTPS. Running more than one `api` instance needs Redis
(`REDIS_URL`), which the compose file provides: the hand-off codes live there.

The release that adds it carries one additive migration (two grant values and
one column with a default), so the redeploy needs no maintenance window. A later migration in the same
release revokes the personal access tokens and MCP connections of members
whose panel access is support portal only (they could not use them anyway;
see the CHANGELOG). The
portal does nothing for an Application until an owner or admin switches it on
in **Panel → Application → Support team**. To take it away again, remove
`support` from `COMPOSE_PROFILES` and unset `SUPPORT_PORTAL_URL` (otherwise the
panel keeps showing agents an address that no longer answers), then redeploy;
grants, bans and history stay.

Inviting a support agent who has no account yet needs
`OPERATOR_SIGNUP_MODE=invite` (or `open`); see
[section 5](#5-close-the-doors-first-boot-had-to-leave-open).

### Installer storage (optional)

Without storage, an operator who ships a desktop app hosts each installer
somewhere else and pastes its address. With it, they upload from the panel or
the CLI. If you already have R2 or S3, set only the `RELEASE_STORAGE_*` values
([docs/releases.md](docs/releases.md#managed-storage-for-whoever-runs-the-deployment))
and skip the rest of this section.

Otherwise run the bundled MinIO, which is behind the `storage` profile:

1. Point a DNS record for the storage hostname at the server. It is public:
   browsers upload to it and customers download installers from it.
2. Add to the environment (with `support` too: `COMPOSE_PROFILES=support,storage`):
   ```sh
   echo "COMPOSE_PROFILES=storage"
   echo "STORAGE_HOST=storage.example.com"
   echo "STORAGE_ROOT_USER=rekey-storage-admin"
   echo "STORAGE_ROOT_PASSWORD=$(openssl rand -hex 24)"
   echo "RELEASE_STORAGE_S3_ENDPOINT=https://storage.example.com"
   echo "RELEASE_STORAGE_S3_BUCKET=rekey-installers"
   echo "RELEASE_STORAGE_S3_REGION=us-east-1"
   echo "RELEASE_STORAGE_S3_ACCESS_KEY_ID=rekey-api"
   echo "RELEASE_STORAGE_S3_SECRET_ACCESS_KEY=$(openssl rand -hex 24)"
   echo "RELEASE_STORAGE_MANIFEST_BUCKET=rekey-manifests"
   echo "RELEASE_STORAGE_MANIFEST_PUBLIC_URL=https://storage.example.com/rekey-manifests"
   ```
3. Redeploy. On Dokploy, add a domain for the `release-storage` service on
   port `9000` if you route by Dokploy domains rather than the compose labels.

`release-storage-init` runs once per deploy and exits. It creates both
buckets, makes only the manifest bucket public-read, creates the API's own key
(the administrator account never leaves the stack), and expires abandoned
uploads under `incoming/` after two days. MinIO clears unfinished multipart
uploads itself, and accepts browser uploads from `PANEL_URL` only. Installers live in the
`rekey_release_storage` volume: back it up with the database, as described in
[Backup, restore](#backup-restore-and-getting-your-data-out).

## 3. Deploy + migrate
- **Deploy.** Migrations run automatically — the `api` container runs
  `prisma migrate deploy` on start (idempotent), so a fresh database is migrated
  on first boot. No manual step needed for a **new** deployment.
- **Take a backup before every upgrade**
  ([how](#backup-restore-and-getting-your-data-out)). Some migrations remove
  columns, and the backup is the only way back. `deploy/vm/install.sh` takes
  one for you; no other way of deploying does.
- ⚠️ **Upgrading an existing deployment is different.** Because migrations
  self-apply on container start, a migration that needs an operator decision
  will have already run by the time you notice. Read
  [Upgrading: Application environments](#upgrading-application-environments)
  **before** you deploy a version that contains it. For 2.4.0, read
  [docs/migrating-to-2.4.md](docs/migrating-to-2.4.md) first. For 2.2.0, read
  [Upgrading: 2.2.0 migrations](#upgrading-220-migrations)
  first. It also lists the three proxy secrets `docker-compose.prod.yml`
  requires from 2.2.0 on, without which the stack will not start.
- Bootstrap the first tenant via `/api/v1/admin/*` using `SUPER_ADMIN_KEY`, or sign up at the panel.

- **After upgrading to the release with sign-in counters**, fill the last
  sign-in of existing end users once, from the stored sign-in events. It is
  batched, never overwrites a newer sign-in, and a re-run is a no-op:

  ```bash
  docker compose exec api node apps/api/dist/scripts/backfill-last-sign-in.js
  ```

  Until it runs, older users show "Never" under Last sign-in. See
  [docs/analytics.md](docs/analytics.md#backfilling-the-last-sign-in-after-upgrading).
- **After upgrading to the release with the analytics rollup**, fill its
  past days once. It writes only days that have no row yet (so a re-run is a
  no-op) and every backfilled day is a UTC day:

  ```bash
  docker compose exec api node apps/api/dist/scripts/backfill-analytics-rollup.js
  ```

  Run it soon after the upgrade: each day it waits, the oldest day of
  per-day active users falls out of the 63 the activity bits hold. It exits
  non-zero when an Application failed (logged and skipped); re-run it. The
  release's two `refresh_tokens` indexes build `CONCURRENTLY` during
  `migrate deploy`; if one is interrupted, see
  [docs/analytics.md](docs/analytics.md#daily-rollup) for the INVALID-index recovery.
- **The same release requires `INTERNAL_CALLER_SECRET`** in the `.env` of a
  `docker-compose.prod.yml` stack (API and portal); generate it with
  `openssl rand -hex 32`. See [Customer portal](#customer-portal-portalexamplecom).

## 4. Verify
- `https://api.example.com/health` → 200 with `"db":"ok","redis":"ok"`. Point an
  uptime monitor at it: [docs/monitoring.md](docs/monitoring.md) says what each
  health endpoint means and what they do not cover.
- `https://api.example.com/docs` → Swagger.
- `https://panel.example.com` → panel login.
- `https://portal.example.com/<slug>` → customer portal for an opted-in
  Application (see "Customer portal" below).
- Provider webhooks auto-register at
  `https://api.example.com/api/v1/billing/webhook/<provider>/<appSlug>`
  (`PUBLIC_WEBHOOK_BASE_URL` derives from `API_HOST`). Check this before you
  connect a live Stripe account — it is the URL your payment notifications go
  to, and it is the one setting where a wrong value is silently wrong.

### Email to operators

Set `SMTP_DEFAULT_HOST` and `SMTP_DEFAULT_FROM` (with `SMTP_DEFAULT_USER` and
`SMTP_DEFAULT_PASSWORD` if the server needs a login) so the panel can send
password resets, team invitations and alerts. They never carry a product's mail
to its customers. `RESEND_DEFAULT_API_KEY` and `RESEND_DEFAULT_FROM` take
precedence, and those do carry the mail of every product without its own
provider. The API refuses to start on half a configuration. Once either is set,
an operator who has not confirmed their email address must do so before creating
API keys or other credentials. Without email, a super-admin can create a
password-reset link: [Locked out, with no email](docs/deploy-single-server.md#locked-out-with-no-email).

## 5. Close the doors first boot had to leave open

Two settings default to open because first boot needs them to, and stop being
correct the moment the deployment is reachable by anyone who isn't you. Neither
is changed for you.

**`OPERATOR_SIGNUP_MODE`** (default `open`) — anyone who can reach the API can
create an operator account and a workspace on it. Somebody has to make the first
account, and the documented path is self-serve sign-up at the panel; once yours
exists, choose one of the other two and redeploy. The API prints a `[SECURITY]`
warning at boot for as long as `open` and `NODE_ENV=production` are both true —
grep your logs for `[SECURITY]` after the first deploy.

| Mode | Who can create an operator account |
|---|---|
| `open` | Anyone. |
| `invite` | Someone holding an invitation: a teammate's workspace invitation link (Team → Invite people, or Add agent on a Support team page), or a single-use key a super-admin mints at `POST /api/v1/admin/operator-invites`. Nobody else. |
| `closed` | Nobody. Existing accounts keep signing in, but an invitation can only be accepted by someone who already has an account here. |

`invite` is the setting for a team that adds teammates or support agents by
email. `closed` stops that: a new teammate or support agent you invite cannot
create the account the invitation needs (the panel and the invitation page say
so). Choose `closed` only when every person you will ever invite already has an
account on this installation.

**`WORKSPACE_CREATION`** (default `open`) — whether a signed-in operator may
create another workspace (`POST /api/v1/tenant/workspace`). `disabled` refuses
it with `WORKSPACE_CREATION_DISABLED`; switching between, renaming and leaving
workspaces are unaffected, and first sign-up still creates the account's own
workspace unless `OPERATOR_SIGNUP_MODE` stops the sign-up itself. Set it to
`disabled` when every workspace should be one you created, for example together
with `DEFAULT_TENANT_LIMITS`. A support agent can never create a workspace in
the workspace it is an agent of, whatever this says.

**`OPERATOR_MCP_DYNAMIC_REGISTRATION`** (default `open`) — RFC 7591 registration
on the operator MCP authorization server. It has to stay open while you connect
clients by discovery (`claude mcp add --transport http`, Claude Desktop, Cursor),
because that is how they obtain a `client_id` at all. Registration hands out no
data and no token — an operator still has to approve at the panel — but it does
allowlist a **`redirect_uri` of the registrant's choosing**, which is the one
ingredient a consent-phishing link is otherwise missing. Set `disabled` once your
clients are connected: they keep working (they already hold a `client_id`), new
registrations answer `403 CLIENT_REGISTRATION_DISABLED`, and
`registration_endpoint` disappears from the RFC 8414 metadata rather than being
advertised and refused. See [docs/mcp.md](docs/mcp.md).

Also worth setting here: `ADMIN_IP_ALLOWLIST`, which gates `/api/v1/admin/*` by
source address *before* the key is examined, so a leaked `SUPER_ADMIN_KEY` alone
is not enough. Behind a proxy that **requires** `API_PROXY_SECRET` (the proxy
presents it, and only then is the forwarded client address believed). Without
it the API sees the proxy's own address, shared by everyone behind it, so a
list naming it would admit them all; rather than do that, a configured
allowlist refuses every such request with `403 ADMIN_IP_UNVERIFIABLE` and the
API says so once at boot. Set the proxy secret, or clear the allowlist. See
[docs/rate-limits.md](docs/rate-limits.md).

If any of these secrets gets out, [docs/secrets-leaked.md](docs/secrets-leaked.md)
says what each one protects and how to replace it.

## Session cookies and `Secure`

**Applies to every web app in this repo**: panel, portal, marketing, and
`@rekey.dev/nextjs` in your own app. (`apps/api` sets no cookies; it is
bearer-token only, so nothing here applies to it.)

As of 2.0.0-rc.3, `Secure` is decided **per request**, not from `NODE_ENV`:

1. `REKEY_COOKIE_SECURE=true` or `=false` wins outright, if set.
2. Otherwise the first hop of `X-Forwarded-Proto` decides — `https` ⇒ `Secure`.
3. With no forwarded proto, the `Host` decides: loopback (`localhost`,
   `127.0.0.1`, `::1`, `*.localhost`) ⇒ not `Secure`; **anything else ⇒
   `Secure`**.

It replaces a build-time answer to a request-time question. `NODE_ENV` unset, or
`staging`, or anything Next did not inline as exactly `"production"`, used to
emit session cookies with no `Secure` flag while the deployment looked entirely
healthy.

**Rule 3 is fail-secure, and that is a real trade you should know about before
you deploy.** A public hostname served over **plain HTTP** now gets its session
cookies marked `Secure`, which means the browser will not send them back and
sign-in silently does nothing. That is the intended failure: it is loud,
immediate, and one environment variable to fix, as against a cleartext session
credential that fails silently and permanently. A wrong guess should cost a
login, not a session.

The Traefik + Let's Encrypt setup on this page needs nothing — Traefik sets
`X-Forwarded-Proto: https` and rule 2 answers. Set `REKEY_COOKIE_SECURE`
explicitly only in two cases:

- `=true` — you terminate TLS somewhere that does not set `X-Forwarded-Proto`
  and the apps therefore cannot observe it. (Rule 3 already gets this right for
  any non-loopback host, so this is belt-and-braces.)
- `=false` — you deliberately serve over plain HTTP on a non-loopback host and
  accept that session cookies travel in the clear. There is no other way to get
  an insecure session cookie on a real hostname, which is the point.

`docker-compose.prod.yml` passes `REKEY_COOKIE_SECURE` through to the `panel`
and `portal` services. If you add an `admin` or `marketing` service to a compose
file of your own, add the variable to its `environment:` block — those blocks
are allowlists, and a variable that is not listed is silently not passed.

## A CDN in front of the web apps

The panel, the customer portal and the support portal send every page with
`Cache-Control: ... no-transform`. A CDN that edits HTML on the way to the
browser would otherwise break the page's hydration: Cloudflare's Email Address
Obfuscation, for one, replaces each email address in a page with a link and a
script. Cloudflare documents `no-transform` as switching that off, so nothing
needs changing in its dashboard. Two consequences: the CDN also stops
compressing those pages itself (the apps compress them), and a proxy between
the CDN and the app must not strip the header.

## Customer portal (portal.example.com)
Lives at `apps/portal` — the **hosted, multi-app** customer billing portal where
the end-users of **any opted-in** Application sign in to manage their
subscription. Builds via the `portal-runtime` Dockerfile target and ships in
`docker-compose.prod.yml` as the `portal` service (port 3050).

**One deployment, every Application.** The portal holds **no per-app secret
key**. Each app is reached at `portal.example.com/<slug>`; the portal fetches
that app's public config (`GET /api/v1/portal/config/:slug` → publishable key +
branding) and authorizes each customer with their own session token. Its only
env is `REKEY_URL` (private API URL) + `PORTAL_BASE_URL`.

Operators turn it on per-Application in **Panel → Application → Billing →
Portal** — no deploy, no key wiring. Nothing to set in Dokploy for a new app.

> The API needs `PUBLIC_PORTAL_URL` (derived from `PORTAL_HOST` in the `api`
> service env) so publishable-key calls from the portal origin are allowed and
> portal password-reset links are accepted. It must be the same origin as the
> portal's `PORTAL_BASE_URL`; if you override one, override both.

> `INTERNAL_CALLER_SECRET` must be set, to the same value, on the API and the
> portal (in `docker-compose.prod.yml` both read it from `.env`, and compose
> refuses to start without it). It is how the API knows a sign-in came through
> the portal and believes the visitor's browser and country the portal
> forwards; without it every portal sign-in is recorded as the portal server
> (`node`, platform `server`). See [docs/analytics.md](docs/analytics.md).

Operators who want to **self-host** their own single-app portal should follow
`docs/portal.md`. (A worked reference app previously lived at
`examples/portal`; the examples were removed pending a rebuild.)

## Database load: connection pool and caches

For measured capacity and what to change at what scale, see
[docs/scaling.md](docs/scaling.md).

### Sizing `DATABASE_POOL_SIZE`

Each API process holds up to `DATABASE_POOL_SIZE` Postgres connections (default
**20**), applied to `DATABASE_URL` as `connection_limit`. A request that finds
every connection busy waits `DATABASE_POOL_TIMEOUT_SECONDS` (default 10) and
then fails. The same pool serves the HTTP handlers, the outbound-webhook worker
and the periodic jobs. Webhook delivery runs up to 50 sends at once per
replica, but holds no connection while it waits on a receiver, and its
database statements use at most half the pool (up to 10 connections), so the
other half always stays free for requests.

The ceiling is the database, not the API:

```
replicas x DATABASE_POOL_SIZE  <=  max_connections - reserved - headroom
```

- `max_connections` is whatever the server reports: run `SHOW max_connections;`
  against the database the API uses. On Neon it follows the compute size, so
  check it again after resizing, and read it on the endpoint in `DATABASE_URL`
  (a `-pooler` endpoint accepts far more clients than the compute behind it).
- `reserved` is `superuser_reserved_connections` (3 by default), plus any
  connections your provider keeps for itself.
- `headroom`: leave about 10 for migrations on deploy, `psql`, backups and
  anything else that connects (a second app, a BI tool).

Example: `max_connections = 100`, 2 API replicas: `(100 - 3 - 10) / 2 = 43`, so
the default of 20 per replica is safe and there is room to raise it. With 4
replicas on the same server, 20 is the most you can give each.

Raising the pool past that line does not add capacity; it moves the queue from
Prisma into Postgres, which then refuses new connections outright.

The default stays at 20. The requests that used to need the most connections at
once were the per-application stats tile (13 queries in parallel, now 1) and
the super-admin lists (3 to 5 queries per listed row, up to 1,500 at once on a
computed sort, now 3 to 5 in total). What remains fits the default with the
webhook worker busy.

### What is cached, and for how long

| Cache | Where | Lifetime | Invalidated by |
|---|---|---|---|
| Operator session, membership, grants | each API process (memory) | `OPERATOR_AUTH_CACHE_TTL_MS`, default 5s | every sign-out, session revoke, password change or reset, role, scope, grant or membership change, at once in the writing process and over Redis pub/sub in the others |
| Application to workspace | each API process (memory) | life of the process | never changes |
| Per-application overview stats (`rk:stats:app:<id>`) | Redis | 60s | billing on/off toggle; the counts may lag up to a minute |
| Super-admin overview (`rk:admin:overview`) | Redis | 60s | nothing; the rollup may lag up to a minute |

Set `OPERATOR_AUTH_CACHE_TTL_MS=0` to turn the operator cache off. The TTL is a
backstop only: it bounds how long a process that MISSED an invalidation (a
publish lost while Redis was failing) can keep admitting a revoked operator
session. A process whose subscriber is disconnected serves nothing from the
cache until it reconnects.

## Why Valkey, not Redis

The `redis` service in every compose file runs the `valkey/valkey:8.1-alpine`
image, not a Redis image. The service name and the `REDIS_URL` /
`REDIS_PASSWORD` variables are unchanged, and the URL still uses the
`redis://` scheme, because Valkey speaks the same wire protocol and none of
that is Redis-specific — only the container image changed.

Redis moved its own license off-open-source: 7.4 shipped under
RSALv2/SSPLv1, and the floating `redis:7-alpine` tag this repo used to pin
now resolves to a 7.4.x image, silently pulling a source-available license
into every fresh deploy and CI run. Valkey is the Linux Foundation's fork of
Redis 7.2, kept under BSD-3-Clause, and is protocol-compatible with ioredis
and BullMQ, which is all this codebase talks to. Nothing in `apps/api` changed
to make this work.

**Upgrading an existing self-hosted deployment starts the store empty — this
is deliberate, not a bug.** Valkey 8.x loads an RDB/AOF file written by Redis
7.2 without any conversion, but refuses to start on one written by Redis
7.4 — verified directly: Valkey 8.1 boots against a real Redis 7.2 AOF file,
and refuses a real Redis 7.4 one with `Can't handle RDB format version 12`.
Since the floating `redis:7-alpine` tag has been resolving to 7.4 since Redis
published it, most existing self-hosted volumes are already in the format
Valkey refuses, and the API refuses to boot without a reachable Redis — so
pointing Valkey at the existing volume turns this upgrade into an outage for
most installs, not a graceful in-place read.

To avoid that, the compose files mount Valkey on a **new** volume
(`rekey_valkey` in `docker-compose.yml` and `docker-compose.prod.yml`)
instead of the old `rekey_redis` volume. The old volume is declared nowhere in these files after
this change — Docker never touches it, so there is nothing for a stale RDB
format to crash. Pulling this update and restarting the stack always gets you
a clean, empty Valkey, on every install, with no version check to run first.

This datastore is a cache, queue and lockout store, not a system of record
(see the backup section below), so starting empty is safe. Concretely, on
first boot after this upgrade you lose:
- **In-flight BullMQ webhook-delivery retries** — the delayed retry jobs
  living in Redis's queue disappear. This is not permanent data loss: Postgres
  is the source of truth for webhook deliveries, and a periodic poller
  (`processDueWebhookDeliveries`, registered in `apps/api/src/app.ts`)
  re-attempts any `PENDING` row whose `nextAttemptAt` has passed — see the
  comment on `apps/api/src/modules/webhooks/webhook.service.ts` describing it
  as "the crash backstop for a row orphaned by a Redis flush". Deliveries are
  redelivered, just later than they would have been.
- **Every active account lockout** — an account mid-lockout gets a clean
  slate; the next bad attempt starts counting from zero.
- **Current rate-limit windows** — limits reset to zero for a moment.
- **In-flight PKCE state for OAuth/OIDC sign-ins** — a sign-in mid-flow when
  you restart has to be retried from the start; there is no partial-flow data
  to lose.

Nothing in Postgres is affected by any of this.

Once you've confirmed the deploy is healthy on the new volume, the old one is
safe to remove:

```bash
docker volume rm rekey_redis
```

It is not removed automatically — compose never deletes a volume it no longer
declares, so it just sits there unused until you clean it up.

## Backup, restore, and getting your data out

Everything that matters is in Postgres, plus the `rekey_release_storage` volume
if you turned on the bundled [installer storage](#installer-storage-optional).
Redis holds queue state, rate-limit counters and lockouts, all of which expire
or can be rebuilt, so it needs no backup.

**On the [single-server install](docs/deploy-single-server.md#backups) this is
done for you:** `deploy/vm/backup.sh` runs nightly and before each upgrade, and
`deploy/vm/restore.sh` puts an archive back. The commands below do the same by
hand, for a stack deployed another way. How often you run them and how long you
keep the results are yours to decide.

Every command in this section assumes the **bundled** `postgres` service from
`docker-compose.prod.yml`. If you pointed `DATABASE_URL` at a managed database
instead (Azure Database for PostgreSQL, Neon, RDS, Cloud SQL), there is no
container to `exec` into: drop the
`docker compose … exec -T postgres` prefix and run `pg_dump "$DATABASE_URL"`
from a host with a matching client version, or use the provider's own snapshots.
The rest — what is in the dump, why `ENCRYPTION_KEY` has to be backed up
separately, how to restore — is unchanged.

### Dump

```bash
# Custom format (compressed, restores selectively) — recommended.
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U rekey -d rekey -Fc > rekey-$(date +%F).dump

# Plain SQL, if you would rather read it.
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U rekey -d rekey > rekey-$(date +%F).sql
```

Two details that bite: `-T` matters, because without it compose allocates a TTY
and the dump lands corrupted; and running `pg_dump` **inside** the container
(rather than from your laptop) keeps client and server on the same Postgres
version, which is what stops a newer client emitting settings the older server
rejects on restore.

Store the result somewhere that is not the same host, and treat it as
credential material — it contains encrypted provider secrets, password hashes
and session rows.

**A dump alone is not a restorable backup.** The provider credentials, OAuth
client secrets, TOTP seeds and RS256 signing keys inside it are encrypted with
`ENCRYPTION_KEY`, which lives in your environment, not in the database. Back
that key up separately and treat losing it as losing those rows — there is no
recovery path.

Verify what you captured before you need it:

```bash
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_restore --list < rekey-2026-08-01.dump | head
```

With the bundled installer storage on, copy its volume straight after the dump.
Compose puts the project name in front of the volume's name, so look it up
first:

```bash
docker volume ls -q --filter label=com.docker.compose.volume=rekey_release_storage
docker run --rm -v <that name>:/data:ro postgres:16-alpine \
  tar -C /data -cf - . > rekey-installers-$(date +%F).tar
```

### Restore

An archive from `deploy/vm/backup.sh` goes back with `deploy/vm/restore.sh`
([how](docs/deploy-single-server.md#restore)). It holds the same `-Fc` dump, as
`rekey.dump`, so `tar -xf <archive> rekey.dump` gives you a file for the steps
below.

By hand, load the dump into a new database and swap it in once it has loaded,
so a failure part way leaves the current one alone:

```bash
# 1. Stop the API so nothing writes during the restore.
docker compose -f docker-compose.prod.yml stop api

# 2. Load the dump into a new database.
docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U rekey -d postgres -c 'CREATE DATABASE rekey_restoring OWNER rekey;'
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_restore -U rekey -d rekey_restoring --no-owner --exit-on-error < rekey-2026-08-01.dump
# (plain SQL dump: psql -v ON_ERROR_STOP=1 -U rekey -d rekey_restoring < rekey-2026-08-01.sql)

# 3. Swap it in. The old database is kept as rekey_before_restore.
docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U rekey -d postgres \
  -c 'ALTER DATABASE rekey RENAME TO rekey_before_restore;' \
  -c 'ALTER DATABASE rekey_restoring RENAME TO rekey;'

# 4. Start the API. `prisma migrate deploy` runs on boot and is a no-op when
#    the dump already carries the current schema.
docker compose -f docker-compose.prod.yml up -d --no-build --no-deps api
```

Step 3 fails while anything else is connected to the database, for example an
open `psql`; close it and run the step again. Once you are happy with the
result, remove the old database with
`docker compose -f docker-compose.prod.yml exec -T postgres dropdb -U rekey rekey_before_restore`.

Restore a dump with the Rekey version that made it, or a newer one. An older
version cannot use a newer database.

Installers copied with the command above go back into the emptied volume, with
the storage service stopped:

```bash
docker compose -f docker-compose.prod.yml stop release-storage
docker run --rm -i -v <volume name>:/data postgres:16-alpine \
  sh -c 'find /data -mindepth 1 -delete && tar -xf - -C /data' < rekey-installers-2026-08-01.tar
docker compose -f docker-compose.prod.yml start release-storage
```

The credentials in a dump only decrypt with the `ENCRYPTION_KEY` that was in
force when it was taken. If you have replaced the key since, set the old one as
`ENCRYPTION_KEY_PREVIOUS` and
[re-encrypt](docs/secrets-leaked.md#encryption_key) after restoring.

Practise this against a scratch database. A restore you have never run is a
hypothesis.

### Exporting your data

**Self-hosted:** there is nothing to ask anyone for. It is your Postgres, the
schema is in `prisma/schema.prisma`, and `pg_dump` above is the whole answer —
in the open `-Fc` or plain-SQL formats, readable by any Postgres. Want a subset
rather than everything? `pg_dump -t end_users -t subscriptions …`, or query it
directly:

```bash
docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U rekey -d rekey -c "\copy (SELECT * FROM end_users WHERE application_id = 'app_…') TO STDOUT WITH CSV HEADER" \
  > end-users.csv
```

That is the concrete form of the sovereignty claim: no export API stands
between you and your rows, because there is no need for one.

**On Rekey Cloud:** export is support-mediated. Ask us, tell us what you want
and in what shape, and we produce it. There is no self-serve export button, and
that is a deliberate choice rather than a missing feature — the Cloud database
is shared across workspaces, so a bulk extract is something a human scopes and
checks rather than an endpoint anyone can point at a tenant boundary.

## SDK publish
`@rekey.dev/node` (+ `@rekey.dev/shared-types`) publish to npm on a GitHub Release
via `.github/workflows/release.yml`. Add an `NPM_TOKEN` repo secret (npm org
`rekey`, automation token) and publish a release tagged `sdk-vX.Y.Z`.

## Upgrading: Application environments

**Applies to:** any deployment upgrading across the `app_environments_drop_data_mode`
migration (`prisma/migrations/20260729184644_…`). **Read this before deploying**
— the migration self-applies when the `api` container starts, so there is no
prompt and no confirmation step.

Two things change under you.

**1. Every existing Application becomes `DEVELOPMENT`.** The new
`applications.environment` column is additive with a `DEVELOPMENT` default, so
that going live is always a deliberate act rather than the fallback. That
default also lands on your existing rows, including the ones serving real
customers. While an Application is `DEVELOPMENT`:

- newly minted API keys carry the `rp_test_` prefix (existing keys are
  untouched and keep working — the prefix is descriptive, nothing branches on
  it).

Correct your live applications immediately after the deploy, **in SQL**:

```sql
UPDATE applications SET environment = 'PRODUCTION' WHERE slug IN ('your-app', …);
```

There is no API for this, deliberately: `environment` is write-once at creation
and no endpoint updates it (see `docs/api-keys.md` → Environments). That rule is
right for steady-state operation — going live is "create a PRODUCTION
Application" — but it has no answer for *this* one-time case, where a migration
default landed on applications that already existed and are already serving real
customers. Recreating them is not on the table, so the migration is the one
place where writing the column directly is the intended path. Do it once, right
after upgrading, and check the result:

```sql
SELECT slug, environment FROM applications ORDER BY created_at;
```

**2. Revenue numbers move.** The `mode` column is dropped from `end_users`,
`subscriptions` and `payments`, and the per-Application billing stats
(Billing Overview / revenue dashboard) no longer filter to `LIVE` — because
there is no longer a mode to filter on. If your database contains rows that
were stamped `TEST`, they now count toward MRR, active-subscription counts,
30-day revenue and the 12-month series for their Application. Nothing is lost
or double-counted; the totals simply include what they previously excluded.
Expect a one-time step in the dashboard, and reconcile against the provider
rather than against last week's screenshot.

If that matters to you, capture the old figures before upgrading:

```sql
SELECT application_id, count(*), sum(amount)
FROM payments WHERE mode = 'TEST' AND status = 'SUCCEEDED'
GROUP BY application_id;
```

The `mode` values are not recoverable after the migration runs.

## Upgrading: pre-1.1.2 environment-variable names

**Applies to:** any deployment still setting the pre-1.1.2 variable names.

1.1.2 renamed every environment variable to the `REKEY_*` prefix and kept the
old name as a fallback read. 2.0.0 removes the fallback: the panel, the admin
app, the portal, `@rekey.dev/nextjs`, the CLI and the MCP server read only
`REKEY_URL`, `REKEY_SECRET`, `REKEY_OPERATOR_TOKEN`, `NEXT_PUBLIC_REKEY_URL` and
`NEXT_PUBLIC_REKEY_PUBLIC_KEY`.

Rename the variable in every `.env` file, compose file and hosting dashboard
before deploying. The values do not change, only the key.

This one fails loudly rather than quietly: the panel returns
`PANEL_API_URL_MISSING`, the portal and
`@rekey.dev/nextjs` throw on first use, and the MCP server exits with a message
naming `REKEY_URL`. If you miss it, you get a refusal — not a service pointing
at the wrong host.

## Upgrading: `end_users` lockout columns dropped

**Applies to:** any deployment upgrading across
`prisma/migrations/20260729215440_drop_end_user_lockout_columns`. Self-applies on
`api` container start, like every other migration.

`end_users.failed_sign_in_attempts` and `end_users.locked_until` are dropped. No
action is needed and no lockout state is lost: account lockout has lived in Redis
(`bf:lock:eu:login:<appId>:<email>`, `apps/api/src/lib/brute-force.ts`) for
several releases, so every value in those columns was already a stale zero/null.
The operator panel's end-user lock badge was reading them and consequently
reported *every* account as unlocked; it now reads the limiter and is correct.

The one thing to check is **your own** tooling. If you have BI queries, retention
jobs, or dashboards that `SELECT locked_until FROM end_users`, they will error
after this migration — and if they were reporting on it, they were reporting
zeros. Repoint them at `GET /api/v1/admin/metrics/locked-accounts` (super-admin),
which enumerates the live Redis locks. That route is mounted only when the API
runs with `ADMIN_DEPLOYMENT_METRICS_ENABLED=true`; it answers 404 otherwise.

Locked accounts are, as before, invisible after a Redis flush: the locks are
TTL'd keys, not rows. That is unchanged by this migration, but worth knowing if
you flush Redis as part of a deploy — you are releasing every active lockout.

## Upgrading: 2.2.0 migrations

**Applies to:** any deployment upgrading from 2.1.x, or from a 2.2 release
candidate, to 2.2.0. The migrations self-apply on `api` container start, like
every other release. The full guide is
[docs/migrating-to-2.2.md](docs/migrating-to-2.2.md); this section is the
operations half of it.

**Take a database backup first. There is no rollback after these migrations:**
see [No rollback](#no-rollback) below.

**Set these three before you redeploy, or the stack will not start.**
`docker-compose.prod.yml` now requires `PANEL_PROXY_SECRET`, `API_PROXY_SECRET`
and `PORTAL_PROXY_SECRET`, each with no fallback, and compose refuses to render
the file while any of them is unset or empty. They are how the panel, the API
and the portal recognise the Traefik in front of them, and so the whole reason
a per-IP rate limit counts a visitor rather than a container. An empty value
used to be accepted and turned those limits off for public traffic, with one
line in the boot log as the only sign, so they are required rather than
defaulted. Generate a separate value for each:

```bash
printf 'PANEL_PROXY_SECRET=%s\nAPI_PROXY_SECRET=%s\nPORTAL_PROXY_SECRET=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
```

`docker-compose.yml`, the development stack, still starts with none of them set.

Every OTHER new setting in this release is optional and unset keeps the
previous behaviour. Read the 2.2.0 section of `CHANGELOG.md` for what changes
for operators, in particular that erasing an end-user is now workspace-owner
only.

### Before you deploy: count the rows

Most migrations in this release add a column with a constant default or a new
table, and finish instantly. The ones below rewrite existing rows or build
indexes, and hold locks while they do. Their cost depends on how big these tables are:

```sql
SELECT 'license_activations' AS t, count(*) FROM license_activations
UNION ALL SELECT 'refresh_tokens', count(*) FROM refresh_tokens
UNION ALL SELECT 'tenant_refresh_tokens', count(*) FROM tenant_refresh_tokens
UNION ALL SELECT 'security_events', count(*) FROM security_events
UNION ALL SELECT 'email_logs', count(*) FROM email_logs
UNION ALL SELECT 'webhook_deliveries', count(*) FROM webhook_deliveries;
```

With under roughly 100,000 rows in each, deploy normally. Above that, plan a
short maintenance window.

| Migration | What it does | Blocked while it runs |
|---|---|---|
| `20260902120000_devices` | Backfills `license_activations.application_id`, makes it NOT NULL, adds a device foreign key to `refresh_tokens` | Licence activation, and sign-in and refresh while the foreign key is checked |
| `20260912100000_security_event_subject` | Backfills `subject_end_user_id` on every security event, then builds an index | Inserts into `security_events` |
| `20260914100000_log_retention_indexes` | Builds three indexes | Writes to `security_events`, `email_logs` and `webhook_deliveries` |
| `20260915100000_refresh_token_session_id` | Backfills `session_id` on every row of both refresh-token tables, makes it NOT NULL, builds indexes | Sign-in and refresh, for end-users and operators |
| `20260915120000_refresh_token_session_head_index` | Builds a unique partial index on `session_id` (live rows only) on both refresh-token tables, then drops the plain `session_id` indexes | Sign-in and refresh, for end-users and operators |
| `20260915160000_email_logs_to_address_index` | Builds an index on `email_logs (application_id, to_address)` for erasure | Writes to `email_logs`, which every sent mail records |
| `20260919143000_dashboard_hot_path_indexes` | Builds indexes on `security_events (application_id, type, created_at)`, `subscriptions (application_id, status)`, and `created_at` on `end_users`, `api_request_logs` and `webhook_deliveries` | Writes to each of those tables while its own index builds (end-user sign-up, every API request log flush, webhook delivery, security events). Reads are not blocked. See [Building the five dashboard indexes by hand](#building-the-five-dashboard-indexes-by-hand) |

`20260906110000_request_log_admitted_scope` adds one column to
`api_request_logs`. The change itself is instant, but it has to wait for a lock
on a table every request writes to, and writes queue behind it while it waits.
Deploy at a quiet moment if your API is busy. `20260922120000_mcp_grant_organization`
is the same shape: it adds one nullable column to `refresh_tokens` and one to
`oauth_auth_codes`, rewrites no rows, and waits for a lock on the table every
sign-in and refresh writes to.

If your deploy keeps the old `api` container serving while the new one runs
its migrations, the old container cannot create refresh tokens once
`session_id` is NOT NULL, so sign-ins and refreshes fail until the new
container takes over. A failed refresh does not spend the token, so clients
recover on their next attempt.

### Building the five dashboard indexes by hand

`20260919143000_dashboard_hot_path_indexes` is the one migration in this
release whose cost is the index build itself rather than a row rewrite.

`prisma migrate deploy` cannot build indexes `CONCURRENTLY` (it sends the file
as one batch, which Postgres runs as a transaction). If any of the five tables
named in that row is past roughly 100,000 rows, build the indexes by hand
first, without blocking writes, then deploy normally. The migration uses `IF NOT EXISTS`, so it skips
every index you already built and nothing needs marking as applied:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "security_events_application_id_type_created_at_idx"
  ON "security_events" ("application_id", "type", "created_at");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "subscriptions_application_id_status_idx"
  ON "subscriptions" ("application_id", "status");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "end_users_created_at_idx"
  ON "end_users" ("created_at");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "api_request_logs_created_at_idx"
  ON "api_request_logs" ("created_at");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "webhook_deliveries_created_at_idx"
  ON "webhook_deliveries" ("created_at");
```

Run them one at a time (each `CONCURRENTLY` must be its own statement, outside
a transaction). If one fails part way it leaves an `INVALID` index behind:
`DROP INDEX CONCURRENTLY` it and run that line again.

### The money model migrations

The migrations named `money_v2_*` move a plan's price onto price rows. The six
numbered `20261014100001` to `20261014100006`, and `drop_unused_lockout_columns`, then drop the
columns the price rows replaced and add the constraints. The tables they
lock (`plans`, `plan_prices`, `subscriptions`, `coupons`, `applications`,
`tenant_users`) are small on any deployment, so each finishes in well under a
second.

Two of them can refuse to run. When one does, that migration has changed
nothing and the migrations before it stay applied:

- `money_v2_01_plan_default_price` refuses while any money is stored in HUF,
  TWD, ISK, UGX or MGA.
- `price_and_coupon_column_drop_checks` refuses while a plan, subscription, coupon or
  price cannot be carried to the new shape (a currency that is not a
  three-letter code is the usual cause). The message names each table, how
  many rows, and the query in
  `docs/upgrades/billing-money-model.preflight.sql` that lists them. Nothing
  is guessed for such a row.

Run the preflight before you deploy and neither will surprise you. After
correcting the rows, mark the stopped migration as rolled back with the
command its message gives, then start the `api` container again.

### Replace every API instance together

`prisma migrate deploy` runs when the new `api` container starts. An instance
of the previous version that is still serving when the migrations finish does
not work against the new schema, and it must be stopped, not left to drain:

| After this migration | What a 2.2.0-rc.7 (or older) instance still serving does |
|---|---|
| `price_and_coupon_column_drop_checks` | Nothing changes. |
| `subscription_price_snapshot_constraints` | Keeps working. It writes a subscription's three price columns together, which is what the new constraint requires. |
| `currency_lists_not_null` | Nothing changes. |
| `remove_billing_config_currency_key` | Nothing changes: it already reads `reportingCurrency`. |
| `plan_prices_live_on_price_rows` | Every request that reads or writes a plan fails with a 500: the plan catalogue, checkout, plan create and update, subscription reads that include the plan, billing stats, and provider webhooks that load a plan (the provider retries those). It cannot write a plan at all. |
| `coupon_terms_live_on_rate_and_amount_rows` | Every request that reads or writes a coupon fails with a 500: coupon preview, a checkout that names a coupon, coupon create and update. |
| `drop_unused_lockout_columns` | Every operator request fails with a 500 (the operator row is read on each one), and so does an end-user sign-in that needs a second factor. |

The first four leave the old instance working, and the three that break it run
last, one after another, so the time it spends failing is as short as the
migrations can make it. Those are failures, never wrong writes: a statement that names a dropped
column is rejected by Postgres, and the old version has no other way to write
a plan or a coupon. Stop the old instances as soon as the new one is healthy.

### No rollback

From 2.2.0 the previous images are not a rollback target. `plans.amount`,
`plans.currency`, `plans.price_per_unit_cents`, `coupons.amount_off` and
`coupons.currency` no longer exist, and no earlier API version, release
candidates included, starts serving plans or coupons without them.

To go back, restore the database backup you took before upgrading and start
the previous images against it. Everything written after the backup is lost,
so decide quickly: check `/health`, sign in to the panel, open a plan and run
`rekey doctor` straight after the upgrade.

## Upgrading an existing deployment: required datastore passwords

`docker-compose.yml` used to default Postgres to `POSTGRES_PASSWORD: rekey`
and publish both Postgres and Redis on `0.0.0.0`. That put a known-credential
database on the public internet for anyone running on a VPS without a host
firewall. Both are now bound to `127.0.0.1`, `POSTGRES_PASSWORD` and
`REDIS_PASSWORD` are **required with no fallback**, and Redis runs with
`requirepass`.

If you already have a running deployment, read this before upgrading — it is
not a drop-in.

**Redis** needs nothing but the new variable: it has no persistent auth state,
so setting `REDIS_PASSWORD` and updating `REDIS_URL` (note the leading colon,
`redis://:PASSWORD@host:6379` — Redis AUTH has no username) is enough. In-flight
webhook-retry jobs survive via the AOF volume; the DB poller backstops any gap.

**Postgres will not pick up a new password on its own.** The official image only
applies `POSTGRES_PASSWORD` when it *initialises* an empty data directory, so
your existing volume keeps the old `rekey` password and compose will start
while the API fails to authenticate. Change it inside the database instead — no
dump/restore, no downtime beyond a restart:

```bash
# 1. Generate and record the new password in .env (POSTGRES_PASSWORD),
#    and update DATABASE_URL to match.
NEW_PW=$(openssl rand -hex 24)

# 2. Rotate it in the running database, using the OLD credentials.
docker compose exec postgres \
  psql -U rekey -d rekey -c "ALTER USER rekey WITH PASSWORD '$NEW_PW';"

# 3. Put $NEW_PW into POSTGRES_PASSWORD and DATABASE_URL in .env, then:
docker compose --profile full up -d
```

Verify with `curl -sf localhost:3030/health` — it is now dependency-aware and
returns 503 naming the unreachable dependency if either credential is wrong,
instead of the old unconditional `{"status":"ok"}`.

**Health endpoints changed.** Point container/liveness probes at
`/health/live` (never touches a dependency — restarting the API cannot fix a
database outage) and load-balancer checks at `/health` or `/health/ready`.

**Behind a reverse proxy?** `X-Forwarded-For` is no longer trusted by default.
Set `TRUSTED_PROXIES` to a hop count or an IP/CIDR allowlist, or `request.ip`
— and everything keyed off it, including rate limits and lockout — will see
your proxy instead of the real client. The compose files trust only the panel
and portal by address, and recognise Traefik by `API_PROXY_SECRET`, which you
set (required by `docker-compose.prod.yml`). [docs/rate-limits.md](docs/rate-limits.md) explains
each setting and when to change it.

## Upgrading: the panel's forwarded client IP

The panel tells the API which client IP each operator request came from, and
the API rate-limits operator sign-in and token refresh on that address. The
panel used to forward whatever `X-Forwarded-For` it received, so anything that
reached it directly (a browser on a published port, another container on the
same Docker network) could choose that address and rotate it for a fresh
budget per attempt. It now believes the header only from a proxy that proves
itself with a shared secret.

Two panel variables decide it:

- `PANEL_TRUSTED_PROXIES`: how many proxies append to `X-Forwarded-For` in
  front of the panel. `0` (default) means the panel is reached directly and
  reports the connection address. `1` for one Traefik, nginx or Caddy. `2` for
  a CDN such as Cloudflare in front of that proxy.
- `PANEL_PROXY_SECRET`: a random value your proxy sends on every request as the
  `X-Rekey-Proxy-Secret` header. The header is believed only when it matches.
  Generate one with `openssl rand -hex 32`.

**`PANEL_PROXY_SECRET` is now required by `docker-compose.prod.yml`.** `docker compose up` (and a Dokploy deploy) fails
until it is set. That is deliberate: with a hop count and no secret, the panel
cannot tell the proxy from anything else, believes no header, and reports the
proxy's address for every operator, so all of them share one sign-in and
refresh limit. The panel logs a warning at startup when it sees that
combination.

What your proxy has to do:

- **Traefik (the bundled compose files):** nothing by hand. The panel service
  carries a `headers.customRequestHeaders` middleware label that sets
  `X-Rekey-Proxy-Secret` from `PANEL_PROXY_SECRET`. Setting the header also
  overwrites any copy a client sent.
- **nginx:** in the `location` that proxies to the panel, set (not append) the
  header, and keep appending the client to `X-Forwarded-For`:

  ```nginx
  proxy_set_header X-Rekey-Proxy-Secret "<same value as PANEL_PROXY_SECRET>";
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  ```

- **Caddy:** `reverse_proxy` already sends `X-Forwarded-For`. Add the secret:

  ```caddyfile
  reverse_proxy panel:3031 {
      header_up X-Rekey-Proxy-Secret "<same value as PANEL_PROXY_SECRET>"
  }
  ```

  Caddy only passes along an incoming `X-Forwarded-For` from addresses in its
  `trusted_proxies`. Leave that unset unless something sits in front of Caddy.

In every case the proxy must be the only way to reach the panel. Do not publish
the panel port on a public interface.

**Cloudflare in front of Traefik (the hosted panel, `PANEL_TRUSTED_PROXIES=2`).**
Two hops is only correct if Traefik trusts Cloudflare's address ranges on its
`websecure` entrypoint
(`entryPoints.websecure.forwardedHeaders.trustedIPs`, set to the list at
https://www.cloudflare.com/ips/). Traefik then keeps the client address
Cloudflare wrote and appends Cloudflare's edge after it. Without that setting,
Traefik replaces the header with the edge address, the chain is one entry
long, and the panel falls back to reporting Traefik's own address: safe, but
every operator shares one limit again. Check it after deploying by signing in
and confirming the API logs your real address.
