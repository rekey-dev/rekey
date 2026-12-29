# MCP server — operator + integrator guide

Rekey hosts **two MCP surfaces**:

1. **Per-Application end-user MCP** at `/api/v1/mcp/<slug>` — end-users sign
   into one of your Applications via OAuth 2.1 + PKCE and read their own
   account through five tools. Full RFC 8414 / 9728 / 7591 stack.
2. **Operator MCP** at `/api/v1/tenant/mcp` — workspace operator reads their
   own workspace (applications, end-users, payments, webhook health, security
   events). Two auth paths: OAuth 2.1 + PKCE with workspace picker at consent
   (preferred), or PAT-Bearer with an `rp_op_…` token (headless / non-browser).

**On Rekey Cloud, the operator MCP is the one to connect an agent to**
(`https://api.rekey.dev/api/v1/tenant/mcp`). The separate stdio package
[`@rekey.dev/mcp`](../packages/mcp/README.md) is a third, local option, and its
read tools need the deployment-wide `SUPER_ADMIN_KEY`, so it is self-host only.
The same goes for [`@rekey.dev/cli`](../packages/cli/README.md).

The full operator-facing guide is published at
[**rekey.dev/docs/mcp**](https://rekey.dev/docs/mcp). This file is the
repo-level cross-reference for developers working on the API itself.

The per-Application OAuth AS described below is also the deployment's **OpenID
Provider** when `authConfig.oidcEnabled` is set — same issuer, same clients,
same grant, plus a discovery document, `id_token` and `/userinfo`. See
[docs/oidc-provider.md](oidc-provider.md); the two toggles are independent.

## Which switch wins

Four settings turn MCP access off. Each governs one server, and they never
reach across: the two operator settings do nothing to the end-user MCP, and
`authConfig.mcpEnabled` does nothing to the operator MCP.

| Switch | Scope | Governs | What "off" refuses |
|---|---|---|---|
| `OPERATOR_MCP_ENABLED` (env, default on) | Deployment | Operator MCP | Everything. The JSON-RPC endpoint, its OAuth server and both well-known forms are never registered, so every `/api/v1/tenant/mcp` path answers `404 ROUTE_NOT_FOUND`, refresh and registration included. |
| `operatorMcpEnabled` (Workspace settings, default on) | Workspace | Operator MCP for that workspace | Every access token for the workspace, PAT or OAuth, gets `403 OPERATOR_MCP_DISABLED` at the MCP endpoint, and consent (`POST …/oauth/grant`) refuses with the same 403. The token endpoint does not check it: refresh keeps rotating and an already-issued code still exchanges, but the access token they mint is refused at the endpoint. Nothing is revoked. |
| `OPERATOR_MCP_DYNAMIC_REGISTRATION` (env, default `open`) | Deployment | Operator MCP client registration | Only `POST …/oauth/register`, which answers `403 CLIENT_REGISTRATION_DISABLED`; `registration_endpoint` leaves the metadata. Existing clients, consent, tokens and refresh are untouched. |
| `authConfig.mcpEnabled` (per Application) | Application | End-user MCP at `/api/v1/mcp/<slug>` | The JSON-RPC endpoint and its protected-resource metadata answer `404 MCP_NOT_FOUND`, and the `mcp:account` scope is no longer offered. The authorization server (register, authorize, token, introspect) stays up while `authConfig.oidcEnabled` is on. |

The deployment switch is decided first, at boot: with it off, no request ever
reaches the workspace switch or the registration setting. With it on, those two
are independent of each other; the workspace switch cuts access for one
workspace without revoking anything, so switching it back on restores every
connected agent without a new consent, while the registration setting only
stops new clients from appearing. A non-member, or a token already ended by a
password change or sign-out everywhere, gets the generic `401` before the
workspace switch is consulted, so only the workspace's own credentials learn
it is off. None of the four affects operator PATs on `/api/v1/tenant/operator/*`,
which is not the MCP server.

## TL;DR

```
panel  →  Applications  →  <app>  →  MCP tab  →  Enable MCP
        copy the MCP URL → paste into your client → user signs in → done.
```

## Where the code lives

| Concern | File |
|---|---|
| OAuth AS routes (mounted at `/api/v1/mcp/:slug/oauth/*` + `/.well-known/*`) | `apps/api/src/modules/mcp/mcp.routes.ts` |
| Path-insertion well-known routes (RFC 8414 / 9728 root-level) | `apps/api/src/modules/mcp/mcp.well-known.routes.ts` |
| AS service — issuer URL, discovery metadata, scope grant, token mint, registration | `apps/api/src/modules/mcp/oauth.service.ts` |
| OIDC layer — provider metadata, ID Token, identity claims | `apps/api/src/modules/mcp/oidc.service.ts` |
| MCP JSON-RPC handler — `initialize`, `tools/list`, `tools/call`, `ping` | `apps/api/src/modules/mcp/mcp-server.ts` |
| Tool definitions (the five read-only account tools) | `apps/api/src/modules/mcp/account-tools.ts` |
| Which MCP server a token is for (RFC 8707) | `apps/api/src/modules/mcp/mcp-resources.ts`, settings routes in `mcp-resources.routes.ts` |
| Per-Application gate (`authConfig.mcpEnabled`) | `apps/api/src/modules/mcp/oauth.service.ts` (`resolveMcpApp`) |
| Panel UI — operator-side toggle + setup card | `apps/panel/src/app/(authed)/applications/[id]/mcp/page.tsx` |
| Marketing page — public guide | `apps/marketing/src/app/docs/mcp/page.tsx` |
| Tests | `apps/api/test/mcp.test.ts`, `apps/api/test/mcp-org-binding.test.ts`, `apps/api/test/mcp-token-bound-to-its-server.test.ts` |

## URL layout

For an Application with slug `<slug>`, given `PUBLIC_WEBHOOK_BASE_URL=https://api.rekey.dev`:

| Concern | URL |
|---|---|
| MCP endpoint (JSON-RPC over HTTP POST) | `https://api.rekey.dev/api/v1/mcp/<slug>` |
| Authorization-server metadata (RFC 8414) | `…/api/v1/mcp/<slug>/.well-known/oauth-authorization-server` |
| Protected-resource metadata (RFC 9728) | `…/api/v1/mcp/<slug>/.well-known/oauth-protected-resource` |
| Path-insertion form (RFC 8414 §3) | `https://api.rekey.dev/.well-known/oauth-authorization-server/api/v1/mcp/<slug>` |
| Dynamic client registration (RFC 7591) | `…/api/v1/mcp/<slug>/oauth/register` (POST) — see the toggle below |
| Authorization endpoint | `…/api/v1/mcp/<slug>/oauth/authorize` (GET + POST) |
| Token endpoint | `…/api/v1/mcp/<slug>/oauth/token` (POST) |
| Introspection (RFC 7662) | `…/api/v1/mcp/<slug>/oauth/introspect` (POST) |
| Device authorization (RFC 8628), off by default | `…/api/v1/mcp/<slug>/oauth/device_authorization` (POST), see [Sign in from a CLI or TV](#sign-in-from-a-cli-or-tv) |

The MCP endpoint replies `401` + `WWW-Authenticate: Bearer resource_metadata="<protected-resource-url>"`
on unauthenticated calls, so any RFC-compliant MCP client auto-discovers the rest of the flow.

### Protect your own MCP server

`protectMcp` from `@rekey.dev/node/mcp` puts Rekey sign-in in front of an MCP
server you run. In the panel open your product, Developers, MCP. Turn MCP on,
then add your server under **Your own MCP servers**: its URL exactly as clients
connect to it, a name customers will recognise, and the scopes your tools use,
if any. Then wrap your handler:

```ts
import { protectMcp } from '@rekey.dev/node/mcp';

const mcp = protectMcp({
  apiUrl: process.env.REKEY_URL!,
  applicationSlug: 'acme',
  resource: 'https://mcp.example.com/mcp',
});

interface RpcRequest {
  id?: number | string;
  method: string;
}

export default {
  fetch: mcp.fetchHandler(async (request, { userId }) => {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = (await request.json()) as RpcRequest;
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'acme', version: '1.0.0' },
        });
      case 'tools/list':
        return reply({
          tools: [{ name: 'whoami', description: 'Who is signed in', inputSchema: { type: 'object' } }],
        });
      case 'tools/call':
        return reply({ content: [{ type: 'text', text: userId }] });
      default:
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
  }),
};
```

`fetchHandler` works with any server that takes a Web `Request` and returns a
`Response`. It serves the protected-resource metadata at `mcp.metadataUrl`
(here `https://mcp.example.com/.well-known/oauth-protected-resource/mcp`, so
route that path to it too), answers a missing or bad token with `401` and the
`WWW-Authenticate` header an MCP client follows to sign in, and gives your
handler the user. When Rekey cannot be reached it answers `503`, not `401`.

In any other server, call the parts yourself:

```ts
import { McpTokenError, protectMcp } from '@rekey.dev/node/mcp';

const mcp = protectMcp({
  apiUrl: process.env.REKEY_URL!,
  applicationSlug: 'acme',
  resource: 'https://mcp.example.com/mcp',
});

export async function authorize(authorization: string | undefined) {
  try {
    const { userId, organizationId, scopes } = await mcp.verify(authorization);
    return { status: 200, userId, organizationId, scopes };
  } catch (err) {
    if (!(err instanceof McpTokenError)) throw err;
    return { status: err.statusCode, headers: { 'WWW-Authenticate': err.challenge } };
  }
}

export const metadata = { url: mcp.metadataUrl, body: mcp.protectedResourceMetadata() };
```

What to know before you rely on it:

- **Tokens are checked on your server.** A token for your server is signed with
  the key Rekey publishes at `/.well-known/jwks.json`. `verify` checks the
  signature, `iss`, `aud` and `exp` there and then. It fetches the keys once,
  keeps them five minutes, and fetches again when a token names a key it does
  not know. No secret key is needed.
- **A signature cannot show a revocation.** A token lives one hour. Until then a
  server that checks it alone accepts it, even after the user signed out
  everywhere, was erased or banned, or left the organization. To honour those at
  once, pass `verify: 'introspect'` with your `secretKey`: every request then
  asks Rekey. A refresh is refused in either mode.
- **A token belongs to one server.** `verify` accepts only a token whose `aud`
  is your `resource`. A token for Rekey's hosted account tools, for another of
  your servers, or from an OpenID Connect sign-in is refused with
  `MCP_TOKEN_INVALID`, and Rekey's hosted tools refuse yours with `401`.
- **Your scopes are yours.** List them in the panel and check `scopes` per
  tool, or pass `requiredScopes` to refuse any token without them. No scope is
  required by default. `mcp:account` reads the hosted tools and is never granted
  for your server.
- **`issuer` is the public address** clients sign in at. When your server
  reaches Rekey at an internal `apiUrl`, pass the public
  `https://…/api/v1/mcp/<slug>` as `issuer`. Tokens name the public address, so
  without it every token is refused.

### How a token is bound to your server

Clients send your server's URL as `resource` (RFC 8707) when they start the
sign-in; MCP clients read it from the metadata `protectMcp` serves. Rekey
compares it with the hosted MCP endpoint and the servers you listed:

| `resource` on `/oauth/authorize` | The token is for |
|---|---|
| Not sent, or the hosted endpoint `…/api/v1/mcp/<slug>` | Rekey's hosted account tools, as before. `aud` is that endpoint. |
| A server listed under **Your own MCP servers** | That server. `aud` is its URL. |
| Anything else, sent twice, or not a valid URL | Nobody. The client gets `invalid_target`. |

**Comparison.** The scheme and host ignore case, a default port is dropped, and
a bare host is the same with or without its slash. The rest is compared exactly:
`https://mcp.example.com/mcp` and `https://mcp.example.com/mcp/` are two servers.

**Scopes.** A request can ask for the scopes you listed, plus `openid`, `profile`
and `email` where the Application offers them. Asking for none grants every
scope you listed. When none of the scopes asked for can be granted, the client
gets `invalid_scope`.

**Consent.** The page names the client, then your server and its host ("Claude
wants to use Acme Notes (mcp.example.com) as you"), lists what your scopes say
they allow, and says that what the server can do is decided by your product. It
says nothing about reading the account, because such a token cannot.

**Refreshes.** The server is fixed at consent and carried through every refresh.
A token request may repeat `resource`; naming another server is refused with
`invalid_target`, and the code or refresh token is not spent.

**Removing a server** ends its tokens: they introspect as inactive, and a refresh
answers `invalid_grant`. A server that checks signatures alone accepts the ones
already issued until they expire. Listing the same URL again makes unexpired ones work
again. Turning MCP off for the Application does the same for every server.

The list is `authConfig.mcpResources`, read and replaced with
`GET` / `PUT /api/v1/tenant/applications/:id/mcp-resources`:

```json
{
  "resources": [
    {
      "uri": "https://mcp.example.com/mcp",
      "name": "Acme Notes",
      "description": "Your notes, from any assistant.",
      "scopes": [{ "name": "notes:read", "description": "Read your notes" }]
    }
  ]
}
```

At most 10 servers with 10 scopes each. URLs are https, or http on localhost.

### What a token for your server carries

It is a JWT in the RFC 9068 shape, signed `RS256` with the same key as OpenID
Connect ID Tokens and published at the `jwks_uri` in the discovery document.

| Claim | Value |
|---|---|
| Header `alg`, `typ`, `kid` | `RS256`, `at+jwt`, the key's id in the JWKS |
| `iss` | The Application's authorization server, `…/api/v1/mcp/<slug>`: the `issuer` in discovery |
| `aud` | Your server's URL, as listed |
| `sub` | The end-user's id |
| `client_id` | The OAuth client the user approved |
| `scope` | The scopes granted, space-separated |
| `oid` | The organization the connection acts for. Absent for a personal one |
| `exp`, `iat`, `jti` | One hour after issue, issue time, a unique id |
| `typ` | `mcp_access` |

Without `protectMcp`, any JWT library can check it. Allow `RS256` only, never
the algorithm the token names, and require `typ: at+jwt`, `iss` and `aud`. The
key set is shared by the whole deployment, so a check that skips `iss` accepts
another product's users.

The token carries no `applicationId`, so a service that verifies end-user
sessions the way [jwks.md](jwks.md) describes refuses it.

Tokens for the hosted account tools are not like this. Only Rekey reads those:
they stay `HS256`, carry no `iss` or `client_id`, and cannot be verified
elsewhere.

### Introspection from your own MCP server

To honour a revocation before the token expires, call introspection
(`protectMcp({ verify: 'introspect' })`, or `rekey.mcp.introspect(token)` in
`@rekey.dev/node`) with the Application's **secret** key, typically on every tool
call. Its answer names the issuer (`iss`) and, for a token of your own server,
the client (`client_id`). Introspection answers
for every token of the Application, so refuse one whose `aud` is not your
server's URL as listed in the panel; `protectMcp` does this for you. That call counts
against the secret key's own budget, the same one every other secret-key call
spends: 30000 a minute per key by default (`RATE_LIMIT_API_KEY_MAX`, see
[rate-limits.md](rate-limits.md)). It is not held to a sign-in limit, and one
backend address serving every user is fine. A call without a valid secret key
(none, a publishable key, a forged key) is answered `401 invalid_client` and
counted against the caller's address at 100 a minute (`RATE_LIMIT_MAX`), where
it also feeds the rejected-credential block.

The answer is never cached on Rekey's side and is sent with
`Cache-Control: no-store`, so a token Rekey has stopped honouring (the user
erased, every session revoked, the organization binding no longer valid) reads
`active: false` on the next call. If your volume is high enough to matter, you may cache an
`active: true` answer in process for a few seconds (never past its `exp`),
keyed by a hash of the token. That trades exactly that many seconds of
revocation latency for fewer calls; do not cache for longer than you would
accept a revoked token still being honoured.

## Scopes + grants

| Field | Value |
|---|---|
| `scopes_supported` | `["mcp:account"]` — read the signed-in user's own data. Prefixed with `openid`/`profile` when the Application also has `oidcEnabled`, and `email` on top of that when it has `requireEmailVerification` ([why](oidc-provider.md#why-email-needs-requireemailverification)). |
| `response_types_supported` | `["code"]` |
| `grant_types_supported` | `["authorization_code", "refresh_token"]`, plus `urn:ietf:params:oauth:grant-type:device_code` while [sign-in from a CLI or TV](#sign-in-from-a-cli-or-tv) is on |
| `code_challenge_methods_supported` | `["S256"]` (PKCE mandatory) |
| `token_endpoint_auth_method` (per client) | `"none"` (public client; PKCE replaces the secret) |

These are the scopes of the hosted tools. A server of your own has the ones you
list for it: see [How a token is bound to your server](#how-a-token-is-bound-to-your-server).

The MCP JSON-RPC endpoint requires the `mcp:account` scope on the presented
token — a token granted only OIDC scopes gets `403 insufficient_scope`.

A request naming scopes this AS cannot grant is refused with `invalid_scope` at
the authorization endpoint. Only a request naming **no** `scope` parameter at
all falls back to `mcp:account`, which is the pre-OIDC behaviour MCP clients
depend on. (`scope=openid` against an MCP-only Application used to hit that
fallback and receive a working `mcp:account` token.)

### Dynamic client registration

`POST /oauth/register` is governed by `authConfig.dynamicClientRegistration`,
**default `true`**. With it off the endpoint answers `403
CLIENT_REGISTRATION_DISABLED` and `registration_endpoint` disappears from both
discovery documents; existing clients keep working. Leave it open for MCP —
clients self-register as their first act — and close it once the clients that
need to exist do, especially on an Application that is also an OpenID Provider.

### Sign in from a CLI or TV

An app that cannot open a browser and receive a redirect (a CLI on a server, a
TV) shows its user a short code. The user types it on a phone or computer, signs
in there, sees what is asking and allows or denies it. This is the device
authorization grant, RFC 8628. The app ends up with the same tokens the browser
flow gives for the same scopes, refresh token included.

**It is off by default**, per Application. Turn it on under OAuth clients in the
panel, or:

```bash
curl -X PATCH "$REKEY_URL/api/v1/tenant/applications/$APP_ID/auth-config" \
  -H "Authorization: Bearer $OPERATOR_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "deviceAuthorizationEnabled": true }'
```

`mcpEnabled` or `oidcEnabled` must be on too. Leave it off unless a client needs
it: with any device flow, someone can start a sign-in on their own machine and
talk your customer into typing the code. The page warns about that, but cannot
prevent it. Like the other switches that open a public sign-in surface, it is
an operator-console decision: the operator MCP's `update_auth_config` does not
accept it.

**1. Register the client**, once, and ship its `client_id` in the app.
Registration requires a redirect URI, which this flow never uses, so give a
loopback one:

```bash
export ISSUER="$REKEY_URL/api/v1/mcp/<slug>"
curl -X POST "$ISSUER/oauth/register" -H "Content-Type: application/json" \
  -d '{ "client_name": "Acme CLI", "redirect_uris": ["http://127.0.0.1/callback"] }'
```

**2. Ask for a code.** `scope` and `resource` are optional and are checked as
the authorization endpoint checks them:

```bash
curl -X POST "$ISSUER/oauth/device_authorization" \
  -d client_id="$CLIENT_ID" --data-urlencode "scope=openid mcp:account"
```

```json
{
  "device_code": "…",
  "user_code": "WDJB-MJHT",
  "verification_uri": "https://portal.example.com/<slug>/activate",
  "verification_uri_complete": "https://portal.example.com/<slug>/activate?user_code=WDJB-MJHT",
  "expires_in": 600,
  "interval": 5
}
```

**3. Show** `user_code` and `verification_uri`. A QR code of
`verification_uri_complete` saves typing; show the code beside it, because the
page asks the user to compare the two.

**4. Poll** every `interval` seconds until the answer is not
`authorization_pending` or `slow_down`:

```bash
curl -X POST "$ISSUER/oauth/token" \
  -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
  -d device_code="$DEVICE_CODE" -d client_id="$CLIENT_ID"
```

| Answer | Meaning |
|---|---|
| `200` with tokens | Allowed. The code is spent: a second request gets `invalid_grant`. |
| `400 authorization_pending` | Nobody has answered yet. Keep polling. |
| `400 slow_down` | Under five seconds since the last poll. Wait longer between polls. |
| `400 access_denied` | The user chose Deny. Stop. |
| `400 expired_token` | Ten minutes passed. Ask for a new code. |
| `400 invalid_grant` | The code is unknown, already used or another client's; or, after the user allowed it, their sessions were ended, they were banned, or they left the organization they chose. |
| `400 unsupported_grant_type` | The switch is off. |

**Where the user goes.** With the hosted portal on, `/<slug>/activate` in the
portal, with every sign-in method the portal offers. Otherwise a page the API
renders at `…/oauth/device`, which takes a password (and a two-factor code).
`hostedAuthorizeUrl` is not used here. To build a page of your own, sign the user
in, take the code, and call these from your server with a secret key holding
`auth:write` and the user's token in `X-Rekey-User-Token`:

- `POST …/oauth/device/preview` `{ "user_code" }` answers who is asking, for
  which scopes and resource, and the organizations the user can act for.
- `POST …/oauth/device/answer` `{ "user_code", "allow", "organization_id"? }`.

`verification_uri` does not change, so the app must show your page's address
itself. An impersonated session is refused on both.

**Limits.** Ten wrong codes from one account, or thirty from one address, in 15
minutes refuse further codes until the window ends (`RATE_LIMITED` on the two
routes above). An Application with `deviceBinding: 'required'` cannot approve
codes from the portal or the API's page, whose sessions hold no device; an
approval needs a session that does, through a page of your own.

**Storage.** Codes live in Redis for their ten minutes and a few more, under a
hash; neither code is stored. Losing Redis loses the sign-ins in progress and
nothing else. Each approval is recorded as `user.device_code_approved` in
the security log. Turning the switch off ends codes already shown, allowed or
not; devices already signed in stay signed in.

### Organization binding

A connection can act for one of the end-user's organizations instead of for
them personally. The choice is made once, at consent, and belongs to the grant.

**When it is offered.** The Application has `authConfig.organizationsEnabled`,
the grant includes `mcp:account` or is for an MCP server of your own (an OIDC
sign-in alone never asks), and the user can act for at least one organization in this Application: a member whose
role is not disabled. Everyone else sees the consent page exactly as before and
gets a code in one step.

**The consent page.** After a successful sign-in (password, plus MFA when
required) the page asks "Act for": the personal account, preselected, or one of
those organizations. The sign-in is carried to this second step by a signed,
10-minute `mcp_consent` token that pins the client, redirect URI, PKCE
challenge, granted scope, MCP server and nonce, so the hidden fields cannot be edited in
between. The chosen organization is re-checked against the user's memberships
on submit; an id edited into the form, or one from another Application, is
refused and the choice asked again. The token is not single-use, and needs no
stored one-time check: resubmitting it only mints another code for the same
client, redirect URI and PKCE challenge, and each code is single-use and
redeemable only with that client's verifier.

**Session handoff.** `POST /oauth/authorize/grant` takes `organization_id`:
an organization the user can act for (`403 ORGANIZATION_NOT_MEMBER` /
`ORGANIZATION_ROLE_DISABLED` otherwise), or `null` for personal. Omitted is
personal too, even when the session has an active organization (`oid`):
binding an organization is always an explicit choice, so a handoff integration
written before this cannot start acting for a team without asking. It is a `400 INVALID_GRANT_REQUEST` on a grant that has
neither `mcp:account` nor an MCP server of your own, or on an Application without organizations.

A hosted authorize page (`authConfig.hostedAuthorizeUrl`) that uses the
handoff must show a consent screen before it calls `/grant`: MCP clients
register themselves, so a page that mints on arrival delivers a signed-in
user's `mcp:account` grant to whichever client a link names.
`POST /oauth/authorize/preview` returns what that screen needs (client name,
confirmed redirect URI, granted scopes, signed-in account) and mints nothing.
Pass both calls the `resource` your page received. When the answer's `resource`
is not null, the grant is for a server of your own: name it and its host on the
screen, and describe its `scopes` instead of the account.
See [auth.md](auth.md#acting-as-an-openid-connect-provider-for-another-app).

**Where it lives.** The authorization code (`oauth_auth_codes.organization_id`),
then the refresh chain (`refresh_tokens.grant_organization_id`, carried across
every rotation like `scope`), and the access token's `oid` claim. Token
introspection reports it as `oid`.

**When membership ends, the binding fails closed.** Leaving the organization,
being removed, having the role disabled, or the organization being deleted:

- a live access token is refused at the MCP endpoint (`401 invalid_token`),
  at `/oauth/userinfo` (`401 invalid_token`) and introspects as
  `{ "active": false }`;
- the refresh grant answers `400 invalid_grant` ("This connection acts for an
  organization you can no longer act for"), before rotating, so the chain is
  left as it was. Rejoining (or re-enabling the role) makes it work again; the
  user can also reconnect and choose another account.

It never degrades to the personal account: a client told it acts for Acme would
go on reporting the user's own plan and balance as Acme's.

**Grants made before this existed** have no binding and stay personal, with the
same tools and the same subject as before.

## Tools

All zero-argument; scoped to `(applicationId, endUserId)` of the access token,
and to the bound organization where the table says so. The billing tools pick
their subject with the helper `GET /auth/me?include=`, `GET /users/me/licenses`
and `GET /credits/me/ledger` use (`billingSubjectOrganization`): the bound
organization is the subject only when the Application bills organizations
(`billingConfig.billingSubject: "org"`); otherwise they answer for the user
personally, because in a user-billed Application an organization holds no
subscription. `organizationId` in their output says which subject answered.
`GET /billing/subscription` is the exception on the HTTP side: without
`?organizationId=` it always answers for the user personally, so it matches
`get_subscription` for an organization only when that id is passed.

| Tool | Returns |
|---|---|
| `get_profile` | `{ id, email, emailVerified, role, metadata, createdAt, organization }`. `organization` is the bound organization with the user's role in it, `{ id, name, slug, role, baseRole }`, in any Application, or `null` for a personal grant. |
| `get_subscription` | `{ status, provider, currentPeriodEnd, cancelAt, price, plan, organizationId } \| null`. `price` is what the subscription is charged, `{ id, currency, amount, formatted }` or `null` when it records no price of its own; `plan` is `{ slug, name, interval, price }` with the plan's default price in the same shape (`null` for a plan with no flat price). Every `amount` is an integer in the minor units of its `currency`. It is the subscription `GET /billing/subscription` reports for the same subject, picked by the same ranking (`billingService.getCurrentSubscription`), without `providerCapabilities` |
| `get_credits` | `{ balance, organizationId }`, the organization's shared pool or the user's own balance (`creditsService.getBalance`) |
| `list_licenses` | `{ licenses: [{ id, kind, status, organizationId, seatsAllowed, expiresAt, createdAt }], organizationId, truncated }` (no keys): the same rows `GET /users/me/licenses` returns for the same subject (`licensesService.listForEndUser`), with fewer fields (no `keyPrefix`), the user's own plus, when bound in an org-billed Application, the organization's pool. Newest 100; `truncated: true` when there are more. |
| `list_my_devices` | `{ devices: [{ id, label, status, firstSeenAt, lastSeenAt, releasedAt }] }` (no IPs, no operator notes). Always personal: a device belongs to a person. |

`get_subscription`, `get_credits` and `list_licenses` refuse when the
Application has billing disabled, as the REST reads they mirror do: the call
returns `isError: true` with `{ "error": "...", "code": "BILLING_DISABLED" }`.

No tool returns license keys, password hashes, provider credentials, or any
other Application's data.

## Connecting

See [rekey.dev/docs/mcp](https://rekey.dev/docs/mcp) for the full
end-user-facing setup (Claude Code CLI, Claude Desktop `mcp.json`, Cursor,
custom HTTP client, hand-rolled curl walkthrough).

## Per-app kill switch

Bumping `Application.tokenGeneration` invalidates every MCP access token issued
for that Application immediately, at the hosted endpoint and in introspection.
Clients see `401` + a fresh challenge and re-run the OAuth flow. A server of your
own that checks signatures alone accepts a token until it expires.

## Tests

`apps/api/test/mcp.test.ts` covers:

- `mcpEnabled` gating (404 when off, 200 when on)
- RFC 8414 metadata discovery (both suffix + path-insertion forms)
- RFC 9728 protected-resource metadata
- RFC 7591 dynamic client registration (redirect-URI allowlist, public-client shape)
- PKCE enforcement (S256 only)
- Authorization-code flow end-to-end
- Refresh-token rotation
- Audience binding (tokens for app A rejected by app B)
- `tokenGeneration` kill-switch

`apps/api/test/mcp-org-binding.test.ts` covers the organization binding:
consent with a choice, token and refresh claims, each tool in org-billed and
user-billed Applications, pre-binding grants, and the refusals (not a member,
another Application, left, role disabled, organization deleted, edited consent
step, session handoff).

`apps/api/test/sign-in-from-a-cli-or-tv.test.ts`,
`device-code-answered-in-the-portal.test.ts` and `device-codes-in-redis.test.ts`
cover the device grant.

---

## Operator MCP

Mounted at `/api/v1/tenant/mcp`. JSON-RPC over HTTP POST. Bearer-authed by
**either** an operator PAT (`rp_op_…`) or an OAuth 2.1 access token
(`typ: op_mcp_access`) — one hybrid guard covers both.

### Where the code lives

| Concern | File |
|---|---|
| Route + JSON-RPC dispatch | `apps/api/src/modules/tenant-mcp/tenant-mcp.routes.ts` |
| MCP server (initialize / tools/list / tools/call / ping) | `apps/api/src/modules/tenant-mcp/tenant-mcp-server.ts` |
| Operator tool definitions | `apps/api/src/modules/tenant-mcp/operator-tools.ts` |
| Operator tool definitions (writes) | `apps/api/src/modules/tenant-mcp/operator-write-tools.ts` |
| Operator tool definitions (organization membership) | `apps/api/src/modules/tenant-mcp/operator-organization-tools.ts` |
| Operator tool definitions (releases) | `apps/api/src/modules/tenant-mcp/operator-release-tools.ts` |
| Hybrid bearer guard (PAT **or** OAuth JWT) | `apps/api/src/modules/tenant-mcp/bearer-auth.ts` |
| PAT resolution (shared with `/api/v1/tenant/operator/*`) | `apps/api/src/middleware/operator-token-auth.ts` |
| Panel UI — connection guide | `apps/panel/src/app/(authed)/account/(home)/mcp/page.tsx` |

### Auth model

Two credentials, one hybrid guard (`tenant-mcp/bearer-auth.ts`): a PAT resolved
via `resolveOperatorToken`, or an OAuth JWT verified by
`lib/operator-mcp-jwt.ts`. The PAT was Phase 1; OAuth landed in Phase 2 so
an operator's Claude Desktop / Cursor client can run the browser flow instead of
being handed a long-lived secret to paste.

- PAT verification is a SHA-256 hash lookup against the unique
  `TenantApiToken.tokenHash` index — no scan, no timing oracle.
- Membership is re-checked on every request, on **both** paths. Removing the
  operator from the workspace instantly invalidates every token bound to it.
- A support agent's membership (`kind: SUPPORT`, see
  [support-portal.md](support-portal.md)) holds no operator MCP credential.
  Consent for such a workspace is refused (403 `SUPPORT_PORTAL_ONLY`), the
  token endpoint refuses the code exchange and the refresh (`invalid_grant`,
  with a description that starts `SUPPORT_PORTAL_ONLY`), and every call with
  a PAT or an access token is refused. Making a member a support agent revokes
  their PATs and MCP grants for that workspace; they do not come back when the
  person is made a workspace member again.
- Read tools need `read` (the default scope every PAT has) or
  `mcp:operator:read`. Two of them additionally carry a role floor:
  `list_invitations` and `recent_security_events` are `minRole: 'ADMIN'`, so a
  MEMBER cannot pull the workspace security log through an agent when the HTTP
  route refuses them. `minRole` is honoured on read tools, not only writes.
- Write tools are default-deny on two independent axes: write capability
  (`mcp:operator:write` on the OAuth path, `applications:write` for a PAT) **and**
  a workspace role clearing the tool's `minRole` (ADMIN unless the tool says
  otherwise). Both are re-checked at call time, not only at `tools/list`, so a
  dispatch bug can't turn into an unauthorized write.
- Workspace scoping is structural — `TenantApiToken.tenantId` (or the JWT's
  `tid`) binds a token to exactly one workspace, so every tool sees only that
  workspace's data.

### Read tools (`operator-tools.ts`)

| Tool | Notes |
|---|---|
| `get_workspace_overview` | counts + MRR per currency |
| `list_applications` | per-app endUserCount, activeSubs, apiRequestsLast24h |
| `list_members` | operators in workspace + role |
| `list_invitations` | pending workspace invitations — **`minRole: ADMIN`** |
| `list_member_grants` | a member's per-application grants (application and `APP_ADMIN`, `APP_BILLING` or `APP_VIEWER`), by `tenantUserId` from `list_members`. **`minRole: ADMIN`** |
| `recent_payments` | filter by `status`, `limit` |
| `recent_subscriptions` | filter by `status`, `limit` |
| `recent_billing_events` | one Application's billing log, newest first; filter by `type`, `endUserId`, `subscriptionId`, `paymentId`, `currency`, `from`, `to`; page with `cursor`. See [billing-log.md](billing-log.md) |
| `get_billing_stats` | one Application's figures, one entry per currency in every list (`mrr`, `revenueLast30d`, `monthlyRevenue`, `unverified`), the reporting currency first. No total across currencies. Needs `billing:read` |
| `get_reporting_currency` | the currency an Application reports in. Needs `billing:read` |
| `preview_checkout_routing` | which price and provider a buyer in a `country` would get, and why, for one `plan` or every active plan; with `couponCode`, what the coupon takes off or the refusal it would get; with `endUserId`, whether they hold each plan's required plan. Opens no checkout. Needs `billing:read` |
| `list_price_fallbacks` | how often a buyer was charged the default price because their currency could not be charged, grouped by plan, currencies and country. Counts only. Needs `billing:read` |
| `get_billing_reconciliation` | where the billing log and the payments, refunds and subscriptions disagree, for a period of at most 31 days. Needs `billing:read` |
| `get_payment` | one payment by id, with the `provider` that took it, whether it is `refundable` through Rekey and the `refundBlockedReason` when it is not: the judgement `create_refund` makes before it asks a provider. Needs `billing:read` |
| `list_payment_refunds` | every refund recorded against one payment, oldest first. Needs `billing:read` |
| `list_licenses` | an Application's licenses, newest first, paged with `limit` and `offset`. `keyPrefix` only, never the key. Needs `billing:read` |
| `list_subscription_imports` | an Application's subscription import runs, newest first, with `counts` per outcome and `stale`. Needs `billing:read` |
| `list_unapplied_payments` | money a provider took that Rekey never applied, oldest first, filter by `status`. Needs `billing:read` |
| `get_dunning_status` | an Application's failed-payment recovery cases, newest first, filter by `status` or `subscriptionId`. Needs `billing:read` |
| `list_coupons` | an Application's coupons with what each has taken off per currency. Needs `billing:read` |
| `recent_security_events` | filter by `actorType`, `limit` — **`minRole: ADMIN`** |
| `recent_webhook_events` | filter by `provider`, `onlyFailed`, `limit` |
| `recent_failed_webhook_deliveries` | last-N FAILED outbound deliveries |
| `list_webhook_deliveries` | one endpoint's delivery attempts, newest first, with the `payload` sent and the `responseBody` (4 KiB at most); filter by `status` or `eventType`. Needs `developer:read` |
| `application_health` | per-app payment success rate (30d) + outbound webhook success rate (24h), sorted by failure count |
| `get_user_analytics` | one app's user insights (`overview:read`): the `GET .../analytics/users` sections and filters, counts only |
| `get_end_user` | one end-user: verification state, app environment, current subscription |
| `list_end_users` | an Application's end-users, newest first, the rows the REST list returns; `search` matches the email, `limit` (max 100) and `offset` page. Needs `end-users:read` |
| `get_end_user_credits` | an end-user's credit balance and 50 most recent ledger entries. Needs `billing:read` |
| `list_devices` | an end-user's devices, newest activity first, optionally filtered by `status` |
| `list_support_cases` | an application's support cases: open ones oldest first, or closed ones most recently opened first, optionally for one end-user. Each case has its `noteCount`; note bodies are not returned. See [support-mode.md](support-mode.md) |
| `list_organization_roles` | an application's organization-role catalog + each role's `baseRole` tier. Also reports `organizationsEnabled`, and when it is false returns a note naming `update_auth_config`, so an agent asking about roles on an app without organizations gets the next step rather than an empty list |
| `list_organizations` | an application's organizations, newest first, with member and pending-invitation counts. `query` matches name or slug; `limit` (max 100) and `offset` page, with `total` and `hasMore`. Lives in `operator-organization-tools.ts` and needs `organizations:read` |
| `get_organization` | one organization with every member (email, catalog role, base tier) and its pending invitations. Needs `organizations:read` |
| `list_contact_lists` | an application's lists (waitlists, newsletters, contact forms) with member and submission counts, Public capture and archived state. Needs `audience:read`, and a viewer or billing grant is refused as over REST |
| `get_contact_list_stats` | one list by `key`: members by status, joined and left in the last 7 and 30 days, how people joined, and submissions. Needs `audience:read` |

The list tools return counts and never an address, and there is deliberately no
tool that exports or erases contacts: bulk personal data should not flow into an
agent's context, and erasure has no undo. Use the panel or the CSV export route.

No read tool returns refresh tokens, password hashes, license keys, or provider
credentials.

### Write tools (`operator-write-tools.ts`)

Hidden from `tools/list` unless the caller has write capability **and** the role,
and re-checked on `tools/call`:

`create_application`, `create_plan`, `update_plan`,
`set_plan_price`, `remove_plan_price`, `create_coupon`, `update_coupon`,
`set_reporting_currency`, `set_plan_active`, `register_plan_with_provider`,
`create_usage_meter`, `put_plan_entitlement`, `revoke_api_key`,
`invite_member`, `revoke_invitation`, `remove_member`,
`create_organization_role`, `update_organization_role`,
`delete_organization_role`, `add_organization_member`,
`set_organization_member_role`, the three device tools and `close_support_case`.

#### What write access cannot do

Write access is for configuration that gives nobody authority. A write token
(an OAuth grant without `mcp:operator:admin`, or any PAT) cannot make an
OWNER or ADMIN, cannot change where sign-in links or events are sent, and
cannot obtain a credential. Seven of the tools above are capped for that
reason. Each still does MEMBER-level work with write access, and answers
`OPERATOR_MCP_ADMIN_REQUIRED` for the rest:

| Tool | With write access | Needs admin access |
|---|---|---|
| `invite_member` | invite a MEMBER with no apps | invite an OWNER or ADMIN, or a MEMBER with `appGrants` |
| `remove_member` | remove a MEMBER | remove an OWNER or ADMIN |
| `create_organization_role` | a role with `baseRole: MEMBER` | a role with `baseRole` OWNER or ADMIN |
| `update_organization_role` | edit a MEMBER-tier role | edit an OWNER- or ADMIN-tier role, or raise a role to those tiers |
| `delete_organization_role` | delete a MEMBER-tier role, reassigning onto a MEMBER-tier role | delete an OWNER- or ADMIN-tier role, or reassign onto one |
| `add_organization_member` | add with a MEMBER-tier role | add with an OWNER- or ADMIN-tier role, including a default role of that tier |
| `set_organization_member_role` | move a MEMBER-tier member between MEMBER-tier roles | promote to, or change a member who holds, an OWNER- or ADMIN-tier role |

A PAT never carries admin access, so over MCP a PAT can never do the right-hand
column. Use an OAuth connection with `mcp:operator:admin`, or the panel.

The three `*_organization_role` tools author an application's **organization**
role vocabulary: the names a member can hold inside one organization, each
mapped to an OWNER/ADMIN/MEMBER tier that Rekey enforces on. They refuse with
`ORGANIZATIONS_NOT_ENABLED` when the application has organizations switched
off, and the `fix` names `update_auth_config` (an admin tool) so the agent
knows what turns the feature on.

`add_organization_member` and `set_organization_member_role` assign from that
vocabulary: they put an existing end-user into an organization with a role, or
change the role of someone already in it. They reuse the operator REST routes'
service (`POST` / `PATCH /tenant/applications/:id/organizations/:orgId/members`),
so the rules match the panel's:

- The role must be a name in `list_organization_roles` and not disabled
  (`ORGANIZATION_ROLE_UNKNOWN`, `ORGANIZATION_ROLE_DISABLED`). Omitting `role`
  on add uses the catalog's default role.
- Operator authority skips the organization's own hierarchy, so there is no
  "only an OWNER may make an OWNER" check and no last-owner guard. Demoting an
  organization's only OWNER-tier member leaves it without an owner until one is
  assigned.
- Both need `organizations:write`, write capability and at least the ADMIN
  workspace role, and refuse with `ORGANIZATIONS_NOT_ENABLED` while the
  application has organizations switched off. Giving or changing an OWNER- or
  ADMIN-tier role also needs admin access (see the table above).
- An Application, organization or end-user outside the caller's workspace
  reads as not found.
- Each refusal names the tool that repairs it in `fix` (for example
  `ORGANIZATION_ALREADY_MEMBER` points at `set_organization_member_role`).
- Arguments are validated against the advertised bounds before anything runs
  (`VALIDATION_ERROR`), and the three tools carry MCP annotations:
  `list_organizations` is `readOnlyHint`, `set_organization_member_role` is
  `idempotentHint`, neither write is `destructiveHint`.
- The security events (`app.organization_member_added`,
  `app.organization_member_role_changed`) are recorded by the service, so the
  panel and REST routes log the same writes; MCP ones carry `via: operator_mcp`.

Note the axis: `change_member_role` (an admin tool, below) is a **workspace** (operator) role.
The organization tools act on an end-user's role inside one organization. An
org OWNER/ADMIN can still do the same from your app with their own end-user
session, without an operator.

Three write tools act on an end-user's devices: `release_device` (gives the
slot back and revokes the device's sessions), `block_device` (refuses sign-in
from that fingerprint until unblocked) and `unblock_device`. See
[devices.md](devices.md).

Three tools get a customer signed in again or out everywhere: `list_end_user_sessions`
(where they are signed in, without IP addresses), `revoke_end_user_sessions` (ends every
session) and `unlock_end_user` (clears a sign-in lockout; `unlocked: false` means the
lockout was not the problem).

`list_license_activations` lists the machines on a license and
`release_license_activation` frees one seat, for a customer who replaced a computer.

`list_webhook_endpoints` lists an application's endpoints (never their secrets) and
`retry_webhook_delivery` sends one failed or pending delivery again.
`send_test_webhook_event` sends a `webhook.test` event to check a receiver. `list_email_logs`
says what happened to each email Rekey tried to send; filter by `toAddress` to answer
"did this customer get the link, and if not, why".

Some operator routes have no tool on purpose: anything that deletes for good, moves money
without a provider behind it, bans a customer, stores a secret for an outside service or
changes who is in the workspace is done by a person in the panel. The reason for each is
recorded in `apps/api/src/modules/tenant-mcp/surface-coverage.ts`.

`close_support_case` ends the open support case on an end-user, so its
capabilities stop being reported. There is deliberately no tool to open or
change a case: that is done in the panel or over REST. See
[support-mode.md](support-mode.md).

### Release tools (`operator-release-tools.ts`)

| Tool | Kind | Notes |
|---|---|---|
| `list_releases` | read | Every status, newest release date first, `limit` up to 100 and `offset`. Each release carries its stored `artifactUrl`, `sha512`, `size`, `rolloutPercentage` and `upload`; no download link is issued. |
| `get_release` | read | One release by id. |
| `get_release_overview` | read | `newest` per channel and platform (`version`, `rolloutPercentage`, `fullRolloutVersion`, `publishedVersions`), `drafts`, `manifestMirror`. Storage usage and limits are left out. |
| `create_release` | write | Registers a release for a file that is already hosted, by `artifactUrl`, `sha512` and `size`. Rekey does not fetch the file. A `DRAFT` unless `status` is `PUBLISHED` (the REST route defaults to `PUBLISHED`; the tool sends `DRAFT`). It takes no `uploadId`. |
| `publish_release` | write | Sets `status` to `PUBLISHED`. Refused with `RELEASE_UPLOAD_NOT_VERIFIED` or `RELEASE_UPLOAD_FAILED_CHECK` for an uploaded file that has not passed its check. |
| `withdraw_release` | write | Sets `status` to `WITHDRAWN`. The record and the file are kept. |
| `set_release_rollout` | write | Sets `rolloutPercentage`, 1 to 100, on every file of the version on that channel and platform. |

The read tools need `billing:read`. The write tools need write capability,
`billing:write` and at least the ADMIN workspace role, like the other write
tools: they are hidden from `tools/list` without them and re-checked on
`tools/call`. None needs admin access. An Application outside the caller's
workspace reads as `APPLICATION_NOT_FOUND`, and a release id from another
Application as `RELEASE_NOT_FOUND`.

Know what these write tools reach before you grant one. `create_release` with
`status: PUBLISHED`, `publish_release` and `set_release_rollout` at 100 put a
file behind auto-update for every install of the app on that channel and
platform, so whoever holds the token can get code run on your customers'
machines. A signed manifest does not stop that: it names whatever was
published. They stay at write tier because they grant no operator or admin
power and return no credential, which is what separates admin tier, and
because tokens may ship releases by design. Give release tools only to a
token you would trust with your release pipeline.

There is deliberately no tool that reads or sets the bucket credentials, the
download access setting, or that starts an upload or deletes a release. Those
stay with a signed-in operator, as they do for a personal access token over
REST. Each tool calls the service the REST route calls, so the rules and the
errors are the same. See [releases.md](releases.md#staged-rollouts) for what a
rollout percentage means.

### Admin tools

These need `mcp:operator:admin` rather than plain write. They are hidden from
`tools/list` without it, and a call answers `OPERATOR_MCP_ADMIN_REQUIRED`:

| Tool | Why it is admin |
|---|---|
| `update_auth_config` | `appUrl` and `redirectUrls` decide where magic-link and password-reset links land, and the tool can switch off MFA and email verification and open sign-up. |
| `create_webhook_endpoint`, `update_webhook_endpoint` | The URL receives every subscribed event with its end-user data, and creating one returns the signing secret. |
| `change_member_role` | Every role change gives or takes OWNER or ADMIN authority. |
| `mint_api_key` | Returns a raw secret key. |
| `configure_billing_provider` | The secret travels through the MCP client. Its `provider` enum comes from the billing-provider registry, so it includes `external`, and each provider takes the credential fields its module lists (the tool's description names them). |
| `cancel_subscription` | Irreversible. |
| `create_refund` | Refunds a recorded payment in full or in part. It pays money out and cannot be undone. Repeating the same call is one refund. |

`update_auth_config`, the two webhook tools and `change_member_role` were write
tools before 2.2.0. An agent that used them with a write-only connection must
reconnect and approve admin access; a PAT can no longer call them over MCP.

Every amount a billing tool takes or returns is an integer in the minor unit
of its currency. `create_coupon` and `update_coupon` take `basisPoints` for a
percentage or `amounts` with one amount per currency; `amountOff` and
`currency` at the top level are refused with `BILLING_FIELD_REMOVED`.
`update_coupon` also takes `endsAt`, `maxRedemptions` and
`maxRedemptionsPerUser`, each a value or null to remove it; a cap below the
redemptions already held is refused with `COUPON_LIMIT_BELOW_REDEEMED`.

Still not exposed at any tier: delete application, webhook-secret rotation.

Each goes through the same service the panel uses — no MCP-only write path — and
emits a security event on success, so an agent's writes are as auditable as a
human's.

A tool that fails with a Rekey error returns `{ error, code, fix }` in its
result (`isError: true`), the same code and remediation the REST route sends.
Other failures return `{ error }` alone.

### OAuth 2.1 AS (Phase 2 — shipped)

Mirrors the per-Application MCP's OAuth shape, scoped to operators picking a
workspace at consent.

| Concern | File |
|---|---|
| OAuth routes (register / authorize / grant / token / introspect / well-known) | `apps/api/src/modules/tenant-mcp/oauth.routes.ts` |
| OAuth service (PKCE verify, code mint, token issue, refresh rotation) | `apps/api/src/modules/tenant-mcp/oauth.service.ts` |
| Access-token signing + verify | `apps/api/src/lib/operator-mcp-jwt.ts` (JWT `typ: 'op_mcp_access'`, audience-bound to issuer URL) |
| Hybrid Bearer guard (PAT OR JWT) on the MCP endpoint | `apps/api/src/modules/tenant-mcp/bearer-auth.ts` |

#### URL layout (issuer = `https://api.rekey.dev/api/v1/tenant/mcp`)

| Concern | URL |
|---|---|
| Authorization-server metadata (RFC 8414) | `…/.well-known/oauth-authorization-server` |
| Protected-resource metadata (RFC 9728) | `…/.well-known/oauth-protected-resource` |
| Dynamic client registration (RFC 7591) | `POST …/oauth/register` — open by default; `OPERATOR_MCP_DYNAMIC_REGISTRATION=disabled` closes it (403 `CLIENT_REGISTRATION_DISABLED`, and `registration_endpoint` drops out of the metadata). Close it once your clients are connected: registration grants no access on its own, but it allowlists a `redirect_uri` of the registrant's choosing, which is what a consent-phishing link needs. |
| Authorization (redirects the operator to the panel to sign in + pick a workspace) | `GET …/oauth/authorize` — **GET only**; `POST` here is a 404 |
| Consent decision (the panel posts the operator's approval back) | `POST …/oauth/grant` — guarded by `requireTenantSession`, i.e. a panel **session** token; a PAT is deliberately not accepted, because consent is a human act |
| Token (auth-code + refresh) | `POST …/oauth/token` |
| Introspection (RFC 7662) | `POST …/oauth/introspect`, counted against the PAT's operator (600 a minute, `RATE_LIMIT_AUTHENTICATED_MAX`) |

The consent screen names the **host the authorization code will be delivered to**
— the registered `redirect_uri`'s origin — and marks it as not vouched for by
this deployment. That is the paired mitigation for leaving registration open by
default: the one thing on the screen that is not the operator's own is now the
thing the screen points at.

#### Scopes + grants

| Field | Value |
|---|---|
| `scopes_supported` | `["mcp:operator:read", "mcp:operator:write", "mcp:operator:admin"]` |
| `response_types_supported` | `["code"]` |
| `grant_types_supported` | `["authorization_code", "refresh_token"]` |
| `code_challenge_methods_supported` | `["S256"]` |
| `token_endpoint_auth_methods_supported` | `["none"]` (public client; PKCE replaces the secret) |

#### Schema

Three new tables added in migration `20260531230000_operator_mcp_oauth`:

- `tenant_oauth_clients` — RFC 7591 dynamically-registered clients (id, name, redirect_uris, metadata, created_at).
- `tenant_oauth_auth_codes` — single-use 60s codes bound to `(clientId, tenantUserId, tenantId, redirectUri, codeChallenge, scope)`.
- `tenant_mcp_refresh_tokens`: hash-only refresh tokens bound to `(tenantUserId, tenantId, clientId)`; atomically rotated on redeem. Replaying an **already-rotated** token revokes the whole family (every live token for that `(tenantUserId, tenantId, clientId)` triple, not just the replayed one), because on a leak the attacker rotates first and the replay is the legitimate client arriving second. A token that was deliberately revoked (sign-out) is refused without burning anything. A password change or reset, sign-out everywhere, or panel refresh-token reuse revokes every one of the operator's MCP refresh tokens, and the MCP endpoint refuses an access token whose `iat` predates `TenantUser.sessionsInvalidBefore`. Revoking a single panel session leaves MCP connections alone.

#### Token shape

<!-- snippet: no-check a shape written out for reading, not a program -->
```ts
{ typ: 'op_mcp_access', sub: tenantUserId, tid: tenantId, cid: clientId, scope, aud: '<issuer>', iat, exp }
```

Audience-bound to the operator MCP issuer URL — a token signed for this surface won't verify against the per-Application MCP audience (different signing key + different audience).
