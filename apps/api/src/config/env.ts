import { createEnv } from '@t3-oss/env-core';
import { z } from 'zod';

export const env = createEnv({
  server: {
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().default(3030),
    // Retention is OPT-IN. Both windows default to 0, which means keep every
    // row forever, exactly as releases before these settings existed did. A
    // deployment that upgrades must not start deleting its audit trail
    // because a default appeared; an operator turns pruning on by setting a
    // positive number of days.
    //
    // How long inbound billing-webhook receipts (`webhook_events`, full
    // payload) are kept. They exist for idempotency and for the operator's
    // inbound log; neither needs a year of bodies, and a sender that posts
    // freely (an external billing system) would otherwise grow the table
    // without bound. 90 is a sensible value once you opt in.
    WEBHOOK_EVENT_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(0),
    // How long the append-only log tables keep rows in Postgres:
    // `security_events`, `email_logs`, and FINISHED `webhook_deliveries` (a
    // PENDING delivery is live retry state and is never pruned).
    // `usage_records` is deliberately not covered: it is a billing ledger
    // whose idempotency keys are what make a replayed usage event a no-op.
    // 30 days matches the queryable window identity providers offer (Auth0,
    // Clerk, Stripe). Pair it with the LOG_ARCHIVE_S3_* settings to keep a
    // longer compliance copy outside the database. See lib/log-retention.ts.
    LOG_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(0),
    // Optional S3-compatible archive (Cloudflare R2 or AWS S3) that rows are
    // written to BEFORE LOG_RETENTION_DAYS prunes them. Endpoint, bucket and
    // both keys together, or none: a partial set stops the boot, because the
    // alternative is deleting rows the operator believes are being kept.
    // Validated as a set in lib/log-archive.ts, not field by field here.
    LOG_ARCHIVE_S3_ENDPOINT: z.string().url().optional(),
    LOG_ARCHIVE_S3_BUCKET: z.string().min(3).max(63).optional(),
    LOG_ARCHIVE_S3_REGION: z.string().min(1).optional(),
    LOG_ARCHIVE_S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    LOG_ARCHIVE_S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    LOG_ARCHIVE_S3_PREFIX: z.string().max(200).optional(),

    // Optional managed storage for release installers: one S3-compatible
    // bucket (Cloudflare R2 or AWS S3) for the whole deployment, so an
    // operator can upload an installer through Rekey without a bucket of
    // their own. Endpoint, bucket and both keys together, or none; validated
    // as a set in modules/releases/managed-release-storage.ts. The bucket is
    // private. Off unless configured.
    RELEASE_STORAGE_S3_ENDPOINT: z.string().url().optional(),
    RELEASE_STORAGE_S3_BUCKET: z.string().min(3).max(63).optional(),
    RELEASE_STORAGE_S3_REGION: z.string().min(1).optional(),
    RELEASE_STORAGE_S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    RELEASE_STORAGE_S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    // A second, PUBLIC bucket that the signed manifest and changelog are
    // copied to, and the public address it is served from. Both or neither,
    // and only with the bucket above. Never the same bucket: a public
    // manifest bucket that also held installers would publish them.
    RELEASE_STORAGE_MANIFEST_BUCKET: z.string().min(3).max(63).optional(),
    RELEASE_STORAGE_MANIFEST_PUBLIC_URL: z.string().url().optional(),
    // Largest single upload. Also bounds the one read Rekey makes of each
    // upload to check its SHA-512. 5 GiB is the largest object S3 copies in
    // one request.
    RELEASE_STORAGE_MAX_FILE_BYTES: z.coerce.number().int().min(1).max(5 * 1024 ** 3).default(2 * 1024 ** 3),
    // Total bytes one Application may hold in the managed bucket.
    RELEASE_STORAGE_MAX_APPLICATION_BYTES: z.coerce.number().int().min(1).default(10 * 1024 ** 3),

    // Session lifetimes. Access tokens are short-lived JWTs that a client
    // renews with its refresh token; refresh tokens are opaque, rotated on
    // every use and SLIDING (each rotation issues a fresh full window), so a
    // client that checks in at least once per window stays signed in
    // indefinitely. The window only has to cover the longest gap between
    // uses. Defaults are the values these were hard-coded to before they
    // became configurable.
    //
    // End-user tokens (an Application's own users; a desktop app that opens
    // once a month wants a long refresh window and a short access token):
    END_USER_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(24 * 60 * 60).default(15 * 60),
    END_USER_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    // Operator tokens (panel sessions, API clients on a session token). The
    // panel renews silently on expiry, so the access lifetime is how long a
    // revoked membership can keep acting before the next renewal re-checks
    // it, not how long an operator stays signed in. Raise it for shift-long
    // sessions on trusted machines; the ceiling is 12 hours.
    OPERATOR_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(12 * 60 * 60).default(15 * 60),
    OPERATOR_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    // Refresh-token reuse window, both kinds. A rotated refresh token presented
    // again within this many seconds of its rotation, while its successor is
    // still unused, is answered 401 REFRESH_TOKEN_RACED instead of being read
    // as theft: the family is NOT revoked, and nothing is issued. That is two
    // tabs refreshing at once on two server instances, or a retry whose first
    // response was lost. Outside the window, or once the successor has been
    // used, a replay revokes every session as before. 15 seconds covers a
    // concurrent refresh through a serverless cold start and one client retry
    // after a 10 second timeout; 0 turns the window off.
    REFRESH_TOKEN_REUSE_WINDOW_SECONDS: z.coerce.number().int().min(0).max(60).default(15),
    HOST: z.string().default('0.0.0.0'),

    // Global rate limit (the `@fastify/rate-limit` plugin), one bucket per
    // caller identity (see `globalRateLimitKey` in lib/rate-limit.ts), with a
    // budget per kind of caller, all per RATE_LIMIT_WINDOW_MS:
    //   RATE_LIMIT_MAX                unauthenticated traffic, per client IP (100)
    //   RATE_LIMIT_AUTHENTICATED_MAX  per operator / signed-in end user (600)
    //   RATE_LIMIT_API_KEY_MAX        per secret API key (30000)
    // The last two default to the larger of their default and RATE_LIMIT_MAX,
    // so a deployment that had raised RATE_LIMIT_MAX keeps at least that.
    // Auth endpoints keep their own tighter per-route caps regardless.
    // Sizing and the reasoning behind each number: docs/rate-limits.md.
    //
    // RATE_LIMIT_AUTH_CEILING_MAX is the aggregate cap on one Application's
    // auth routes together (sign-in, sign-up, MFA, magic link, reset, verify),
    // default 3000 and never below RATE_LIMIT_MAX. It used to be RATE_LIMIT_MAX
    // itself, which let anyone holding the public publishable key refuse every
    // sign-in to the Application. One client IP's share of it stays at
    // RATE_LIMIT_MAX, so raising this does not loosen what one address may do.
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    // Billing webhook ingress, per sending IP. Its own budget because the
    // sender is a server delivering every subscription change of a whole
    // customer base from one address, not a browser: at RATE_LIMIT_MAX an
    // external billing system syncing 100,000 subscribers would need a day.
    // 1200 a window is 20 a second, and like the other budgets it is never
    // below RATE_LIMIT_MAX when left unset, so a deployment that had raised
    // that for its webhooks keeps the headroom. Each request still has to
    // carry a valid signature to do anything.
    RATE_LIMIT_BILLING_WEBHOOK_MAX: z.coerce.number().int().positive().optional(),
    RATE_LIMIT_AUTHENTICATED_MAX: z.coerce.number().int().positive().optional(),
    RATE_LIMIT_API_KEY_MAX: z.coerce.number().int().positive().optional(),
    RATE_LIMIT_AUTH_CEILING_MAX: z.coerce.number().int().positive().optional(),
    // Failed sign-in / MFA attempts per Application per window from traffic
    // that carries no visitor address (300): a secret-key backend that does
    // not send `X-Rekey-Client-Ip`, or a proxy we cannot identify. Once spent,
    // until the window ends, such sign-in / MFA attempts are refused for any
    // account that already failed one this window; other accounts and other
    // routes proceed. A backend that forwards the visitor address is limited
    // per visitor instead and never counts here.
    RATE_LIMIT_AUTH_UNATTRIBUTED_FAILURE_MAX: z.coerce.number().int().positive().optional(),
    // Per client IP across all operators and end users seen from it (3000,
    // never below RATE_LIMIT_AUTHENTICATED_MAX). API-key traffic is exempt.
    RATE_LIMIT_AUTHENTICATED_IP_MAX: z.coerce.number().int().positive().optional(),
    // Rejected credentials (any 401) per client IP per window before the
    // address is refused outright. Defaults to RATE_LIMIT_MAX.
    RATE_LIMIT_AUTH_FAILURE_MAX: z.coerce.number().int().positive().optional(),
    // How the API recognises OUR reverse proxy (lib/client-ip.ts). The proxy
    // sends this value as `X-Rekey-Proxy-Secret` on every request (a Traefik
    // header middleware in the compose files); only then is X-Forwarded-For
    // believed, taking the API_PROXY_HOPS-th entry from the right (1 = Traefik
    // alone, 2 = Cloudflare in front of Traefik, which needs Traefik to trust
    // Cloudflare's ranges). Unset: per-IP limits are off for traffic arriving
    // through an unidentified proxy (logged once at startup).
    //
    // Optional HERE on purpose, and NOT a statement that a deployment may go
    // without it. The API also runs with nothing in front of it (the
    // development stack, a direct bind, the test process), and this schema
    // cannot tell those apart from a production box whose operator forgot the
    // variable. Enforcement belongs to the compose file that puts a proxy in
    // front: `API_PROXY_SECRET` is `:?` in docker-compose.prod.yml, so that
    // mistake fails the deploy instead of degrading it to one warning line.
    // Do not relax that back to `:-`.
    API_PROXY_SECRET: z.string().min(16).optional(),
    // Record the visitor's country from Cloudflare's CF-IPCountry on end-user
    // sessions. Set `true` ONLY when the proxy that sends API_PROXY_SECRET
    // receives nothing but Cloudflare traffic (its origin is locked to
    // Cloudflare's ranges or authenticated origin pulls): anyone who reaches
    // the proxy another way writes the header themselves. Off by default, and
    // then no country is ever recorded. See docs/analytics.md.
    TRUST_CF_IPCOUNTRY: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v === 'true'),
    // The deployment-wide rollups under /api/v1/admin/metrics (overview,
    // services, retention, locked-accounts and the rest of
    // modules/admin-deployment-metrics). Off unless `true`: nothing in Rekey
    // calls them, so they are mounted only for an operator who reads them.
    ADMIN_DEPLOYMENT_METRICS_ENABLED: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v === 'true'),
    // The hourly analytics rollup (modules/analytics/rollup). On unless set to
    // `false`: without it the Insights page can only answer the last 63 days
    // and loses a day of per-day history every day. See docs/analytics.md.
    ANALYTICS_ROLLUP_ENABLED: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v !== 'false'),
    API_PROXY_HOPS: z.coerce.number().int().min(1).max(5).default(1),
    // Proves a request came from OUR panel or portal whatever path it took
    // (the hosted units call the public API origin through the CDN). They send
    // it as `X-Rekey-Caller-Secret` with the visitor in `X-Rekey-Client-Ip`,
    // the only address the API reads on that path. Unset: off.
    INTERNAL_CALLER_SECRET: z.string().min(16).optional(),
    // POST /tenant/auth/refresh, per client IP, in its own bucket.
    RATE_LIMIT_REFRESH_MAX: z.coerce.number().int().positive().default(60),
    // Per-window cap for server-to-server usage ingestion
    // (POST /api/v1/usage/record), keyed per API key, in its own bucket.
    // Defaults to the per-key budget (RATE_LIMIT_API_KEY_MAX, 30000): it was
    // 1000, sized when a key only had 100, and ingestion is the hottest
    // server-to-server path, so it must not be the tighter of the two.
    RATE_LIMIT_USAGE_MAX: z.coerce.number().int().positive().optional(),
    // End-user sign-ups a minute one secret key may make without naming the
    // visitor in X-Rekey-Client-Ip (default 120). A key that names the visitor
    // is held per visitor instead, at 10 a minute.
    RATE_LIMIT_SIGN_UP_KEY_MAX: z.coerce.number().int().positive().optional(),

    DATABASE_URL: z.string().url(),

    // Prisma connection-pool sizing, applied to DATABASE_URL as
    // `connection_limit` / `pool_timeout` by lib/prisma.ts. Declared here for
    // validation and discoverability only, prisma.ts reads `process.env`
    // directly, because it must build the client before this module's
    // side-effecting parse has necessarily run.
    //
    // Default 20, NOT Prisma's `num_cpus * 2 + 1`: the webhook delivery path
    // uses up to half of this pool (at most 10 connections) against this same
    // client, so a CPU-derived default on a small container gave the whole API
    // fewer connections than one background worker could want. See the docblock in lib/prisma.ts before changing it.
    // A `connection_limit` already present in DATABASE_URL wins over this.
    DATABASE_POOL_SIZE: z.coerce.number().int().positive().default(20),
    DATABASE_POOL_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(10),
    // Required infrastructure (not just rate-limiting): the outbound-webhook
    // delivery queue runs on BullMQ/Redis, and the server refuses to start if
    // Redis is unreachable at boot (no in-process fallback, delivery must go
    // through the shared queue so retries survive a crash and distribute across
    // replicas). The localhost default is a dev convenience; prod sets it
    // explicitly. Only NODE_ENV=test skips the queue (single-process suite).
    REDIS_URL: z.string().url().default('redis://localhost:6379'),

    // How long one process may reuse its snapshot of an Application's
    // organization-role catalog (name -> tier, and whether a role is disabled).
    //
    // Writes invalidate immediately in the process that made them AND publish
    // to the other processes over Redis, so the TTL is a backstop, not the
    // normal propagation path: it only matters if Redis is unreachable at the
    // moment of a change. 0 disables the cache entirely and reads the catalog
    // on every request, which is what to set if you would rather not think
    // about it at all.
    //
    // See docs/organization-roles.md for when to lower it.
    ORG_ROLE_CACHE_TTL_MS: z.coerce.number().int().min(0).max(300_000).default(5_000),

    // Backstop TTL for the operator auth cache (lib/operator-auth-cache.ts):
    // the operator row, session liveness, membership and grants behind every
    // signed-in panel request. Revocations and role edits invalidate it at
    // once, locally and over Redis pub/sub; this bounds only a LOST publish.
    // 0 disables the cache. See DEPLOY.md, "Database load".
    OPERATOR_AUTH_CACHE_TTL_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),

    JWT_SECRET: z.string().min(32),

    // Optional RS256 private key (PKCS#8 or PKCS#1 PEM) for end-user access
    // tokens on Applications that opt in via `authConfig.tokenAlg = "RS256"`.
    // When set, it is THE active signing key and nothing is persisted; when
    // unset, a 2048-bit keypair is generated on first use and stored in the
    // `signing_keys` table (private half encrypted with ENCRYPTION_KEY).
    // Literal `\n` sequences are accepted (common in env-file PEM transport).
    // Public halves are served at GET /.well-known/jwks.json either way.
    JWT_RS256_PRIVATE_KEY: z.string().min(1).optional(),

    // Required outside the test suite for secrets at rest. Checked as hex, not
    // just length: Node's hex decoder stops at the first non-hex character, so
    // a 64-character password-style key would boot and then fail every
    // encrypt with ERR_CRYPTO_INVALID_KEYLEN.
    ENCRYPTION_KEY: z
      .string()
      .regex(
        /^[0-9a-fA-F]{64}$/,
        'ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes). ' +
          'fix: generate one with `openssl rand -hex 32`.',
      )
      .optional(),
    // The key being replaced, set only while ENCRYPTION_KEY is rotated. Values
    // under it still decrypt; nothing is written with it. `reencrypt-secrets`
    // moves them to the current key. See docs/secrets-leaked.md.
    ENCRYPTION_KEY_PREVIOUS: z
      .string()
      .regex(
        /^[0-9a-fA-F]{64}$/,
        'ENCRYPTION_KEY_PREVIOUS must be exactly 64 hex characters (32 bytes). ' +
          'fix: copy the value ENCRYPTION_KEY had before you replaced it, or leave it unset.',
      )
      .optional(),

    API_URL: z.string().url().default('http://localhost:3030'),

    // Public, internet-reachable base URL of THIS API, used to auto-register
    // provider webhook endpoints (Stripe/PayPal call back here). Must be the
    // externally resolvable origin (e.g. https://api.rekey.dev, or an ngrok
    // tunnel in dev), NOT the in-cluster API_URL. Falls back to API_URL when
    // unset; auto-registration refuses on a non-public (localhost) base.
    PUBLIC_WEBHOOK_BASE_URL: z.string().url().optional(),

    // Public base URL of the Rekey-hosted customer portal (Portal V2). Its
    // origin is auto-allowed for publishable-key requests from portal-enabled
    // apps (so operators don't hand-add it to corsOrigins) and folded into the
    // CORS union. Default is the production host.
    // No default: this is the origin end-users are sent to, and defaulting it
    // to Rekey's hosted portal would point a self-hoster's customers at our
    // infrastructure. Unset means portal links are simply not offered.
    PUBLIC_PORTAL_URL: z.string().url().optional(),

    // Kill switch for the Rekey-hosted checkout page. `false` makes every
    // readiness check fail at checkout time, so each Application falls back
    // to the provider's page or refuses, per its own failure behaviour.
    CHECKOUT_EMBEDDED_ENABLED: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v !== 'false'),
    // Checkout creation ceilings on top of the per-end-user 10/hour, 30/day
    // (see billing/checkout/creation-limit.ts). Per vouched client IP, and
    // per Application, both per rolling hour.
    CHECKOUT_LIMIT_PER_IP_HOUR: z.coerce.number().int().min(1).max(100_000).default(20),
    CHECKOUT_LIMIT_PER_APP_HOUR: z.coerce.number().int().min(1).max(10_000_000).default(1000),

    // Public base URL of the operator panel. The operator MCP OAuth authorize
    // endpoint redirects here (`/mcp-consent`) so the operator signs in through
    // the real panel login (session reuse, passkeys, MFA, magic-link) instead
    // of a bespoke password form on the API. Default is the production host.
    // No default, same reasoning: this builds operator-facing links (the MCP
    // consent screen, emailed workspace invites), so a Rekey default would send
    // a self-hoster's operators to our panel.
    PANEL_URL: z.string().url().optional(),

    // Bootstrap admin credential. Required to create the first Tenant and
    // Application via /api/v1/admin/*. Once the panel ships, normal tenant
    // auth replaces this for day-to-day work, but you'll always need this
    // for `rekey tenant create` and similar bootstrap commands.
    // Generate with: openssl rand -hex 32
    SUPER_ADMIN_KEY: z.string().min(32),

    // Turns on GET /metrics for a Prometheus scraper. A separate secret, so a
    // monitoring system never holds SUPER_ADMIN_KEY. Unset means the route is 404.
    METRICS_TOKEN: z.string().min(32).optional(),

    // Optional network gate on /api/v1/admin/*, comma-separated IPs and/or
    // CIDRs (v4 and v6). Unset (the default) means no network restriction, so
    // upgrading changes nothing. When set, requests from anywhere else are
    // refused BEFORE the key is examined, which is the point: SUPER_ADMIN_KEY
    // is a single shared secret over the whole deployment, and a leak of it is
    // otherwise game over. This is defence in depth, not a replacement for it.
    // A malformed entry is a boot failure rather than a silently-open gate.
    ADMIN_IP_ALLOWLIST: z.string().optional(),

    // NOTE: there is deliberately no deployment-wide Stripe configuration,
    // neither an API key nor a STRIPE_WEBHOOK_SECRET. Webhook secrets are
    // per-Application (stored with that app's BYO credentials); a shared one
    // would be a cross-tenant trust boundary. Signature verification is
    // offline HMAC and needs no account key at all.

    // Default transactional email transport (Resend).
    //
    // When set, Applications without BYO email credentials send via this
    // shared account. Rekey hosted production sets it; self-hosters leave
    // it empty and the service returns raw tokens to callers (legacy
    // "Rekey does not send email" mode).
    //
    // Generate from https://resend.com/api-keys. The from address must be
    // on a verified domain Resend has accepted.
    RESEND_DEFAULT_API_KEY: z.string().optional(),
    RESEND_DEFAULT_FROM: z.string().email().optional(),
    RESEND_DEFAULT_FROM_NAME: z.string().optional(),

    // SMTP server for mail to the people who run Rekey (operator password
    // reset, invitations, billing and webhook notices), used when
    // RESEND_DEFAULT_* is not set. Never carries a product's mail to its
    // customers. HOST and FROM go together, and so do USER and PASSWORD
    // (checked below). SECURE=true is TLS from the start, false is STARTTLS.
    SMTP_DEFAULT_HOST: z.string().min(1).optional(),
    SMTP_DEFAULT_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    SMTP_DEFAULT_SECURE: z.enum(['true', 'false']).optional(),
    SMTP_DEFAULT_USER: z.string().optional(),
    SMTP_DEFAULT_PASSWORD: z.string().optional(),
    SMTP_DEFAULT_FROM: z.string().email().optional(),

    // Default caps on `POST /api/v1/email/send` (custom templates), counted per
    // workspace. `Tenant.limits.emailSendDailyCap` / `emailSendRecipientHourlyCap`
    // override them for one workspace. The backstop if a key holding
    // `email:send` leaks. Replays and suppressed sends are not counted.
    EMAIL_SEND_DAILY_CAP: z.coerce.number().int().positive().default(1000),
    EMAIL_SEND_RECIPIENT_HOURLY_CAP: z.coerce.number().int().positive().default(10),

    // Caps on built-in auth email (reset, sign-in link, verification, welcome,
    // invitation) to ONE mailbox, per Application, whoever asks and from
    // whatever address. Security notices are not counted.
    AUTH_EMAIL_RECIPIENT_HOURLY_CAP: z.coerce.number().int().positive().default(5),
    AUTH_EMAIL_RECIPIENT_DAILY_CAP: z.coerce.number().int().positive().default(15),

    // Signs one-click unsubscribe links in custom notification email. The links
    // never expire, so the key rotates by id: set a new secret and id, and move
    // the old pair into EMAIL_UNSUBSCRIBE_PREVIOUS_SECRETS (`id:secret,id:secret`)
    // so links already in inboxes keep working. Unset, the key is derived from
    // JWT_SECRET under id `jwt`, and those links break if JWT_SECRET changes.
    EMAIL_UNSUBSCRIBE_SECRET: z.string().min(32).optional(),
    EMAIL_UNSUBSCRIBE_SECRET_ID: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,32}$/)
      .refine((id) => id !== 'jwt', 'The id "jwt" is reserved for the key derived from JWT_SECRET.')
      .default('k1'),
    EMAIL_UNSUBSCRIBE_PREVIOUS_SECRETS: z.string().optional(),

    // Deployment-wide fallback for the base URL transactional emails link
    // back to (`{{appUrl}}`, and the base for reset/verify/magic-link URLs
    // when the SDK caller doesn't pass one). LAST resort in the resolution
    // chain, see lib/app-url.ts.
    //
    // Unset by default and deliberately so: a single-app self-host can set
    // it once instead of configuring every Application, but leaving it empty
    // changes nothing. When nothing in the chain resolves, emails render
    // WITHOUT the call-to-action button rather than with a broken one.
    DEFAULT_APP_URL: z.string().url().optional(),

    // Global kill-switch for the HIBP Pwned Passwords breach check. When
    // `true`, all per-Application `authConfig.passwordBreachCheckEnabled`
    // flags are ignored and passwords are accepted without an external
    // lookup. Use for offline / restricted-egress deployments.
    HIBP_BREACH_CHECK_DISABLED: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v === 'true'),

    // Outbound-webhook escape hatch for self-hosters who legitimately need
    // to send webhooks to internal services (private VPC IPs, localhost
    // receivers, etc.). Defaults to `false`, public production deploys
    // should leave it that way to prevent SSRF via attacker-controlled
    // endpoint URLs.
    WEBHOOK_ALLOW_PRIVATE_TARGETS: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v === 'true'),
    // How long one outbound webhook request may take, in milliseconds, before
    // it counts as a failed attempt. 10s is what every release up to 2.2.x
    // used; receivers on serverless platforms answer cold starts in 6-9s and
    // time out every time under anything shorter. Bounded so a typo cannot
    // hold a delivery slot for minutes (the slot lease is derived from it,
    // see modules/webhooks/endpoint-gate.ts).
    WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
    // Outbound webhook sends one Application may have in flight at once,
    // across every replica and all of its endpoints. The per-endpoint cap (4)
    // alone let one tenant with a dozen slow endpoints hold the whole
    // delivery pool.
    WEBHOOK_APP_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(200).default(8),

    // Operator/tenant MCP HTTP surface (POST /api/v1/tenant/mcp + its OAuth
    // authorization server). Enabled by default; set OPERATOR_MCP_ENABLED=false
    // to not mount it at all (the routes 404), for deployments that don't want
    // the operator MCP (which exposes the mint_api_key write tool) reachable.
    // Distinct from the per-Application end-user MCP, which is unaffected.
    // Default-true: only the literal "false" disables it.
    //
    // How this interacts with the per-workspace `operatorMcpEnabled`, the
    // per-Application `authConfig.mcpEnabled` and
    // OPERATOR_MCP_DYNAMIC_REGISTRATION: docs/mcp.md, "Which switch wins".
    OPERATOR_MCP_ENABLED: z
      .union([z.literal('true'), z.literal('false'), z.literal('')])
      .optional()
      .transform((v) => v !== 'false'),

    // RFC 7591 dynamic client registration on the OPERATOR MCP authorization
    // server (POST /api/v1/tenant/mcp/oauth/register).
    //
    //   - 'open' (default): anyone may register a public client. This is what
    //     lets Claude Desktop / Claude Code / Cursor connect by discovery
    //     alone, which is the flow docs/mcp.md and the panel's connection
    //     guide document, so it stays the default.
    //   - 'disabled': the endpoint answers 403 CLIENT_REGISTRATION_DISABLED
    //     and `registration_endpoint` disappears from the RFC 8414 metadata.
    //     Clients holding a client_id already are unaffected.
    //
    // Worth knowing before you leave it open. Registration itself hands out no
    // data and no token, the authorization code is only minted after an
    // operator signs into the panel and approves. What it DOES hand out is an
    // allowlisted redirect_uri of the registrant's choosing, and /oauth/authorize
    // refuses any redirect_uri its client did not register. That allowlist entry
    // is the missing ingredient in a consent-phishing link: register
    // `https://evil.example/cb` under a plausible client_name, send an operator
    // an authorize URL on their OWN deployment, and one Allow click delivers a
    // workspace-admin grant to the attacker. The consent screen now names the
    // destination host for exactly this reason; closing registration once your
    // clients are connected removes the ingredient entirely.
    //
    // The per-Application MCP twin has had the same switch since it was written
    // (`authConfig.dynamicClientRegistration`); this is the operator analogue,
    // deployment-wide because the operator AS has no Application to hang it on.
    // Boot-validated so a typo crashes rather than silently reopening.
    OPERATOR_MCP_DYNAMIC_REGISTRATION: z.enum(['open', 'disabled']).default('open'),

    // Deploy-time control of OPERATOR (TenantUser) registration. Gates every
    // path that would CREATE a new operator + workspace (password sign-up and
    // OAuth-first-login). Existing operators always sign in regardless.
    //   - 'open'   (default): self-serve sign-up is open to anyone, today's
    //              behavior, preserved exactly.
    //   - 'invite': a new operator must present a single-use invite key minted
    //              by the super-admin (POST /api/v1/admin/operator-invites).
    //              The key is consumed atomically on sign-up, one key, one
    //              operator.
    //   - 'closed': all new-operator registration is disabled. Existing
    //              operators still sign in; invites cannot be redeemed.
    // Validated here so a typo (e.g. 'closd') fails the boot rather than
    // silently degrading to 'open'. The enforcement layer
    // (modules/tenant-auth/operator-signup-policy.ts) reads the live value.
    OPERATOR_SIGNUP_MODE: z.enum(['open', 'invite', 'closed']).default('open'),

    // Whether an operator may grant a subscription from the panel, with no
    // payment provider behind it, a sale settled by invoice or bank transfer,
    // a comped account, a migration off a previous billing system.
    //
    //   - 'enabled':  OWNER and ADMIN of the owning workspace may grant through
    //                 the tenant route. The default, because a self-hoster
    //                 recording a sale their deployment cannot observe is the
    //                 ordinary case, and the alternative is writing SQL against
    //                 production.
    //   - 'disabled': the tenant GRANT route answers 404, not 403, matching the
    //                 non-disclosure posture of the rest of the tenant surface.
    //                 Granting stays available on the super-admin key.
    //
    // Scope is granting ONLY. Cancelling is not gated by this: it removes
    // entitlement and fails safe, and the operator MCP `cancel_subscription`
    // tool ignores this flag anyway, so gating the REST cancel would only
    // restore the asymmetry where an agent can cancel and the panel cannot.
    //
    // The switch exists for the deployment that SELLS to the workspaces it
    // hosts. There, a workspace's own allowance is written from the entitlements
    // on its own subscription, so "an operator may grant a subscription" is one
    // mis-scoped Application away from "a customer may write their own limits".
    // Tenant scoping contains that today, because the deployment's own
    // Application is not in a customer's workspace, but incidentally rather
    // than by design, and a deployment in that shape should be able to say so
    // out loud rather than rely on the accident. See billing-admin.routes.ts,
    // which held granting at the super-admin key for exactly this reason.
    TENANT_SUBSCRIPTION_GRANTS: z.enum(['enabled', 'disabled']).default('enabled'),

    // Ceilings stamped onto every workspace this deployment creates, as a JSON
    // object matching `TenantLimitsSchema` (@rekey.dev/shared-types), e.g.
    // '{"maxProductionApps":1}'.
    //
    // Unset or empty (the default) means `Tenant.limits` stays NULL, which
    // means unlimited, exactly what every workspace gets today, so a self-host
    // upgrading past this key notices nothing.
    //
    // It exists because `Tenant.limits` is otherwise only ever written after
    // the fact (PUT /api/v1/admin/tenants/:id/limits), so a workspace nobody
    // ever visits that endpoint for is unbounded. This closes the gap at
    // creation for the deployments that want a floor.
    //
    // This is a mechanism, not a pricing model: the API has no idea what a
    // plan, price or tier is, and nothing here derives a number from a
    // subscription. A deployment supplies the policy; the API applies it.
    // Shape is validated at boot by `assertDefaultTenantLimitsValid`
    // (lib/tenant-limits.ts), a silently-ignored default would leave an
    // operator believing new workspaces are capped when they are not.
    DEFAULT_TENANT_LIMITS: z.string().optional(),

    // Deploy-time control of WORKSPACE creation by an already-signed-in
    // operator (POST /api/v1/tenant/workspace).
    //   - 'open'     (default): anyone with a session can spin up another
    //                workspace, today's behavior, preserved exactly.
    //   - 'disabled': that endpoint refuses with WORKSPACE_CREATION_DISABLED.
    //
    // The pair to DEFAULT_TENANT_LIMITS: a per-workspace ceiling means nothing
    // if any operator, including an invited team member, can mint themselves
    // a fresh workspace with a fresh ceiling. Gates CREATION only; switching
    // between, listing, renaming and leaving workspaces are untouched, so an
    // operator already in several keeps working normally.
    // Validated here so a typo fails the boot rather than silently degrading
    // to 'open'; the enforcement layer (modules/tenant-workspaces) reads the
    // live value.
    WORKSPACE_CREATION: z.enum(['open', 'disabled']).default('open'),

    // Panel-side WebAuthn (operator passkeys) relying-party config.
    //
    // The panel is one RP across all tenants, operators log into the same
    // domain regardless of which workspace they manage. `rpId` must match
    // the panel hostname (no scheme, no port). `rpOrigins` is the
    // allowlist of full origins (scheme + host + port) the panel runs on.
    //
    // When `PANEL_WEBAUTHN_RP_ID` is unset, operator passkey endpoints
    // refuse with `WEBAUTHN_NOT_CONFIGURED`, deliberate, since binding
    // credentials to a guessable RP id is security-relevant.
    PANEL_WEBAUTHN_RP_ID: z.string().optional(),
    PANEL_WEBAUTHN_RP_ORIGINS: z.string().optional(),
    PANEL_WEBAUTHN_RP_NAME: z.string().optional(),

    // Panel-side operator OAuth (social login for the PANEL, not end-users).
    // Operator login is one global relying party, so credentials are
    // server-level env here, NOT per-Application (end-user OAuth config lives
    // on `Application.oauthConfig`). A provider activates only when BOTH its id
    // and secret are set; otherwise its button is hidden and its endpoints
    // return `OAUTH_PROVIDER_NOT_CONFIGURED`.
    PANEL_OAUTH_GOOGLE_CLIENT_ID: z.string().optional(),
    PANEL_OAUTH_GOOGLE_CLIENT_SECRET: z.string().optional(),
    PANEL_OAUTH_GITHUB_CLIENT_ID: z.string().optional(),
    PANEL_OAUTH_GITHUB_CLIENT_SECRET: z.string().optional(),
    /**
     * "Sign in with <this deployment>", operator sign-in against one of the
     * deployment's OWN Applications, so buyers who already have an account do
     * not need a second password for the panel. Driven by the generic `oidc`
     * provider, so the issuer is any Application with OIDC enabled:
     * `https://<api>/api/v1/mcp/<slug>`.
     *
     * All three are required together; the provider reports itself
     * unconfigured unless the issuer is set too, because a client id with
     * nowhere to point is not usable.
     *
     * The Application must offer the `email` scope, which means it must have
     * `requireEmailVerification` on, an assertion carrying an address nobody
     * proved is refused, by design.
     */
    PANEL_OAUTH_REKEY_CLIENT_ID: z.string().optional(),
    PANEL_OAUTH_REKEY_CLIENT_SECRET: z.string().optional(),
    PANEL_OAUTH_REKEY_ISSUER: z.string().url().optional(),
    // Base origin the panel runs on, used to build the operator OAuth redirect
    // URI `<base>/login/oauth/<provider>/callback` (must be registered on each
    // provider console). Falls back to the first CORS_ALLOWED_ORIGINS entry
    // (preferring a `panel.` host) when unset.
    PANEL_OAUTH_REDIRECT_BASE: z.string().optional(),

    // Operator sign-in by OIDC ID Token assertion
    // (POST /api/v1/tenant/auth/oidc/assert).
    //
    // Lets an operator session be established from an ID Token this deployment
    // ITSELF issued, for one of its own Applications acting as an OpenID
    // Provider. That is how Rekey Cloud signs a buyer into the panel with the
    // account they already have on the marketing site: one identity, no invite
    // key, no second password.
    //
    // Both must be set or the endpoint 404s, a deployment that has not opted
    // in has no assertion surface at all. The pair is the entire trust
    // statement: `ISSUER` names the Application whose ID Tokens are believed
    // (its `sub`/`email` become an operator identity), and `CLIENT_ID` is the
    // audience they must carry, so a token minted for any OTHER client of the
    // same Application is refused rather than replayed into an operator login.
    //
    // Deliberately limited to issuers this deployment hosts: the token is
    // verified against the local JWKS, not fetched from a remote well-known.
    // A third-party operator IdP is a different feature with a different threat
    // model (see docs/operator-oidc-assertion.md).
    OPERATOR_OIDC_ISSUER: z.string().optional(),
    OPERATOR_OIDC_CLIENT_ID: z.string().optional(),

    // Comma-separated list of origins allowed to call the API with credentials.
    // Reflective CORS (`origin: true`) is unsafe when combined with cookies,
    // an allowlist is the only correct posture.
    //
    // Dev default permits localhost development. In production this MUST be
    // set explicitly; an empty production value falls back to a deny-all
    // policy (no Origin header passes).
    //
    // Format: comma-separated origins, no trailing slash. Examples:
    //   CORS_ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
    CORS_ALLOWED_ORIGINS: z.string().optional(),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});

