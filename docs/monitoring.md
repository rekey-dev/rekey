# Monitor it

What to watch on a Rekey you host yourself, and where to look when something
has failed. The commands assume the [single-server install](deploy-single-server.md)
in `/opt/rekey`; the addresses are the same on any deployment.

## The health endpoints

All three are on the API's hostname, need no key, are exempt from rate limits,
and answer JSON.

| Endpoint | Answers | Use it for |
|---|---|---|
| `GET /health` | `200` with `"status":"ok"` when Postgres and Redis both answer; `503` with `"status":"degraded"` when either does not. `db` and `redis` say which. | An uptime monitor |
| `GET /health/ready` | The same check: `200` `ready` or `503` `not_ready`, plus the running `version` and `commit`. | A load balancer, or checking what a deploy left running |
| `GET /health/live` | `200` whenever the process can answer HTTP. It does not touch Postgres or Redis, so it stays green while both are down. | Deciding whether to restart the container. The compose file uses it for that. |

Point your monitor at `/health`. A monitor on `/health/live` would stay green
through a database outage.

```sh
curl -s https://api.example.com/health
# {"status":"ok","service":"rekey-api","db":"ok","redis":"ok"}
```

Run the monitor somewhere other than the Rekey server. One on the same machine
goes down with it and tells you nothing.

### Uptime Kuma

Add a monitor for each hostname:

| Setting | API | Panel | Portal |
|---|---|---|---|
| Monitor type | HTTP(s) | HTTP(s) | HTTP(s) |
| URL | `https://api.example.com/health` | `https://panel.example.com/login` | `https://portal.example.com/healthz` |
| Heartbeat interval | 60 seconds | 60 seconds | 60 seconds |
| Retries | 2 | 2 | 2 |
| Accepted status codes | 200-299 | 200-299 | 200-299 |

Two retries keep the restart during an upgrade from paging you. Turn on
certificate expiry notification for all three: certificates renew by
themselves, and this tells you if that stops.

Any hosted uptime service works the same way: request `/health`, expect a 200.

### A plain cron job

On another machine, with a working `mail` command:

```sh
*/5 * * * * curl -fsS --max-time 10 --retry 2 https://api.example.com/health >/dev/null || echo "Rekey is not healthy: https://api.example.com/health" | mail -s "Rekey is down" you@example.com
```

`-f` makes curl fail on the 503, so this fires for a database outage as well as
for a server that does not answer.

## What the health checks do not cover

`/health` can be green while any of these is true:

- **A webhook to your app is failing**, or emails are not being delivered.
- **A payment provider cannot reach you**, so purchases are not recorded.
- **Billing events are stuck** on their way to the billing log.
- **The panel or the portal is down.** They are separate containers; monitor
  their addresses too.
- **The disk is filling up.** Postgres stops when it is full. Check with
  `df -h /`, or use your cloud's disk alarm.
- **Last night's backup failed.** See [below](#backups).

## Metrics for Prometheus

Set `METRICS_TOKEN` on the API (32 characters or more, `openssl rand -hex 24`)
and `GET /metrics` answers server-wide gauges in Prometheus text format. Until
it is set the route answers 404. The token is its own secret, so your
monitoring system never holds `SUPER_ADMIN_KEY`; the super-admin key is refused
there.

```yaml
scrape_configs:
  - job_name: rekey
    scheme: https
    metrics_path: /metrics
    authorization:
      credentials: "<METRICS_TOKEN>"
    static_configs:
      - targets: ["api.example.com"]
```

| Metric | Alert when |
|---|---|
| `rekey_database_up`, `rekey_redis_up` | `0` |
| `rekey_billing_outbox_failing` | above `0` |
| `rekey_billing_outbox_pending` | high and not falling for ten minutes |
| `rekey_webhook_deliveries_failed_24h` | rising |
| `rekey_emails_failed_24h` | rising |
| `rekey_unapplied_payments_open` | above `0`: a payment is waiting for you to refund or apply it |
| `rekey_build_info{version,commit}` | always `1`; the labels tell you which build is running |

These are counts across the whole server. No product, customer or payment is
named, and a count the database could not answer is reported as `NaN`.

## Where to look today

Rekey does not send you an alert for any of these. Look at them on a schedule
you will keep, or poll the API.

### Failed webhooks to your app

Panel → your product → Developers → Webhooks. Each endpoint shows how many of
its recent deliveries failed in the last 24 hours; open it for the response
your server gave and a Retry button. A delivery is retried for about five hours
before it is marked `FAILED`, and then it waits for you. See
[webhooks.md](webhooks.md).

Over the API:
`GET /api/v1/tenant/applications/:id/webhooks/:endpointId/deliveries?status=FAILED`.

### Failed payment notifications from a provider

Panel → your product → Settings → Billing setup → Provider webhooks lists what Stripe, PayPal
and the others sent, with the error for any that could not be processed. An
event the provider could not deliver at all is not listed, because it never
arrived: check the provider's own dashboard for those.

Money that arrived and matched nothing is under Payments → Unapplied.

### Failed emails

Panel → your product → Emails → Delivery. Filter by status:

| Status | Meaning |
|---|---|
| `error` | The email provider refused it. The row has the reason. |
| `no_transport` | No email provider is set up, so nothing was sent. |
| `suppressed` | Not sent on purpose. The row has the reason. |

Over the API: `GET /api/v1/tenant/applications/:id/email-logs?status=error`.
Invitations and password resets for your own team are in Email delivery, under
Logs in the panel's sidebar.

`sent` means the provider accepted the email. Whether it reached the inbox is
in the provider's dashboard.

### The billing queue

Changes to payments and subscriptions reach the billing log through a queue in
the database. An event that keeps failing stays there and is retried. The
payment itself is safe, but its entry is missing from the log until the event
goes through. Whoever holds `SUPER_ADMIN_KEY` can read the queue:

```sh
curl -s https://api.example.com/api/v1/admin/metrics/billing-outbox \
  -H "Authorization: Bearer $SUPER_ADMIN_KEY"
```

`pending` is what is waiting, normally a few or none. `failing` counts events
that have failed five times or more and should be `0`; `stuck` lists them with
their last error.

`rekey doctor` reads the same queue and checks the money setup of each product:

```sh
REKEY_URL=https://api.example.com SUPER_ADMIN_KEY=... REKEY_OPERATOR_TOKEN=... \
  npx @rekey.dev/cli doctor
```

It exits non-zero when a check fails, so it can run from cron. It needs a
personal access token with the `read` scope, from Account → API tokens in the
panel.

### Backups

```sh
systemctl list-timers rekey-backup.timer   # when it last ran and runs next
systemctl status rekey-backup.service      # whether the last run worked
journalctl -u rekey-backup.service         # what it said
```

To hear about a backup that did not happen, use a service that expects a
request every day and alerts when none comes (Healthchecks.io, or an Uptime
Kuma "Push" monitor). Run `sudo systemctl edit rekey-backup.service` and add:

```ini
[Service]
ExecStartPost=/usr/bin/curl -fsS --max-time 10 https://your-monitor.example/your-id
```

systemd runs that line only when the backup succeeded.

### Logs

```sh
cd /opt/rekey && sudo docker compose -f docker-compose.prod.yml logs --since 1h api
```

Each container keeps its newest 30 MB of logs, and an upgrade that replaces the
container discards them.
