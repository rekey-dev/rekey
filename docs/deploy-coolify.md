# Deploy on Coolify

[`docker-compose.coolify.yml`](../docker-compose.coolify.yml) runs the API, the
operator panel and the customer portal, built from this repository, with
Postgres and Valkey. Coolify generates the three addresses and every secret.

## Steps

1. In Coolify: your project, **New resource**, **Public repository**, and
   paste `https://github.com/rekey-dev/rekey` (or your fork).
2. Set **Build pack** to **Docker Compose**, **Base directory** to `/` and
   **Docker Compose location** to `/docker-compose.coolify.yml`.
3. Coolify lists three services with a domain each: `api`, `panel` and
   `portal`. Keep the generated addresses or put your own hostnames in. Use
   `https://` addresses: sign-in cookies need it.
4. **Deploy**. The first build takes about ten minutes; a server with 4 GB of
   memory is the least it fits in.
5. Open **Environment variables** and copy `SERVICE_HEX_64_ENCRYPTION`
   somewhere safe. Provider credentials and signing keys are encrypted with it
   and cannot be read back without it.
6. Create your workspace and its owner. The admin key is
   `SERVICE_PASSWORD_64_ADMINKEY` on the same page:

   ```sh
   REKEY_URL=https://<the api address> SUPER_ADMIN_KEY=<the key> \
     npx @rekey.dev/cli init --tenant-name "Acme" --owner-email you@example.com --app-name "Acme"
   ```

   It prints a single-use invite link. Open it and set your password, then
   invite the rest of the team from the panel.

## Changing an address later

The panel reads the API's address while it builds. After you change a domain,
**Redeploy** (not Restart) so the panel is rebuilt with the new one.

## What it sets

| Setting on `api` | Value | Effect |
|---|---|---|
| `OPERATOR_SIGNUP_MODE` | `invite` | Nobody becomes an operator without an invite. |
| `WORKSPACE_CREATION` | `disabled` | New workspaces are made with the admin key (`rekey init`). |
| `OPERATOR_MCP_ENABLED` | `true` | The operator MCP server is on. |

All three, and `RESEND_DEFAULT_API_KEY` / `RESEND_DEFAULT_FROM` for email, are
editable under Environment variables. Any other API setting from
[`.env.example`](../.env.example) can be added to the `api` service in the
compose file.

Email is not configured to start with. Until it is, customers cannot confirm
their address or reset a password by mail; see [tenant-auth.md](tenant-auth.md)
and [email on a single server](deploy-single-server.md#email-for-the-people-who-run-rekey).

## Visitor addresses

Rekey limits requests per visitor only when the proxy in front of it proves
itself with a secret header. Coolify's proxy does not send one, so limits that
count by address fall back to per-account and per-key limits. That is the same
trade-off as on Render; [deploy-render.md](deploy-render.md) has the details
and the way to add the header from a CDN.

## Backups

Add a scheduled backup for the `postgres` service in Coolify (the service,
then **Backups**). The database and the encryption key are everything that
matters.

## Coolify's one-click catalogue

Rekey is not in Coolify's built-in service list. The file already carries the
header a catalogue entry needs, but catalogue entries use prebuilt images and
Rekey's panel is built for the address it will run at, so the route above is
the supported one.
