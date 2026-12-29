# Scaling

What one Rekey deployment costs to run at 50,000 daily active end users, what
was measured to get those numbers, where the limits are, and what to change
when you pass them. For the rate-limit budgets themselves see
[rate-limits.md](rate-limits.md); for the connection pool see "Database load"
in [DEPLOY.md](../DEPLOY.md).

## How this was measured

One API process (Node 24, default settings, `DATABASE_POOL_SIZE=20`), Postgres
17 and Redis on the same 10-core laptop as the load generator, so the three
compete for the same cores. Read every throughput figure as a floor for that
hardware, not a ceiling for yours. Rate limits were raised out of the way for
the throughput runs and left at their defaults for everything else.

The database held one busy Application: 200,000 end users, 1,000,000 refresh
tokens (200,000 sessions, five rotations each), 1,000,000 security events,
300,000 webhook deliveries, 200,000 subscriptions and 1,000,000 app-data
documents. 1.5 GB in all.

## What a request costs

Statements are what Postgres saw for one request (transaction framing and the
batched request-log insert left out). Database time is the sum of their
execution times at the volume above.

| Request | Statements | Database time |
| --- | --- | --- |
| `POST /auth/sign-in` (password) | 11 | 6 ms |
| `POST /auth/sign-in`, wrong password | 4 | 0.2 ms |
| `POST /auth/refresh` | 8 | 0.6 ms |
| `GET /auth/me` (user token only) | 4 | 0.4 ms |
| `GET /users/me` (secret key and user token) | 4 | 0.1 ms |
| `GET /billing/entitlements` | 9 | 0.2 ms |
| `GET /billing/entitlements/features/:key` | 9 | 0.5 ms |
| `GET /billing/subscription` | 7 | 0.5 ms |
| `GET /billing/plans` (publishable key) | 6 | 0.1 ms |
| `POST /auth/sign-up` | 24 | 2 ms |
| `GET /releases/manifest/...` | 1 | under 0.1 ms |
| `POST /releases/downloads` (publishable key) | 4 | 0.1 ms |

None of these statements scans:
every statement above is an index lookup at this volume. An entitlement check
also makes two Redis round trips, counted under load: the rejected-credential
check (one `GET`) and the rate-limit counter (one script).

Every secret-key request starts with the same two reads, the API key and its
Application. They are two of the nine statements behind an entitlement check.

## Throughput of one API process

| Request | Requests per second | p50 | p99 | CPU of the API process |
| --- | --- | --- | --- | --- |
| `GET /users/me` | 4,500 | 14 ms | 26 ms | 5.2 cores |
| `GET /auth/me` | 2,800 | 23 ms | 32 ms | 2.9 cores |
| `POST /auth/refresh` | 1,670 | 38 ms | 51 ms | 5.9 cores |
| `GET /billing/entitlements` | 1,280 | 51 ms | 73 ms | 7.9 cores |
| `GET /billing/plans` | 830 | 77 ms | 84 ms | 7.7 cores |
| `POST /auth/sign-in` | 57 | 74 ms at 4 in flight | 111 ms | 9.5 cores |

64 requests in flight for the reads, and 4 for sign-in. Postgres never had
more than 2 of the pool's 20 connections busy at once, so the pool is not what
bounds a process. CPU is: most of it is spent outside the JavaScript thread, in
the database client's own threads, one result set at a time.

Dividing through gives the CPU one request costs:

| Request | CPU per request |
| --- | --- |
| `GET /users/me`, `GET /auth/me` | about 1 core-millisecond |
| `POST /auth/refresh` | 3.5 core-milliseconds |
| `GET /billing/entitlements` | 6.2 core-milliseconds |
| `GET /billing/plans` | 9.3 core-milliseconds |
| `POST /auth/sign-in` | 167 core-milliseconds |

Password sign-in is argon2id at 64 MiB, three passes, four threads. One
process hashes at most four passwords at a time, so sign-in tops out near 57 a
second on ten cores and near 6 a second per core. Past four in flight, more
sign-ins queue: at 64 in flight the p50 was 1.1 seconds.

## Licence checks

Measured for 4.0 on a smaller machine than the tables above: one API process,
Postgres 16 and Redis on a 4 vCPU, 16 GB cloud container that also ran the
load generator. `NODE_ENV=production`, rate limits on, each request from its
own client address as real customers' computers are. 500 licences, 50 requests
in flight, 30 seconds a run, no failed requests in any run.

