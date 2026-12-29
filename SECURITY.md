# Security

## Reporting a vulnerability

Email **hello@rekey.dev** with "Security" in the subject. Please do not open a
public issue for something that could be used against a running deployment.

Say what you found, the version or commit, and the steps to reproduce it. You
will get an answer within three working days. A fix for a confirmed problem
ships as a patch release, and the report is credited in the changelog unless
you ask otherwise.

Security fixes go to the latest release. Upgrade to it before reporting, in
case the problem is already fixed.

## What is in scope

The API, panel, portal, CLI, MCP servers and the `@rekey.dev/*` packages in
this repository, and Rekey Cloud. Out of scope: findings that need a
compromised operator account or server, missing rate limits on routes that
have one documented in [docs/rate-limits.md](docs/rate-limits.md), and reports
from automated scanners with no demonstrated effect.

## How Rekey protects a deployment

Each of these is in the code and covered by tests.

- **Passwords** are hashed with argon2id (64 MiB, three passes). Imported
  bcrypt hashes are verified once and rehashed.
- **Sessions**: 15-minute access tokens and rotating refresh tokens. A
  refresh token used twice revokes every session of that account.
- **Secrets at rest** (payment provider credentials, OAuth client secrets,
  signing keys, stored licence keys) are encrypted with AES-256-GCM under
  `ENCRYPTION_KEY`. The server refuses to start in production without one.
- **API keys, refresh tokens and licence keys** are stored as hashes. A
  licence key is also stored encrypted so its holder can see it again.
- **Licence files** carry two signatures, Ed25519 and ML-DSA-65, and are
  checked offline by the SDKs.
- **Tenant isolation**: every operator route resolves the product inside the
  caller's workspace, so another workspace's id answers 404.
- **Outbound webhooks** are signed, and a URL that resolves to a private or
  loopback address is refused outside development.
- **Rate limits and lockout** on every sign-in route, per account, per
  address and per product. See [docs/rate-limits.md](docs/rate-limits.md).
- **An audit trail**: sign-ins, role changes, exports, key changes and
  settings changes are recorded as security events and can be exported.
- **Safe defaults for self-hosting**: the Compose file publishes Postgres,
  Redis and the API on loopback only, the server refuses an encryption key
  copied from the examples, and it warns at start while operator sign-up is
  open.

## Running it safely

[DEPLOY.md](DEPLOY.md) has the full list. The short version: put the API
behind TLS, set `OPERATOR_SIGNUP_MODE=invite` once your own account exists,
keep secret keys on servers and out of browsers and desktop apps, and back up
Postgres, which holds everything.

Personal data: [docs/data-erasure.md](docs/data-erasure.md) covers erasure,
and every customer of a product can be exported as a CSV from the panel.
