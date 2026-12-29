# Deploy on one server (AWS, Azure or any Ubuntu host)

One Ubuntu server runs everything: the API, the operator panel and the
customer portal, with Postgres and Redis, behind Traefik with Let's Encrypt
certificates. It is the same stack as [DEPLOY.md](../DEPLOY.md), without
Dokploy.

Three ways to get there, all ending in the same install:

- [AWS](#aws): a CloudFormation template that creates the server and installs Rekey.
- [Azure](#azure): a template that creates the VM and installs Rekey.
- [Any Ubuntu server](#any-ubuntu-server): one script.

You need three hostnames you control, for example `api.example.com`,
`panel.example.com` and `portal.example.com`, and an email address for
certificate notices. A server with 4 GB of memory and 40 GB of disk is enough
to start; the first build takes about ten minutes.

## AWS

[`deploy/aws/rekey.cfn.yaml`](../deploy/aws/rekey.cfn.yaml) creates one EC2
server (Ubuntu 24.04, `t3.medium` unless you choose otherwise) with a fixed
address, a firewall open on 80 and 443 only, and an encrypted disk that is
kept if the server is deleted.

In the console: CloudFormation, Create stack, Upload a template file, choose
the file, and fill in the hostnames, the email, and a VPC and public subnet
(your default VPC works). Or with the CLI:

```sh
aws cloudformation deploy --stack-name rekey \
  --template-file deploy/aws/rekey.cfn.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides ApiHost=api.example.com PanelHost=panel.example.com \
    PortalHost=portal.example.com AcmeEmail=you@example.com \
    VpcId=vpc-0123 SubnetId=subnet-0123
```

The stack's Outputs tab shows `ServerAddress`. Go to [After the server exists](#after-the-server-exists).

Port 22 stays closed unless you give `SshCidr` and `KeyName`. Without them,
open a shell with Session Manager: `aws ssm start-session --target <instance id>`
(the exact command is in the Outputs).

## Azure

[`deploy/azure/azuredeploy.json`](../deploy/azure/azuredeploy.json) creates
one VM (Ubuntu 24.04, `Standard_B2s` unless you choose otherwise) with a fixed
address and a firewall open on 80 and 443 only. Sign-in is by SSH key; port 22
stays closed unless you give `sshSourceAddress`.

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Frekey-dev%2Frekey%2Fmain%2Fdeploy%2Fazure%2Fazuredeploy.json)

Or with the CLI:

```sh
az group create --name rekey --location westeurope
az deployment group create --resource-group rekey \
  --template-file deploy/azure/azuredeploy.json \
  --parameters apiHost=api.example.com panelHost=panel.example.com \
    portalHost=portal.example.com acmeEmail=you@example.com \
    adminSshPublicKey="$(cat ~/.ssh/id_ed25519.pub)"
```

The deployment's Outputs show `serverAddress`.

## Any Ubuntu server

Point the three hostnames at the server first, then:

```sh
git clone https://github.com/rekey-dev/rekey.git /opt/rekey
sudo API_HOST=api.example.com PANEL_HOST=panel.example.com \
     PORTAL_HOST=portal.example.com ACME_EMAIL=you@example.com \
     bash /opt/rekey/deploy/vm/install.sh
```

[`deploy/vm/install.sh`](../deploy/vm/install.sh) installs Docker if it is
missing, writes `/opt/rekey/.env` with generated secrets, and starts
`docker-compose.prod.yml` together with
[`deploy/vm/docker-compose.traefik.yml`](../deploy/vm/docker-compose.traefik.yml).
It also schedules a [nightly backup](#backups).

It installs the latest release. To install another version, add
`REKEY_VERSION=<tag or branch>` to the command. On AWS the same choice is the
`RekeyVersion` parameter, and on Azure `rekeyVersion`.

## After the server exists

1. Create an A record to the server's address for each of the three
   hostnames. Certificates are issued once the records resolve; if you were
   slow, `sudo docker restart rekey-traefik-1` makes it try again at once.
2. The install writes its progress to `/var/log/rekey-install.log` on the AWS
   and Azure servers. `sudo docker ps` shows `api`, `panel` and `portal`
   running when it is done.
3. Copy `/opt/rekey/.env` somewhere safe, such as a password manager. Its
   `ENCRYPTION_KEY` is needed to read provider credentials and signing keys,
   and [backups](#backups) do not contain it.
4. Create your workspace and its owner, from any machine:

   ```sh
   REKEY_URL=https://api.example.com SUPER_ADMIN_KEY=<SUPER_ADMIN_KEY from /opt/rekey/.env> \
     npx @rekey.dev/cli init --tenant-name "Acme" --owner-email you@example.com --app-name "Acme"
   ```

   It prints a single-use invite link. Open it and set your password.

5. Point an uptime monitor at `https://api.example.com/health`:
   [monitoring.md](monitoring.md).

Operator sign-up is invite-only (`OPERATOR_SIGNUP_MODE=invite`), so nobody can
create an account on your server before you do.

## Email for the people who run Rekey

Until the server can send email, "Forgot password" cannot reach you, and team
invitations are links you copy and send yourself. Add an SMTP server to
`/opt/rekey/.env`:

```sh
SMTP_DEFAULT_HOST=smtp.example.com
SMTP_DEFAULT_FROM=rekey@example.com
SMTP_DEFAULT_USER=...
SMTP_DEFAULT_PASSWORD=...
```

Then [apply it](#settings). The port is 587 with STARTTLS. For a server that
expects TLS from the start, add `SMTP_DEFAULT_PORT=465`. With a login, the
connection must be encrypted. `SMTP_DEFAULT_USER` and `SMTP_DEFAULT_PASSWORD`
can both be left out for a relay that needs no login.

This server carries mail to you and your team: password resets, sign-in links,
invitations, and billing and webhook alerts. It never carries a product's mail
to its customers. Each product has its own provider, under Settings, Email
sending in the panel. If you set `RESEND_DEFAULT_API_KEY` and
`RESEND_DEFAULT_FROM` instead, that account is used for your own mail and also
for every product without a provider.

### Locked out, with no email

```sh
REKEY_URL=https://api.example.com SUPER_ADMIN_KEY=<SUPER_ADMIN_KEY from /opt/rekey/.env> \
  npx @rekey.dev/cli operators reset-link --email you@example.com
```

It prints a link that sets a new password. The link works once, for an hour,
and anyone who has it can use it. Without the CLI:

```sh
curl -X POST https://api.example.com/api/v1/admin/operators/reset-link \
  -H "Authorization: Bearer $SUPER_ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{"email":"you@example.com"}'
```

**Read the warning if it prints one.** On an account whose email address was
never confirmed, which is every password account on a server that never sent
mail, using the link also revokes the API keys that account created and
switches its webhook endpoints off. Create new keys right after.

If the account is yours, or you know the address belongs to whoever set it up,
add `--address-confirmed` (`"addressConfirmed": true` with curl). The address is
marked confirmed, and the link then changes the password and removes nothing.

## Upgrading

```sh
cd /opt/rekey
sudo API_HOST=... PANEL_HOST=... PORTAL_HOST=... ACME_EMAIL=... \
  bash deploy/vm/install.sh
```

This installs the latest release. Add `REKEY_VERSION=<tag or branch>` to choose
one. If the server runs code newer than the latest release, for example from
`main`, the script stops and asks you to name the version.

Read the release's upgrade guide first
([migrating-to-4.0.md](migrating-to-4.0.md) for 4.0). Then the script:

1. **Backs up** the database and installer files, and stops if that fails.
2. Checks out the version and prints the old and new one.
3. Rebuilds and restarts. It keeps the secrets it wrote the first time.
   Database migrations run when the API starts.
4. Waits for the API to answer, for up to 15 minutes.
5. Deletes unused Docker images and build cache, which would otherwise fill a
   40 GB disk after a few upgrades. This covers the whole Docker installation,
   not only Rekey.

If you upgrade any other way, **back up before every upgrade** yourself. Some
migrations remove columns and cannot be undone, so the backup is the only way
back.

### Going back to the previous version

Install the old version, then restore the backup taken before the upgrade. The
old version cannot use the newer database, so do both, one straight after the
other:

```sh
cd /opt/rekey
ls -l /var/backups/rekey        # note the archive from just before the upgrade
sudo REKEY_VERSION=<old tag> API_HOST=... PANEL_HOST=... PORTAL_HOST=... ACME_EMAIL=... \
  bash deploy/vm/install.sh
sudo bash deploy/vm/restore.sh --confirm /var/backups/rekey/<archive>
```

Installing the old version takes a backup too, of the newer database. Restore
the earlier one. The API may fail to start between the two commands; the
restore starts it again. Everything written since the backup is lost, so decide
quickly.

## Backups

[`deploy/vm/backup.sh`](../deploy/vm/backup.sh) runs every night between 03:17
and 03:32 server time, from the systemd timer `rekey-backup.timer`. It writes
`/var/backups/rekey/rekey-<date and time in UTC>.tar`, readable by root only,
and keeps the newest 14. To take one now:

```sh
sudo bash /opt/rekey/deploy/vm/backup.sh
```

| In the archive | Not in the archive |
|---|---|
| The whole Postgres database | `/opt/rekey/.env`, with `ENCRYPTION_KEY` |
| Uploaded installers, if you use the [bundled installer storage](../DEPLOY.md#installer-storage-optional) | Installers you keep in R2 or S3 |
| The Rekey version and a fingerprint of the key it was made with | Redis (queues and rate limits, which rebuild themselves) and certificates (issued again) |

**Keep a copy of `.env` somewhere else.** Provider credentials, two-factor
secrets and signing keys in the database are encrypted with `ENCRYPTION_KEY`,
and a backup is useless for those without it. The script leaves the key out so
that one stolen file does not give away both. A password manager is a good
place for it. Copy it again whenever you change `.env`.

**Keep a copy of the archives off the server too.** A backup on the same disk
does not survive losing the disk. Either set an upload, below, or use your
cloud's disk snapshots (AWS Backup, Azure Backup). A snapshot holds `.env` and
the database together, so guard it accordingly.

### Backup settings

Lines in `/opt/rekey/.env`:

| Setting | Default | |
|---|---|---|
| `BACKUP_KEEP` | `14` | How many archives to keep |
| `BACKUP_DIR` | `/var/backups/rekey` | Where they go. Do not put it inside `/opt/rekey`: the image build would copy the archives in. |
| `BACKUP_STORAGE` | | `skip` leaves installers out. Each archive holds a full copy of them, so 14 archives of 5 GB of installers need 70 GB. |
| `BACKUP_S3_URI` | | `s3://bucket/path` uploads each archive after writing it |
| `BACKUP_S3_ENDPOINT` | | The address of a store other than AWS, such as Cloudflare R2 |

The upload uses the `aws` command, which you install and give credentials to
yourself (`sudo aws configure`, or an instance role on AWS). Old uploads are
not deleted; set an expiry rule on the bucket.

The script exits with an error, and writes nothing, when the disk has too
little space. To check on the nightly run or be told when one is missed, see
[monitoring.md](monitoring.md#backups). To change the time, run
`sudo systemctl edit rekey-backup.timer` and add:

```ini
[Timer]
OnCalendar=
OnCalendar=*-*-* 01:30:00
```

To stop it, run `sudo systemctl disable --now rekey-backup.timer`. An upgrade
leaves your choice alone.

### Restore

```sh
sudo bash /opt/rekey/deploy/vm/restore.sh --confirm /var/backups/rekey/<archive>
```

This replaces the database, and the installers if the archive has them, with
what the archive holds. Without `--confirm` it only checks the archive and
prints what it is. It stops the API first and starts it at the end.

- The archive is loaded next to the current database and swapped in once it has
  loaded completely. If anything fails before that, the API starts again on the
  data you had.
- The database it replaced is kept as `rekey_before_restore`. The script prints
  the command that deletes it.
- It refuses an archive made with a different `ENCRYPTION_KEY` than the one in
  `.env`. If you replaced the key since, add the old one to `.env` as
  `ENCRYPTION_KEY_PREVIOUS` and
  [re-encrypt](secrets-leaked.md#encryption_key) afterwards. If it is lost,
  `--different-key` restores the rest.
- It refuses an archive from a newer Rekey than the server runs. Install that
  version first. An older archive is fine: the API migrates it as it starts.
- `--database-only` leaves the installers as they are.

Payments and subscription changes made since the backup are not in it. Compare
with your payment provider's dashboard afterwards.

### Restore on a new server

1. On the new server, put your saved `.env` in place before installing. The
   install keeps the secrets it finds:

   ```sh
   sudo git clone https://github.com/rekey-dev/rekey.git /opt/rekey
   sudo install -m 600 saved.env /opt/rekey/.env
   ```

2. Point the hostnames at it and run the [install](#any-ubuntu-server), with
   `REKEY_VERSION` set to the version the old server ran.
3. Copy the archive over and run the restore command above.

Try this once before you need it, with spare hostnames.

## If your .env leaks

[secrets-leaked.md](secrets-leaked.md) lists what each secret protects and how
to replace it.

## Settings

Every other setting (email, the support portal, release storage, rate limits)
is a line in `/opt/rekey/.env`, described in [DEPLOY.md](../DEPLOY.md) and
[`.env.example`](../.env.example). After editing it:

```sh
cd /opt/rekey && sudo docker compose -f docker-compose.prod.yml -f deploy/vm/docker-compose.traefik.yml up -d
```
