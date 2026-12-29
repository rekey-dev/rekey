# Deploy on Railway

[`.railway/railway.ts`](../.railway/railway.ts) describes the API, the
operator panel and the customer portal, built from this repository's
`Dockerfile`, with Railway Postgres and Redis. Railway generates the secrets
and wires the three services to each other.

## What you need

- A Railway account and the [Railway CLI](https://docs.railway.com/cli), 5.42.1 or newer.
- This repository, or your fork of it, connected to Railway through GitHub.
  For a fork, change `REPOSITORY` at the top of `.railway/railway.ts`.

## Steps

1. Create an empty project in Railway, then from a clone of the repository:

   ```sh
   (cd .railway && npm install)
   railway link            # choose the empty project
   railway config plan     # shows what would be created
   railway config apply
   ```

2. In the Railway dashboard, give `api`, `panel` and `portal` a public address
   each: the service, then Settings, Networking, Generate Domain. Use port
   3030 for `api`, 3031 for `panel` and 3050 for `portal`.
3. Redeploy the three services. The panel reads the API's address while it
   builds, so it has to build after the addresses exist.
4. Open `api`, Variables, and copy `ENCRYPTION_KEY` somewhere safe. Provider
   credentials and signing keys are encrypted with it and cannot be read back
   without it.
5. Create your workspace and its owner. `SUPER_ADMIN_KEY` is in the same
   Variables tab:

   ```sh
   REKEY_URL=https://<the api address> SUPER_ADMIN_KEY=<the key> \
     npx @rekey.dev/cli init --tenant-name "Acme" --owner-email you@example.com --app-name "Acme"
   ```

   It prints a single-use invite link for that address. Open it and set your
   password, then invite the rest of the team from the panel.

Changes to `.railway/railway.ts` are not applied on push. Run
`railway config plan` and `railway config apply` again after editing it.

## What it sets

| Setting on `api` | Value | Effect |
|---|---|---|
| `OPERATOR_SIGNUP_MODE` | `invite` | Nobody becomes an operator without an invite. |
| `WORKSPACE_CREATION` | `disabled` | New workspaces are made with the admin key (`rekey init`). |
| `OPERATOR_MCP_ENABLED` | `true` | The operator MCP server is on. Set it to `false` to turn it off. |

Database migrations run before each deploy of `api`. Postgres is backed up
daily.

Email is not configured. Until it is, customers cannot confirm their address
or reset a password by mail; see [tenant-auth.md](tenant-auth.md) and
[email on a single server](deploy-single-server.md#email-for-the-people-who-run-rekey), then add the variables to `api`.

## Your own hostnames

Add a custom domain to each service in Railway, then set `API_URL`,
`PUBLIC_WEBHOOK_BASE_URL`, `PANEL_URL`, `PUBLIC_PORTAL_URL` and
`CORS_ALLOWED_ORIGINS` on `api`, `PANEL_URL`, `NEXT_PUBLIC_API_URL` and
`NEXT_PUBLIC_APP_URL` on `panel`, and `PORTAL_BASE_URL` on `portal` to the new
addresses, in `.railway/railway.ts`, and apply. `API_URL` is the address
payment providers send webhooks to, so set it before you connect one.

## Publishing it as a Railway template

A Railway template is made from a running project, in the dashboard: the
project's Settings, then Generate Template from Project. Review the variables
it lists (keep the generated secrets as generated values), then publish it from
your workspace's Templates page. Railway gives the template a code; the button
for a README is:

```md
[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template/<code>)
```
