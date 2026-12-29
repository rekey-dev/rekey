# If your .env leaked

`.env` on the server (`/opt/rekey/.env` on the
[single-server install](deploy-single-server.md)) holds every secret Rekey
itself uses. This page says what each one protects and how to replace it.

For a leaked Application key (`rp_live_…`), use
[api-key-rotation.md](api-key-rotation.md) instead. Those keys are not in
`.env`, and neither are your Stripe or PayPal keys: Rekey keeps those encrypted
in the database.

## Do this first

Work out which of these happened. It decides how much there is to do.

- **Only `.env` got out.** Follow the steps below. The attacker can use the
  admin key and the signing secret from anywhere until you replace them, so
  start now.
- **A database backup or the disk got out as well.** The attacker can read
  what `ENCRYPTION_KEY` protects. Do the steps below, then
  [the second list](#if-the-database-leaked-too).
- **Only a database backup got out, without `.env`.** The encrypted columns
  stay unreadable, but webhook signing secrets and your customers' details are
  not encrypted. Rotate each webhook endpoint's secret
  ([how](api-key-rotation.md#outbound-webhook-signing-secrets)) and treat it as
  a leak of customer data.

If someone had access to the server itself, replacing secrets on it is not
enough, because they can read the new ones. Install Rekey on a new server and
[restore a backup](deploy-single-server.md#restore) there first.

## Replace the secrets

Edit `.env`, then recreate the containers. Nothing takes effect until you do:

```sh
cd /opt/rekey
sudo docker compose -f docker-compose.prod.yml -f deploy/vm/docker-compose.traefik.yml up -d
```

You can change several at once and run that a single time. This replaces the
seven that only need a new value:

```sh
cd /opt/rekey
for name in SUPER_ADMIN_KEY JWT_SECRET INTERNAL_CALLER_SECRET \
            API_PROXY_SECRET PANEL_PROXY_SECRET PORTAL_PROXY_SECRET REDIS_PASSWORD; do
  sudo sed -i "s/^$name=.*/$name=$(openssl rand -hex 32)/" .env
done
```

Read [what changing `JWT_SECRET` does](#what-changing-jwt_secret-does) before
you run it: a product whose portal is on its own domain needs a DNS change
afterwards. Never put `ENCRYPTION_KEY` in that list: it has
[its own steps](#encryption_key).

### Replace at once

| Secret | What it lets someone do | What happens when you change it |
|---|---|---|
| `SUPER_ADMIN_KEY` | Everything under `/api/v1/admin`: create workspaces, and create a secret key for any product. | The old key stops working when the API restarts. Update it wherever you use the CLI or an agent. |
| `JWT_SECRET` | Forge a sign-in for any customer or operator whose id they know. | See [below](#what-changing-jwt_secret-does). |
| `INTERNAL_CALLER_SECRET` | Tell the API a request came from any IP address, which gets around per-address limits and `ADMIN_IP_ALLOWLIST`. | Nothing visible. The API, panel, portal and support portal must share one value, and they do, because all read this line. |

### Replace in the same sitting

| Secret | What it protects | How |
|---|---|---|
| `API_PROXY_SECRET`, `PANEL_PROXY_SECRET`, `PORTAL_PROXY_SECRET`, `SUPPORT_PROXY_SECRET` | How each app knows a request came through your proxy, and so whose IP address to believe. | Change the line. The compose file gives Traefik the same value. With your own nginx or Caddy, change it there too. |
| `REDIS_PASSWORD` | Redis, which is not reachable from outside the server. | Change the line. Keep it free of `@ : / #`. |
| `POSTGRES_PASSWORD` | Postgres, which is not reachable from outside the server. | [Two steps](#postgres_password): changing only the line locks the API out. |
| `STORAGE_ROOT_PASSWORD` | Administrator of the bundled installer storage, which is on a public address. | Change the line. |
| `RELEASE_STORAGE_S3_SECRET_ACCESS_KEY` | Reading and replacing your installers. | Bundled storage: change the line; the storage setup step gives the key its new secret. R2 or S3: create a new key at the provider, put both values in, then delete the old key. |
| `SMTP_DEFAULT_PASSWORD` | Sending email through your SMTP server. | Change the password at the mail provider, then change the line. |
| `RESEND_DEFAULT_API_KEY` | Sending email as you. | Create a new key at Resend, change the line, delete the old key. |
| `PANEL_OAUTH_*_CLIENT_SECRET` | "Sign in with Google" or GitHub on the panel. | Create a new secret at the provider, change the line, delete the old one. |
| `LOG_ARCHIVE_S3_SECRET_ACCESS_KEY` | The bucket your old logs are archived to. | Create a new key at the provider, change the line, delete the old key. |
| `EMAIL_UNSUBSCRIBE_SECRET` | Unsubscribe links in your custom email. With it, someone can unsubscribe your customers. | Set a new value and a new `EMAIL_UNSUBSCRIBE_SECRET_ID`. Adding the old pair to `EMAIL_UNSUBSCRIBE_PREVIOUS_SECRETS` keeps sent links working, but keeps the leaked secret valid too. |
| `JWT_RS256_PRIVATE_KEY` | Signing customer tokens for products that use RS256. Only if you set it. | Replace it with a new RSA key. Tokens signed with the old one stop verifying at once and apps refresh them. See [jwks.md](jwks.md#key-management--rotation). |

If the whole server was exposed, not only `.env`, also replace keys kept
elsewhere on it, such as the one the `aws` CLI uses to upload backups.

### What changing JWT_SECRET does

Customers and operators are not signed out. Their short-lived access tokens
stop working, and their app gets a new one with its refresh token, which is not
signed with this secret. Other things signed with it do stop:

- Emailed sign-in codes, half-finished two-factor sign-ins and download links
  already handed out. People start those again.
- Referral links already clicked: a purchase after the change is not credited
  to the partner whose link was clicked before it.
- Unsubscribe links in email already sent, unless `EMAIL_UNSUBSCRIBE_SECRET`
  is set.
- The DNS record that proves a portal's own domain. Its expected value changes,
  and Rekey checks every six hours and withdraws the domain after three misses
  in a row. Publish the new record, shown on the product's Portal settings,
  the same day.
- The 30-day block that stops an erased contact being added back by a form.

If you think someone already forged sign-ins, also sign everyone out: Panel →
your product → Settings → General → Sign out all customers.

### POSTGRES_PASSWORD

Postgres reads this line only when it creates an empty database. Change it
inside the database first, then in `.env`:

```sh
cd /opt/rekey
NEW=$(openssl rand -hex 24)
sudo docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U rekey -d rekey -c "ALTER USER rekey WITH PASSWORD '$NEW'"
sudo sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$NEW/" .env
sudo docker compose -f docker-compose.prod.yml -f deploy/vm/docker-compose.traefik.yml up -d
```

### Afterwards

1. Check `https://api.example.com/health` and sign in to the panel.
2. Look for things created while the secrets were out: API keys, webhook
   endpoints and team members you do not recognise, and the panel's Audit log.
   Replacing `SUPER_ADMIN_KEY` does not revoke a key that was created with it.
3. Save a copy of the new `.env` off the server, and delete the old copies.

## ENCRYPTION_KEY

This key encrypts the secrets kept in the database: payment provider, email,
storage and sign-in provider credentials, two-factor secrets, the keys that
sign offline licence files and RS256 tokens, and the stored copies of licence
keys. Changing the line alone makes all of them unreadable, so replacing it
takes two restarts with one command between them. Nobody is signed out, and
checkout and email keep working throughout.

1. Take a backup, and save a copy of the `.env` you have now.

   ```sh
   cd /opt/rekey
   sudo bash deploy/vm/backup.sh
   ```

2. Keep the old key as `ENCRYPTION_KEY_PREVIOUS`, put a new one in
   `ENCRYPTION_KEY`, and restart. Run this block once: a second run would
   overwrite the old key, which is why it stops if the line has a value.

   ```sh
   if sudo grep -q '^ENCRYPTION_KEY_PREVIOUS=.' .env; then
     echo 'ENCRYPTION_KEY_PREVIOUS is already set. Go to step 3.'
   else
     OLD=$(sudo sed -n 's/^ENCRYPTION_KEY=//p' .env | tail -n 1 | tr -d "\"'")
     sudo sed -i '/^ENCRYPTION_KEY_PREVIOUS=/d' .env
     echo "ENCRYPTION_KEY_PREVIOUS=$OLD" | sudo tee -a .env > /dev/null
     sudo sed -i "s/^ENCRYPTION_KEY=.*/ENCRYPTION_KEY=$(openssl rand -hex 32)/" .env
     sudo docker compose -f docker-compose.prod.yml -f deploy/vm/docker-compose.traefik.yml up -d
   fi
   ```

   Rekey now writes with the new key and reads with either.

3. Rewrite what is stored under the old key:

   ```sh
   sudo docker compose -f docker-compose.prod.yml exec api \
     node apps/api/dist/scripts/reencrypt-secrets.js
   ```

   It prints a count for each table and never a value. You can run it while
   people use Rekey, stop it, and run it again: it skips what is already done.
   It ends with `done: every stored secret is under ENCRYPTION_KEY`. If it says
   some values are unreadable instead, leave `ENCRYPTION_KEY_PREVIOUS` in place.
   Those rows were stored under some other key; it prints their ids.

4. Only after that line, remove the old key and restart:

   ```sh
   sudo sed -i '/^ENCRYPTION_KEY_PREVIOUS=/d' .env
   sudo docker compose -f docker-compose.prod.yml -f deploy/vm/docker-compose.traefik.yml up -d
   ```

5. Save a copy of the new `.env` off the server and take a new backup. Backups
   made before step 3 still need the old key, so keep it with them, or delete
   them if the old key leaked.

On Dokploy, Coolify, Render or Railway, set the two variables in the service's
environment instead of `.env`, redeploy, and run the same `node` command in the
`api` service's terminal. If you run more than one copy of the API, wait until
all of them have restarted before step 3.

Replacing the key does not undo a leak. Whoever has the old key and an old
copy of the database can still read what was in it, so also make sure nobody
else can get your backups, and if they already have one, follow the next
section.

## If the database leaked too

With both, treat the encrypted values as read. Replace each one where it was
issued, so that the leaked copy is worthless. [Replace
`ENCRYPTION_KEY`](#encryption_key) first, so that the new values are stored
under a key nobody else has.

1. **Payment providers.** Create new keys and webhook secrets at each provider,
   enter them in Settings → Billing setup, then delete the old ones. See
   [api-key-rotation.md](api-key-rotation.md#provider-credentials-stripe--paypal--razorpay).
2. **Email, storage and sign-in provider credentials.** The same, in Settings →
   Email sending, Downloads and updates, and Sign-in providers.
3. **Webhook endpoints.** Rotate each endpoint's signing secret and update the
   app that receives it.
4. **Two-factor.** Operators turn it off and on again, which makes a new
   secret. Ask customers who use it to do the same.
5. **RS256 token keys**, if a product uses RS256 and `JWT_RS256_PRIVATE_KEY` is
   not set. Delete the stored key and restart; Rekey creates a new one. Tokens
   signed with the old one stop working at once and apps refresh them.

   ```sh
   cd /opt/rekey
   sudo docker compose -f docker-compose.prod.yml exec -T postgres \
     psql -U rekey -d rekey -c 'DELETE FROM signing_keys'
   sudo docker compose -f docker-compose.prod.yml restart api
   ```

6. **Offline licence file keys.** This one needs a release of your app. The app
   carries the public keys it trusts, so files signed with a new key are
   refused by every copy that does not have it yet, and an old copy goes on
   accepting files signed with the leaked key. If someone forging licence
   files is worth that to you, retire the key, and Rekey makes a new one
   within a minute:

   ```sh
   sudo docker compose -f docker-compose.prod.yml exec -T postgres \
     psql -U rekey -d rekey -c 'UPDATE license_file_key_sets SET rotated_at = now() WHERE rotated_at IS NULL'
   ```

   Then ship a build with the keys from
   `https://api.example.com/.well-known/license-file-keys.json`, leaving out
   the old one. See [licenses.md](licenses.md).
7. **Licence keys** issued since 4.0 are stored encrypted, so they can be read.
   Replace the ones that matter.
8. **Passwords** are stored as hashes, not encrypted, so they cannot be read
   back, but weak ones can be guessed. Customer names and email addresses are
   not encrypted at all. Whether you have to tell people depends on where they
   live.