| Request | Requests per second | One caller, p50 | 50 in flight, p50 | p99 |
| --- | --- | --- | --- | --- |
| `POST /licenses/verify` (signs a licence file) | 376 | 9 ms | 130 ms | 191 ms |
| `GET /users/:id` (secret key) | 2,740 | 2 ms | 19 ms | 27 ms |
| `GET /auth/me` | 1,920 | 2 ms | 25 ms | 39 ms |
| `GET /billing/entitlements` | 569 | 6 ms | 87 ms | 124 ms |
| `POST /auth/sign-in` | not run under load | 49 ms | | |

A licence check costs about 10 core-milliseconds: it reads the licence and its
holder, confirms the computer's place, resolves what the plan gives, and signs
the licence file with two signatures. Only a computer the licence has not seen
before takes a lock, to count it against the limit; the figures here are for
computers that already hold their place, which is nearly every check. 376 a
second is 32 million checks a day from one 4 vCPU machine that is also running
its own database.

An installed app does not check on every launch. The licence file it gets back
is good for 14 days and for 7 more of grace, so a copy needs the server about
twice a month and works offline in between. At that rate one such machine has
room for millions of installed copies, and what you size for is the hour after
you ship an update, when every copy starts at once.

## The model for 50,000 daily active users

Take 100 API calls per active user per day (the assumption
[rate-limits.md](rate-limits.md) uses): 5,000,000 calls a day, 58 a second on
average, 580 a second at ten times the average. Take a mix of 70% entitlement
and subscription checks, 20% profile reads, 8% refreshes and 2% sign-ins:

```
0.70 x 6.2 + 0.20 x 1.1 + 0.08 x 3.5 + 0.02 x 167  =  8.2 core-ms per request
580 requests/s x 8.2 core-ms                        =  4.8 cores at the peak
 58 requests/s x 8.2 core-ms                        =  0.5 cores on average
```

Two percent of the requests, the sign-ins, are 40% of the CPU.

- **API:** two replicas of 4 vCPU carry the ten-times peak with the laptop's
  numbers; two of 2 vCPU carry five times the average. Run at least two for
  availability whatever the load.
- **Postgres:** about 4,000 statements a second at the peak, all index
  lookups. A 2 vCPU instance with the data in memory is enough; size memory
  for the tables below.
- **Redis:** about 1,200 commands a second at the peak, plus the webhook
  queue. Any instance.
- **One busy tenant with 10% of the users** peaks near 58 requests a second on
  its secret key, an eighth of the 500 a second the default per-key budget
  allows.

## How the tables grow

Bytes per row, heap and indexes together, measured on the seeded tables:

| Table | Per row | What writes it | At 50,000 DAU |
| --- | --- | --- | --- |
| `refresh_tokens` | 380 B | every sign-in and every rotation | 8 refreshes per user per day is 400,000 rows, 150 MB a day. Pruned once a row is expired or revoked and 30 days old, so the table settles between 12 and 24 million rows, 5 to 9 GB. |
| `security_events` | 430 B | sign-in, sign-up, password and MFA changes, operator actions | 2 per user per day is 100,000 rows, 43 MB a day, 16 GB a year. **Kept forever by default.** |
| `webhook_deliveries` | 310 B with a 70-byte payload | one row per event per subscribed endpoint | 5 events per user per day to one endpoint is 250,000 rows a day. **Finished rows are kept forever by default.** |
| `app_data_documents` | 420 B plus the document | your application | bounded by `maxAppDataDocuments` when set |
| `api_request_logs` | 320 B | every request, in batches | capped per Application by the request-log pruner |

Set `LOG_RETENTION_DAYS` before launch (30 matches what other identity
providers keep queryable): it covers security events, email logs and finished
webhook deliveries. `WEBHOOK_EVENT_RETENTION_DAYS` (90) does the same for the
receipts of inbound billing webhooks. Both default to 0, which keeps every row, so that an upgrade never starts deleting an audit
trail on its own. With an archive bucket configured, rows are written there
before they are deleted.

The token pruner deletes at most 50,000 refresh tokens every ten minutes, 7.2
million a day, eighteen times the 400,000 written above.

## Limits you will meet, in the order you will meet them