/**
 * Parsed CORS allowlist. Empty in production = deny-all; in development
 * the helper in `app.ts` permits localhost.
 */
export const corsAllowedOrigins: string[] = (env.CORS_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

// Fail closed everywhere but the test suite. Without a key, provider, OAuth and
// SMTP secrets are written as readable `plain.` rows, and NODE_ENV defaults to
// development, so a self-host that never sets it would do that silently.
if (env.NODE_ENV !== 'test' && !env.ENCRYPTION_KEY) {
  throw new Error(
    '[SECURITY] ENCRYPTION_KEY is required. Refusing to boot. ' +
      'Without it, provider credentials and tokens are stored in plaintext at rest. ' +
      'Generate one with: openssl rand -hex 32',
  );
}

for (const [one, other] of [
  ['SMTP_DEFAULT_HOST', 'SMTP_DEFAULT_FROM'],
  ['SMTP_DEFAULT_USER', 'SMTP_DEFAULT_PASSWORD'],
] as const) {
  if (Boolean(env[one]) === Boolean(env[other])) continue;
  const [present, missing] = env[one] ? [one, other] : [other, one];
  throw new Error(
    `${present} is set but ${missing} is not. Refusing to boot. fix: set both, or leave both unset.`,
  );
}
if (
  !env.SMTP_DEFAULT_HOST &&
  (env.SMTP_DEFAULT_USER || env.SMTP_DEFAULT_PORT || env.SMTP_DEFAULT_SECURE)
) {
  throw new Error(
    'SMTP_DEFAULT_* settings are present without SMTP_DEFAULT_HOST. Refusing to boot. ' +
      'fix: set SMTP_DEFAULT_HOST and SMTP_DEFAULT_FROM, or remove the other SMTP_DEFAULT_* settings.',
  );
}

/**
 * Keys that are public knowledge and must never protect real data.
 *
 * `docker-compose.yml` shipped the first of these as a DEFAULT until 2.0.0-rc.1.
 * It is a valid 64-hex string, so it passed both the schema and the
 * presence check above, and, because `JWT_SECRET` and `SUPER_ADMIN_KEY` had
 * deliberately-invalid 17-character defaults that crash the boot, an operator
 * following the errors generated exactly those two and never discovered that a
 * third key existed at all. Anyone with the public repo could then decrypt a
 * stolen dump.
 *
 * Presence is not the property that matters here; secrecy is. A deployment that
 * copied the old compose file keeps booting happily after upgrading unless we
 * say something, so this refuses rather than warns.
 */
const PUBLICLY_KNOWN_ENCRYPTION_KEYS = new Set([
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
]);

if (
  env.NODE_ENV === 'production' &&
  env.ENCRYPTION_KEY &&
  (PUBLICLY_KNOWN_ENCRYPTION_KEYS.has(env.ENCRYPTION_KEY.toLowerCase()) ||
    /^(.)\1{63}$/.test(env.ENCRYPTION_KEY))
) {
  throw new Error(
    '[SECURITY] ENCRYPTION_KEY is a publicly known value. Refusing to boot. ' +
      'This key was published as a docker-compose default before 2.0.0-rc.1, so it ' +
      'protects nothing. Generate a real one with: openssl rand -hex 32, and set ' +
      'ENCRYPTION_KEY_PREVIOUS to the old one until you have run reencrypt-secrets, or ' +
      'everything stored under the old key becomes unreadable (docs/secrets-leaked.md). ' +
      'Treat any provider credentials stored under it as compromised and rotate them ' +
      'at the provider.',
  );
}

if (
  env.NODE_ENV === 'production' &&
  process.env.REKEY_DEV_ECHO_AUTH_TOKENS === 'true'
) {
  // Echoing raw password-reset / magic-link tokens back in API responses is a
  // local-development convenience (it lets the panel show a working link with
  // no mail transport). In production it is an account-takeover handout: the
  // operator endpoints that return them are unauthenticated by necessity.
  throw new Error(
    '[SECURITY] REKEY_DEV_ECHO_AUTH_TOKENS=true is not allowed in production. Refusing to boot. ' +
      'It returns raw password-reset and magic-link tokens in API responses. Unset it and configure email transport.',
  );
}

if (env.NODE_ENV === 'test' && !process.env.VITEST) {
  // Test mode lifts the auth rate limits and returns raw reset and confirmation
  // tokens in responses, so a reachable server started with it hands out accounts.
  throw new Error(
    '[SECURITY] NODE_ENV=test is only for the test suite. Refusing to boot. ' +
      'Set NODE_ENV=production (or development for local work).',
  );
}

/**
 * Warn, loudly, once, at boot, when a production deployment is running with
 * self-serve operator registration open.
 *
 * `OPERATOR_SIGNUP_MODE=open` means anyone who can reach this API can create an
 * operator account and a workspace on it. That is correct and necessary on
 * first boot: somebody has to make the first account, and every documented
 * first-boot path is self-serve sign-up in the panel. It stops being correct
 * the moment the deployment is reachable by anyone who isn't you, and nothing
 * in the product said so, `docker-compose.yml` shipped `open` alongside an
 * API published on 0.0.0.0, and the combination is "the first stranger to
 * portscan the host owns a workspace here".
 *
 * The port binding is fixed in compose (loopback by default now). This warning
 * covers every OTHER way to deploy, Kubernetes, systemd, a hand-rolled
 * compose, a PaaS, where we cannot see the network at all.
 *
 * A warning and not a refusal, deliberately: an operator running an invite-only
 * private deployment behind a VPN may legitimately want `open`, and a product
 * that will not boot in a valid configuration teaches people to ignore it. This
 * is the one case where the right answer genuinely depends on a network we
 * cannot observe.
 */
export function openSignupWarning(
  nodeEnv: string | undefined,
  mode: string | undefined,
): string | null {
  if (nodeEnv !== 'production' || mode !== 'open') return null;
  return (
    '[SECURITY] OPERATOR_SIGNUP_MODE=open in production: anyone who can reach this API ' +
    'can create an operator account and a workspace on it. That is intended for first ' +
    'boot only. Once your own account exists, set OPERATOR_SIGNUP_MODE=invite (super-admin ' +
    'mints keys at POST /api/v1/admin/operator-invites) or =closed. If this deployment is ' +
    'not reachable from the internet, you can ignore this.'
  );
}

{
  const warning = openSignupWarning(env.NODE_ENV, env.OPERATOR_SIGNUP_MODE);
  if (warning) console.warn(warning);
}

export type Env = typeof env;
