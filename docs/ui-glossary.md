# Interface glossary

One word per concept on every screen Rekey draws: the operator panel, the
customer portal, the support portal and the `@rekey.dev/react` components.
The API, the SDK method names, routes, scopes and event names keep their own
words; the right-hand column says which one a developer will meet there.

The readers are developers and small teams. Use the words they already know
from other dashboards, and never a word that only makes sense inside Rekey.

## Who and what

| Say | Not | Means | API word |
|---|---|---|---|
| Product | application, project | One thing you sell or run, with its own customers, keys and settings. In the customer portal and the React components the reader is inside it, so it is "the app" or its name. | `application` |
| Workspace | organization, account | Your own group of products and the people who run them. | `tenant`, workspace |
| Member | teammate, user | A person in a workspace, or in a customer's team. | member |
| Customer | end user, user | A person signed in to one of your products. The portal says "you". | `endUser`, user |
| Team account | organization, company | A shared account several customers belong to. The customer portal and the React components say "team". | `organization` |
| Support team, support agent | ticket handler | Members who use the support portal. A support level (Support, Senior support) sets what they can do. | support level |
| Support case | ticket | One open piece of support work on one customer. | case |

## Billing

| Say | Not | Means | API word |
|---|---|---|---|
| Plan | product, tier | What a customer buys. | `plan` |
| Price | amount, cost | What a plan costs in one currency. A plan can have one price per currency. | `PlanPrice` |
| Subscription | membership | A customer on a renewing plan. | `subscription` |
| Payment | charge, transaction | Money received once. | `payment` |
| Coupon | discount code, promo | A code that lowers a price. | `coupon` |
| What is included | entitlements, features | What a plan unlocks. | `entitlements` |
| Failed-payment recovery | dunning | Reminder emails and retries after a payment fails. | `dunning` |
| Billing setup | gateway config | Connecting Stripe, PayPal or another provider. | billing config |
| Cancelled, cancel | canceled | The interface spells it with two Ls, like licence. Status values stay `CANCELED`. | `canceled` |

## Software and devices

Spelling: visible text uses British "licence" (and "cancelled"). Routes, API
fields, scopes, event names and identifiers keep the API's `license` and
`canceled`, so `/licenses`, `licenseId` and `CANCELED` do not change.

| Say | Not | Means | API word |
|---|---|---|---|
| Licence, licence key | license | A key that unlocks your software. | `license` |
| Seat | slot, activation | One place a licence may be used at once. | seat |
| Computer | machine, activation | Something a licence is activated on. "Free this seat" gives it back. | `activation`, machine |
| Device | machine, session | Something a customer signs in from, counted against the plan's device limit. "Release" frees it, "Block" refuses it. | `device` |
| Release | build, upload | A version of your software you publish for download. | `release` |
| Version | build number | The version string of a release, such as 2.4.1. | `version` |
| Installer | binary, artifact | The file a customer downloads. | file |

## Signing in

| Say | Not | Means |
|---|---|---|
| Sign in, sign out, sign up | log in, log out, register | The verbs. "Sign-in" is the noun. |
| Two-factor | MFA, 2FA, multi-factor | A code from an authenticator app at sign-in. "Turn on two-factor", "Turn off two-factor". |
| Sign-in link | magic link | The emailed link a customer clicks. The panel calls the sign-in method "Magic link", the name developers search for. |
| Passkey | WebAuthn credential | |
| Session | token, login | One signed-in browser or app. |
| Secret key, publishable key | API secret, public key | The two kinds of API key. Never put a secret key in a browser. |

## Actions

| Say | When |
|---|---|
| Delete | It is gone and cannot come back. Always behind a confirmation that names what goes. |
| Remove | It leaves a list but still exists elsewhere (a member from a team, a computer from a licence). |
| Revoke | A key, token, invitation or session stops working. |
| Archive | It is hidden from new use and can be restored. |
| Turn on, turn off | A setting. Not enable or disable in button text. |
| Ban, block | Ban refuses a customer everywhere; block refuses one device. |

## Checks

`apps/panel/test/owner-copy-words.test.ts` fails when an old panel word
returns, and `apps/panel/test/glossary-words.test.ts` does the same for the
words above across the panel, both portals and the React components.
