# Support portal

A separate, optional app where your support team helps one Application's
customers: find an account, fix a sign-in problem, release a device, run
[support mode](support-mode.md). It shows nothing else in the workspace.

## Who can use it

An **agent** is anyone in the workspace who holds a support **level** on an
Application. Agents sign in with an operator account (never as one of the
Application's end users). Most are invited for the portal alone and cannot use
the operator panel at all; a member of your team can also be given a level and
keep using the panel (see
[Panel access](#panel-access-support-portal-only-or-workspace-member)). The
level, per Application, decides what they reach:

| Level | Grant | What it is for |
|---|---|---|
| Support | `APP_SUPPORT` | First-line help |
| Senior support | `APP_SUPPORT_SENIOR` | Escalations: bans, refunds, credits |

Owners and admins can always use the portal, and a member with a full-access
grant (`APP_ADMIN`) can too. Nobody else can: a viewer, billing or no grant
on the Application is refused (`SUPPORT_PORTAL_NO_LEVEL`). A portal-only
agent (below) is admitted by its support level alone. The same rule answers
the portal lookup (`resolve`), the panel's list of an agent's portals
(`/support-portal/mine`, which lists the portals where the account holds a
support level), and the sign-in handoff when the code is issued and again
when it is spent. A password sign-in to the portal goes through `resolve`
before the portal shows anything. A member whose only grant on the
Application is a support level cannot open that Application in the operator
panel.

The words the panel uses: **level** for the per-Application Support or Senior
support; **agent** for anyone holding one; **panel access** for whether that
person may also use the operator panel.

### Panel access: support portal only, or workspace member

An agent's account is one of two kinds, shown as **Panel access** on the
Support team page and on Team → Support agents, and as `kind` on the
membership:

| Kind | Panel access | Who |
|---|---|---|
| `SUPPORT` | Support portal only | Someone invited with support levels and nothing else. |
| `STANDARD` | Workspace member | Anyone else: a member of your team who also has a support level. |

A portal-only agent (`SUPPORT`) has an account for the support portal and
nothing more:

- It is always a Member, and it can hold only the two support levels. Giving
  it another grant or another role is refused (`SUPPORT_MEMBERSHIP_GRANT_ROLE`,
  `SUPPORT_MEMBERSHIP_ROLE`). The database holds the role half of this itself
  (a check constraint on the membership), and every change to a membership's
  role, kind or grant levels takes a lock on the membership first, so two
  changes made at the same moment cannot add up to an agent who is an admin
  or holds a full-access grant. Should such a row exist all the same, the
  API refuses it (`SUPPORT_PORTAL_ONLY`) instead of honouring the role or the
  grant.
- It cannot use the operator panel or the operator API. Outside the routes of
  an Application it has a level on, it reaches only its own account (password,
  two-factor, passkeys, sessions, confirming its email, accepting an
  invitation) and the lookup that finds its portal. Everything else answers
  403 `SUPPORT_PORTAL_ONLY`. Signing in to the panel sends it to its portal,
  and the panel shows it its account pages and nothing else (see "An agent's
  own account").
- It cannot create a personal access token or use one, and it cannot connect
  or use an MCP client. Approving an MCP connection for a workspace where the
  account is a portal-only agent is refused, from a session in any workspace.
- It cannot create a workspace from the workspace it is a portal-only agent of. That is a
  limit on the membership, not on the person: on a deployment where anyone may
  sign up (`OPERATOR_SIGNUP_MODE=open`), the same person can create an operator
  account of their own, and with it a workspace of their own, whether or not
  you invited them. Nothing in that workspace is yours.
- It cannot take itself out of the workspace. Removing a member is a
  workspace route, and those are closed to it. An owner or admin removes it
  on the Team page.

The kind is decided when the invitation is sent, stored on it (`kind` on the
invitation), and does not change on its own. An invitation for the Member
role whose grants are all support levels makes a portal-only agent; any other
invitation makes a workspace member. Resending an invitation keeps its kind:
resending a portal-only agent's invitation with a level that is not a support
level is refused (`SUPPORT_MEMBERSHIP_GRANT_ROLE`), and resending it with no
grants leaves it a portal-only agent's. To invite the person as a workspace member instead, revoke
the invitation and send a new one.

A person who is already in the workspace keeps the kind they have, whatever
the invitation says. A portal-only agent who accepts an invitation as an owner or
admin stays a Member and portal-only, and takes from it only the support
levels it carries. Make them a workspace member first.

To change it, use the actions in the Panel access column, or:

```http
PUT /api/v1/tenant/workspace/members/:id/kind
{ "kind": "STANDARD" }
```

Owners and admins only. Making someone portal-only needs them to be a
Member (`SUPPORT_MEMBERSHIP_ROLE` otherwise) with no grant other than a support
level (`SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS` otherwise). The change takes
effect on their next request and is recorded as
`workspace.member_kind_changed`.

Making someone portal-only also revokes what they hold for that workspace
that an agent cannot have: their personal access tokens, and every connected
MCP client. They are revoked, not suspended. Making the person a workspace
member again does not bring them back; the person creates new tokens and
connects their clients again. The response and the recorded event say how many
of each were revoked (`revoked.apiTokens`, `revoked.mcpGrants`). Their browser
sessions are kept: the same sign-in is what the support portal uses.

### An agent's own account

An agent sets up two-factor sign-in and passkeys, changes their
password and ends their sessions in the operator panel, under **Account**
(`<panel address>/account/security`). The support portal has no such pages.
Signed in to the panel, a portal-only agent sees those pages under a plain header with a
link back to the portal. Every other panel page sends them to
`/support-agent`, and so does accepting a support invitation. That page is one
screen: what is left to do before the portal opens (confirm the email address
where the deployment requires it; set up two-factor sign-in when a portal they
can use requires it and they have none), then a button per portal, including
portals in their other workspaces. Each button signs them in to the portal
with their panel session (see "Signing in from the panel"). With nothing left
to do, exactly one portal and no workspace where they use the panel, the page
forwards to that portal at once, so give agents the account address itself, or
set `PANEL_URL` on the portal (below): the portal then links to it from its
header and from the "Set up two-factor sign-in first" refusal, through the
panel's sign-in page (`/login?next=/account/security`) so a signed-out agent
lands on it after signing in.

An agent whose email address is unconfirmed, on a deployment that confirms
addresses, cannot add a second factor or a passkey until it is confirmed. The
notice at the top of the account pages sends the confirmation email. An agent
who creates their account from the invitation link that was emailed to them
starts confirmed: that link carries a second secret (`mbx`) that only the
email had, and signing up with it proves the mailbox. The invitation token on
its own does not, because the person who sent the invitation is shown it.

### Signing in from the panel

The portal's sign-in page takes an email and a password. An agent who joined
with Google or GitHub, a passkey or an email link may have no password, so the
page also offers **Sign in another way**, which signs them in with the Rekey
panel session they have (or asks them to sign in to the panel first, any way
the panel offers), and **Forgot password?**, which opens the panel's reset
page. Both need `PANEL_URL` on the portal and `SUPPORT_PORTAL_URL` on the
panel.

The round trip:

1. The portal's `/<slug>/session/start` makes a random state and keeps it,
   with the portal's slug and the page to open afterwards, in an httpOnly
   cookie, then sends the browser to the panel's `/support-agent/handoff`
   with only the state's SHA-256 (the binding).
2. The panel calls `POST /api/v1/tenant/support-portal/handoff` with its
   session (`{ slug, binding }`). The API checks that the caller may use that
   portal, and returns a one-time code (256 random bits, stored only as a
   hash, single use, valid 60 seconds). The panel answers with a page that
   posts the code to the portal's `/<slug>/session/handoff` in a form body.
   The page submits itself, and shows a "Continue to <portal host>" button
   for a browser that runs no script.
3. The portal reads its cookie and calls `POST /api/v1/tenant/auth/support-handoff`
   with `{ code, slug, state }`. The API spends the code, checks the slug and
   the state against the binding, checks again that the panel session is
   still live, the account and membership still exist and the caller may
   still use the portal, and returns a new browser session in that portal's
   workspace. The portal stores it and redirects to the page the sign-in was
   for.

The code is never in a URL, so no access log, history entry or `Referer`
holds it. The page that carries it is `Cache-Control: no-store`, sent with
`Referrer-Policy: no-referrer`, and has its own Content-Security-Policy: one
inline script and one inline style, allowed by a per-response nonce, and
`form-action` limited to the portal's origin. A browser applies `form-action`
to the redirect after the post too, so `SUPPORT_PORTAL_URL` must be the exact
origin the portal is served from, not an address that redirects (http to
https, or another host).

The portal spends every well-formed code it is sent, whether or not this
browser holds a state for that portal, so a code that reaches the wrong
browser is gone after one try. A code that arrives in a URL (`GET
/<slug>/session/handoff?code=...`) is spent and refused. A code made for
someone else's session cannot sign this browser in (the bindings differ), and
the state cookie is only accepted for the portal it was made for. A failed
attempt spends the code.

The state cookie is `__Host-rk_support_handoff`: `Secure`, `Path=/`, no
`Domain`, so a sibling host cannot set or overwrite it, and `SameSite=None`,
because it has to come back on the panel's cross-site post. On plain-HTTP
development (`localhost`, where the panel and the portal are one site) it is
`rk_support_handoff`, `SameSite=Lax`, without `Secure`; a portal served over
HTTPS never reads that name.

The new session is an ordinary browser session: it claims no second factor,
so a portal that requires one still asks the account to have one. Personal
access tokens and MCP clients cannot ask for a code. Both steps are recorded
(`operator.support_handoff_issued`, `operator.support_handoff_redeemed`); the
code is never. Issuing is rate limited per account.

If the panel session has expired, the panel's sign-in comes first and the
sign-in carries on to the portal afterwards.

Codes live in Redis (`REDIS_URL`), shared by every API instance. In
production an API that cannot reach Redis refuses to issue or spend a code
(503 `DEPENDENCY_UNAVAILABLE`) rather than keep codes in its own memory,
where another instance could not find them. Only the test suite keeps them
in memory.

### Removing an agent

Removing a person on an Application's Support team page takes away their level
on that Application, and nothing else:

- A workspace member stays in the workspace and keeps any other access.
- A portal-only agent keeps their account and their place in the workspace. If
  that was their last level they can still sign in, and reach nothing until
  they are given a level again. They are still listed on Team → Support
  agents.

To take a person out of the workspace, remove them on the Team page.

A support grant is unlike the other grants in three ways:

- **It reaches a write only through a named action.** A route says which
  support action it performs. A support grant is admitted when the
  Application's settings list that action for its level. Every other write
  route is closed to it, whatever scope the route needs.
- **It works only from a browser session.** A personal access token or an MCP
  client holding a support grant is refused (`SUPPORT_SESSION_REQUIRED`).
- **A member's own scopes still apply.** If you restricted a member's scopes,
  a support level does not reach an action whose scope you took away.
- **It is off until you switch the portal on.** With the portal off, a support
  grant reaches nothing on that Application.

## Setting it up

In the panel, open the Application. Two pages hold the support portal, both
for owners and admins only (neither is offered to anyone else): Settings,
Support portal for the portal itself, and Customers, Support team for the
people, with three tabs: Agents, Permissions and Activity.

1. Under Settings, Support portal, switch the portal on and choose the rules:
   - **Require two-factor** (on by default). A support grant is refused until
     its holder has TOTP or a passkey on their account.
   - **Require a reason** (on by default). Every support action must carry one.
2. Under Permissions, choose which actions each level holds.
3. Under Agents, add people: promote an existing member, or invite someone by
   email. An invited person joins with that one level, and their account is for
   the support portal only (see
   [Panel access](#panel-access-support-portal-only-or-workspace-member)). Giving
   an existing member a level replaces any other access they have to this
   Application, after you confirm it; their panel access stays as it is.

The Agents tab lists everyone with a level on the Application, with their
level, panel access and whether they have a second factor, and the
invitations not yet accepted, with when they expire (an expired one can be
sent again). Team → Support agents lists the same people across every
Application, one row per person.

An agent is an operator account, never one of the
Application's end users. Someone new therefore has to be able to create an
operator account, which `OPERATOR_SIGNUP_MODE` decides:

| Mode | An invited person without an account |
|---|---|
| `open` | creates one from the invitation link |
| `invite` | creates one from the invitation link; nobody uninvited can |
| `closed` | cannot join: the installation creates no accounts at all |

`invite` is the setting for a team that adds agents by email. On a `closed`
installation the panel and the invitation page both say so.

The portal's title is yours to set. Its logo and colour are the hosted
portal's branding, so the two match.

Over HTTP, with an owner or admin session:

```http
PUT /api/v1/tenant/applications/:id/support-portal
{
  "enabled": true,
  "name": "Acme Help Desk",
  "requireMfa": true,
  "requireReason": true,
  "agentActions": ["sign-in.unlock", "devices.release"],
  "seniorActions": ["sign-in.unlock", "devices.release", "ban", "unban"]
}
```

The body replaces the settings whole. A key left out takes its default.
`GET` on the same path returns the settings, every action with its label, and
what the caller may do.

## The actions

| Action | Routes it opens |
|---|---|
| `sign-in.unlock` | Clear a sign-in lockout |
| `sign-in.send-verification` | Resend the verification email |
| `sign-in.send-password-reset` | Send a password reset email |
| `sessions.revoke` | End one session, or all of them |
| `devices.release` | Release one device, or all of them |
| `devices.block` | Block and unblock a device |
| `licenses.release-activation` | List one customer's licences (`?endUserId=`) and their machines, release a machine |
| `support-mode.manage` | Open, change and end a support case, add notes |
| `ban` | Ban a customer |
| `unban` | Lift a ban |
| `billing.refund` | Refund a payment |
| `billing.grant-credits` | Add up to 1,000,000 credits at a time. Removing credits, and booking a credit refund, stay with the billing roles |

By default the Support level holds the first eight and Senior support holds all
twelve.

Both levels read customers, their devices, sessions, ban state and support
cases. Senior support also reads payments and subscriptions. Neither reads API
keys, sign-in settings, billing settings, webhooks or the activity log.

Not available to either level, whatever you configure: changing a customer's
role or plan, creating or deleting customers, erasure, data export,
impersonation, cancelling a subscription, and every Application setting. Those
stay with owners, admins and full-access grants.

## What is recorded

Every support action writes a security event **before** it runs, and the
action is refused if the event cannot be written:

| Event | When |
|---|---|
| `operator.support_action` | A support grant was admitted to an action. Metadata: `action`, `level`, `reason`, `route`, and `endUserId` when the route names a customer. |
| `operator.support_action_denied` | A support grant was refused. Metadata: `level`, `code`, and `action` when the route has one. |

Two more are written after the fact, for the workspace and not for one
Application:

| Event | When |
|---|---|
| `operator.support_membership_denied` | A portal-only agent's account was refused outside the support portal: any request with a token or over MCP, and any request from a session that would have changed something. Metadata: `via`, `code`, `route`. A refused read from a session is not recorded. |
| `workspace.member_kind_changed` | An owner or admin changed a person's panel access. |

The route's own event (for example `end_user.unlocked_by_operator`) is written
as before. In the panel, Support team, Activity lists both, filtered by agent,
customer, type or date. Over HTTP:

```http
GET /api/v1/tenant/security-events?applicationId=<id>&actorType=operator&actorId=<operator id>
```

## Sending a reason

A reason travels in a header, percent-encoded so any language survives:

```http
POST /api/v1/tenant/applications/:id/end-users/:euid/unlock
X-Rekey-Support-Reason: Locked%20out%20after%20a%20password%20manager%20change
```

It is 1 to 500 characters after decoding. The header is read only for a
support grant; owners, admins and other grants are not asked for one.

Two exceptions. Adding a note to a support case needs no reason, even where
the Application requires one: the note is itself the record of why. And
resending the verification email or sending a password reset also takes the
reason in the body, which allows 280 characters, so the portal holds those
two to 280.

## Running the app

The portal is `apps/support`, a Next.js app on port 3051. It needs:

| Variable | What |
|---|---|
| `REKEY_URL` | The API's address as the portal reaches it |
| `INTERNAL_CALLER_SECRET` | Optional. The same value as the API's, when the API requires it |
| `SUPPORT_TRUSTED_PROXIES` | Optional. How many reverse proxies sit in front of the portal. Unset or 0: no forwarded address is believed |
| `SUPPORT_PROXY_SECRET` | Needed with the above. The secret your reverse proxy presents as `X-Rekey-Proxy-Secret`, so the portal believes its `X-Forwarded-For` |
| `PANEL_URL` | Optional. The operator panel's public address, for example `https://panel.example.com`. With it the portal links an agent to the panel's Account, Security page (see "An agent's own account"), offers "Forgot password?" and "Sign in another way" on its sign-in page (see "Signing in from the panel"). Without it, or with an address a browser cannot open such as `http://panel:3031`, the portal names the page in words, shows no link, and offers password sign-in only |

Set `SUPPORT_PORTAL_URL` on the panel to the portal's public origin so the
Support portal settings page can show each Application's address,
`<SUPPORT_PORTAL_URL>/<application slug>`. Without it the page names the variable instead of an address.

With `pnpm dev` the portal runs on <http://localhost:3051>. Add these to the root `.env` so the panel shows its address and the portal links back to the panel:

```sh
SUPPORT_PORTAL_URL=http://localhost:3051
PANEL_URL=http://localhost:3031
```

In `docker-compose.prod.yml` the service is behind the `support` profile and
does not start unless you ask for it. Set `SUPPORT_HOST` and
`SUPPORT_PROXY_SECRET` (for example `openssl rand -hex 32`) in `.env`, and
`SUPPORT_PORTAL_URL=https://<SUPPORT_HOST>` for the panel, then:

```bash
COMPOSE_PROFILES=support docker compose -f docker-compose.prod.yml up -d
```

With the profile on and `SUPPORT_HOST` unset, the `support` container stops at
once and logs why, rather than serving on an address nothing routes to. Its
health check is `/healthz`, which answers without the API.

The portal calls the API from a fixed address on the private `rekey-edge`
network (`REKEY_SUPPORT_EDGE_IP`, default `10.203.53.12`), which the API
trusts for the visitor's address the same way it trusts the panel's. In the
development `docker-compose.yml` the portal starts with the `full` profile on
<http://localhost:3051>.

## Turning it off

Any one of these is enough, and none of them removes a grant, a ban, a support
case or an event:

- Switch the portal off for the Application. Its support grants reach nothing.
- Remove a person's grant.
- Do not run the `support` service. Unset `SUPPORT_PORTAL_URL` on the panel as well,
  or the Support portal settings page keeps showing an address that no longer answers.

## Errors a caller should handle

| Code | Status | When |
|---|---|---|
| `SUPPORT_PORTAL_NOT_FOUND` | 404 | No portal at this slug for the caller: unknown, a disabled Application, or the caller is not in its workspace. On the public look-up (`/support-portal/config/:slug`) also a portal that is switched off. |
| `SUPPORT_PORTAL_NO_LEVEL` | 403 | From `resolve` and the sign-in handoff: the caller is in the workspace but may not use this portal (see [Who can use it](#who-can-use-it)). It carries no details, and it is the same answer whether the portal is on or off, so it says nothing about the Application. |
| `SUPPORT_PORTAL_DISABLED` | 403 | The portal is off for the Application. Only to someone who could use it, with `details.portalName`, the portal's public title. |
| `SUPPORT_HANDOFF_INVALID` | 401 | A sign-in code from the panel is unknown, expired, already used, for another portal, or was not started in this browser. A code sent in a URL is spent and answered with this. |
| `DEPENDENCY_UNAVAILABLE` | 503 | From the sign-in handoff: the API cannot reach Redis, where the codes are kept. |
| `SUPPORT_SESSION_REQUIRED` | 403 | A support grant was used with a token or an MCP client. |
| `SUPPORT_MFA_REQUIRED` | 403 | The Application requires a second factor and the caller has none. |
| `SUPPORT_ACTION_NOT_ALLOWED` | 403 | The caller's level does not hold this action, or the route has none. |
| `SUPPORT_REASON_REQUIRED` | 400 | The Application requires a reason and the request carried none, or one that is blank or longer than 500 characters. |
| `SUPPORT_PORTAL_ONLY` | 403 | A portal-only agent's account called a route outside the support portal, or used a token or MCP. |
| `SUPPORT_MEMBERSHIP_GRANT_ROLE` | 409 | A portal-only agent was given a grant other than a support level. |
| `SUPPORT_MEMBERSHIP_ROLE` | 409 | A portal-only agent was given a role other than Member, or an owner or admin was made portal-only. |
| `SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS` | 409 | A member holding a grant other than a support level was made portal-only. |