**One webhook endpoint delivers about 9 to 27 events a second.** At most 4
sends to one endpoint and 8 for one Application are in flight at once
(`WEBHOOK_APP_MAX_IN_FLIGHT`), and a delivery that finds no free slot waits at
least half a second before it looks again. Measured with events arriving at 50
a second: 27 deliveries a second to a receiver that answers in 20 ms, 9 a
second to one that answers in 300 ms. Nothing is lost, the rows stay `PENDING`
and are delivered late: 412 events were all delivered 7 seconds after the last
one was written, and with the slow receiver 73 of 424 were still pending 30
seconds after. An Application that subscribes one endpoint to a frequent event
(`session.created`, `credit.consumed`) passes this well before anything else
on this page. Answer the webhook fast and do the work afterwards, subscribe
each endpoint only to the events it needs, and split heavy streams across
endpoints.

**Sign-in is CPU.** About 6 password sign-ins a second per core. The ordinary
peak for 50,000 DAU is 5 a second; a forced sign-out of every session, with
half the users back inside 15 minutes, is 28 a second, which is 5 cores for
those 15 minutes. Add replicas for that day, not memory: each process holds at
most four 64 MiB hashes at once.

**The per-Application auth ceiling is 3,000 a minute**
(`RATE_LIMIT_AUTH_CEILING_MAX`), 50 a second across sign-in, sign-up, MFA,
magic link, reset and verification. The forced sign-out above is 1,700 a
minute, so it fits; an Application twice that size needs the ceiling raised.

**The per-key budget is 500 requests a second** (`RATE_LIMIT_API_KEY_MAX`).
One Application at 50,000 DAU peaks near 260 a second by the model in
rate-limits.md. Give each backend service its own key before raising it.

**A workspace with `maxActiveEndUsers` set counts its end users on every
sign-up.** The count reads one index entry per user: 20 ms at 200,000 users
with a warm cache, 108 ms cold. At the 5 sign-ups a second of an ordinary peak
that is a tenth of a core of Postgres; it grows with the workspace, not with
the deployment. `maxAppDataDocuments` used to do the same on every document
create (13 to 28 ms at one million documents); a count that leaves 10,000
documents of room is now trusted for ten seconds, and each process adds its
own creates to it. The ceiling is therefore approximate: at most one
ten-second window of creates per replica beyond it.

**Operator pages read more than end-user requests do.** At 200,000 users in
one Application: the user list counts its rows on every page (12 ms), a
substring match on email scans the Application's users (97 ms, timed in
`psql`), page 2,000 of the list costs 71 ms, the deliveries list of an endpoint
with 300,000 rows 47 ms, and the stats tile 490 ms cold (cached for 60
seconds). None of this is on an end user's path. Past a million users in one
Application, the email search wants a trigram index.

## What to change, and when

| When | Change |
| --- | --- |
| Before launch | Set `LOG_RETENTION_DAYS` and `WEBHOOK_EVENT_RETENTION_DAYS`. Run two API replicas. Check `replicas x DATABASE_POOL_SIZE` against `max_connections` (DEPLOY.md). Put the public release manifest behind a CDN: it is served `public, max-age=300`. |
| A backend signs users up or in with a secret key | Send `X-Rekey-Client-Ip`, so the per-visitor limits apply to visitors and not to your server. Without it, sign-ups share 120 a minute per key (`RATE_LIMIT_SIGN_UP_KEY_MAX`). |
| One endpoint receives more than about 10 events a second for minutes at a time | Split the subscription across endpoints, or make the receiver answer faster. Raising the per-endpoint cap is a code change today. |
| Sustained entitlement checks above about 150 a second per API core | Add replicas. The next step in the code is a short-lived cache of the API key and Application rows and of an Application's plans and entitlements, which removes four of the nine statements; it needs invalidation across replicas, as the operator session cache has. |
| A sign-in storm (forced sign-out, a launch) | Add API replicas for the hour. 6 sign-ins a second per core. |
| One Application past 500 requests a second on one key | One key per backend service, then raise `RATE_LIMIT_API_KEY_MAX`. |
| `refresh_tokens` past about 50 million rows | Shorten `END_USER_REFRESH_TOKEN_TTL_DAYS`, or lengthen `END_USER_ACCESS_TOKEN_TTL_SECONDS` so clients rotate less often. |
| Several replicas and thousands of connections | A connection pooler in transaction mode in front of Postgres, and a lower `DATABASE_POOL_SIZE` per replica: a process never used more than 2 of its 20 connections at once in these runs. |
| More than a million end users in one Application | A trigram index for the operator email search. |

## What was not measured

Inbound billing webhooks from a real provider, the electron-updater feed under
load, OAuth and passkey sign-in, managed release storage, and anything across
more than one API replica or over a real network. The throughput figures share
a laptop with their own load generator and database.
