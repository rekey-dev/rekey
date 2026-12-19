# Access token exchange

An app that signs its users in against an identity provider directly, with its
own e-mail and password form, ends up holding that provider's access token and
has no browser redirect to run the code flow through. The token exchange trades
that token for a Rekey session:

```http
POST /api/v1/auth/oauth/oidc/token-exchange
Authorization: Bearer <publishable or secret key>

{ "accessToken": "<the provider's access token>" }
```

The body also takes the optional `device` and `client` objects every other
sign-in route takes; `device` is required when the Application sets
`authConfig.deviceBinding` to `required`.

The answer is the same `SignInOutcome` every other sign-in returns: a session,
or an MFA challenge. The end-user is the one a code sign-in through the same
provider reaches, because both store the identity under the provider's `sub`.
That holds when the issuer returns the same `sub` from UserInfo as in its ID
tokens. One that issues a different, pairwise subject at UserInfo will have
the exchange refused with `OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY` for a user
who first signed in through the code flow.

It is off by default and works with the generic `oidc` provider only.

## How the token is checked

Rekey does not parse the token. It calls the UserInfo endpoint the issuer
advertises in its discovery document, with the token as the bearer, and
believes only the answer:

| UserInfo field | Rule |
|---|---|
| `sub` | Required, a non-empty string. The account key. |
| `azp` or `client_id` | Who the token was issued to. One of them must name an entry in `tokenExchangeAudiences`. `aud` is consulted only when neither is present, because it is often an API shared by every client of the issuer. |
| `email` | The address. `preferred_username` is never used here. |
| `email_verified` | Must be the boolean `true` for a new identity to be linked or created, unless the provider config sets `trustIssuerEmails` (below). |

A token is accepted once. This is a second line of defence, not a guarantee:
an opaque token is remembered for a day, so an issuer that honours one for
longer should not be relied on to have it refused here after that. It is remembered until its own `exp` when it is a JWT, else for a day. A second exchange of the same token answers
`OAUTH_ACCESS_TOKEN_REUSED`, so a token copied from a log or a proxy is worth
nothing after the app has used it. If the response to a successful exchange is
lost, the app obtains a new token from the provider and exchanges that. A token
whose exchange was refused after the issuer accepted it (no device
fingerprint, sign-up closed) is not spent, and can be presented again.

## Why the audience list is required

A UserInfo endpoint answers for every access token the issuer has minted: for
any client, any scope and any purpose. Without a check, a token issued to some
other application of the same issuer, obtained with the user's consent for
something unrelated, would open that user's account here. The audience list is
what binds a token to this Application, and the route stays off until it is
set.

This means the issuer's UserInfo response has to say who the token was issued
to. Standard UserInfo responses often do not; an issuer you control can add
`azp`. An issuer that cannot name the party cannot be used with this route.
List client identifiers, not an `aud` value every client of the issuer shares:
listing a shared audience accepts every client's tokens.

## Turning it on

Add `tokenExchangeAudiences` to the provider's config:

```http
PUT /api/v1/tenant/applications/:id/oauth-config/oidc

{
  "clientId": "...",
  "clientSecret": "...",
  "redirectUri": "https://app.example/callback",
  "issuerUrl": "https://login.example.com",
  "tokenExchangeAudiences": ["first-party-app"]
}
```

Omitting the field keeps what is stored, so rotating the client secret does not
turn the exchange off. An empty list turns it off.

## An issuer that does not send `email_verified`

An issuer you run yourself, such as your own website, may not send
`email_verified` at all. Every new identity from it is then refused with
`OAUTH_EMAIL_NOT_VERIFIED`, whatever `requireEmailVerification` says: that
setting governs sessions for unconfirmed accounts, not whether an issuer is
believed about an address. Set `"trustIssuerEmails": true` on the `oidc` config
(or tick "Trust every email address from this issuer" in the panel) and every
address the issuer returns without an `email_verified` claim counts as
verified, in the code flow, the token exchange and account linking alike. An
explicit `email_verified: false` is still believed and refused.

Only do this when nobody can put an address on an account at the issuer
without proving they own it. A trusted address links to, and claims, the
end-user holding it here, including a password account, which loses its
password when claimed. Those end-users are stored as verified, so they pass
`requireEmailVerification` and are reported as verified to apps that sign in
through Rekey. A save that changes `issuerUrl` turns the trust off even when
it sends `true`; save again to give it to the new issuer.

## What it does not do

- **It does not follow the provider's session.** The Rekey session is issued
  once and lives on its own terms. Signing out, a password change or a
  suspension at the provider does not end it; revoke the end-user's sessions
  through the operator API when that matters.
- **It does not create an account from an unverified address.** A `sub` Rekey
  already knows signs in; anything else needs `email_verified: true`, or
  `trustIssuerEmails` on the provider config.
- **It does not link an address to a second subject.** When the end-user holding
  the address is already linked to a different `sub` of the same provider, the
  exchange (and the code flow) answers `OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY`.
  Two accounts at one provider that have each held an address are treated as
  two people. This holds once the end-user's address is confirmed; an
  unconfirmed account is still handed to whoever proves the address. It also
  applies to an issuer whose `sub` changes for the same person (pairwise
  subjects after a client change, an issuer migration): those users must link
  the new identity from a signed-in session, or be erased and re-created.

## Errors

| Code | Status | Meaning |
|---|---|---|
| `OAUTH_TOKEN_EXCHANGE_DISABLED` | 403 | No `tokenExchangeAudiences` for this provider, or the provider cannot check tokens. Nothing was sent to the issuer. |
| `OAUTH_TOKEN_EXCHANGE_UNSUPPORTED` | 400 | The issuer advertises no `userinfo_endpoint`. |
| `OAUTH_ACCESS_TOKEN_REJECTED` | 401 | The issuer answered 401 or 403 for the token. |
| `OAUTH_ACCESS_TOKEN_AUDIENCE` | 401 | The answer named no listed party. |
| `OAUTH_ACCESS_TOKEN_REUSED` | 401 | The token was already exchanged. |
| `OAUTH_EMAIL_NOT_VERIFIED` | 401 | Unknown `sub` and no verified address. |
| `OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY` | 401 | The address belongs to an end-user linked to another `sub`. |
| `OAUTH_ID_TOKEN_INVALID` | 502 | The issuer accepted the token but its answer carried no `sub`, or was not JSON. |
| `OAUTH_USERINFO_FAILED` | 502 | The issuer could not be asked: unreachable, timed out, or answered an error. Retry. |

Every refusal is recorded as a `user.sign_in_failed` security event with
`via: "oauth_token_exchange"` and the code. The token and the issuer's answer
are never stored or logged.

One token may be presented 10 times a minute. Different tokens are bounded
only by the Application's overall sign-in ceiling, so a backend signing in
many users from one address is not throttled as if it were one user. Each
accepted call is one request from Rekey to the issuer. Size
the issuer's own limit for Rekey's egress address accordingly.

## See also

- [Auth](auth.md#oauth-sign-in-and-the-redirect-uri) for the code flow.
- [Errors](errors.md) for the full catalogue.
