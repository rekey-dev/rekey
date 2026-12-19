# Referrals

A referral program pays partners for the buyers they bring. A partner shares a
link or a code; Rekey credits each new buyer to the partner who brought them,
works out the commission on every payment that buyer makes, takes it back in
proportion when a payment is refunded or charged back, and tells you what is
payable to whom.

Rekey never pays a partner. You pay them on your own rails (a bank transfer,
PayPal, Wise, store credit) and record the payout in Rekey, which takes it off
what they are owed.

## Concepts

- **Program**: belongs to one Application and is named by a permanent `key`.
  It pays `PERCENT` of what a buyer pays (`basisPoints`, 2000 is 20%) or a
  `FLAT` amount per payment in each currency it lists, on the `FIRST_PAYMENT`
  only or `RECURRING` up to a cap. Only an `ACTIVE` program attributes buyers
  or earns.
- **Partner**: an end user of the Application who earns in one program, with up
  to 10 active codes. Only an `APPROVED` partner's codes work.
- **Code**: what goes in a link as `?ref=<code>`, or what a buyer types.
- **Attribution**: one buyer credited to one partner. The first valid one wins
  (`FIRST_TOUCH`, the default) unless the program is `LAST_TOUCH`, and it is
  fixed once the buyer pays. A buyer who has already paid is never attributed.
  A self-referral is stored as `REJECTED`; a buyer who shares a device with the
  partner is held `IN_REVIEW`, earning but not payable until an operator
  approves.
- **Ledger**: signed entries per partner and currency (accruals, reversals,
  adjustments, payouts). Amounts are integers in minor units and currencies
  are never added together. Commission is payable after the program's
  `holdDays` (default 30).

## Setting up a program

In the panel, open the Application and choose Referrals under Products and
pricing, then New program. Or with the operator API (an operator token with `applications:write`; reads need `read`):

```bash
curl -X POST "$REKEY_URL/api/v1/tenant/applications/$APP_ID/referrals/programs" \
  -H "Authorization: Bearer $OPERATOR_TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"partners","name":"Partner program","commissionKind":"PERCENT",
       "basisPoints":2000,"appliesTo":"RECURRING","commissionMonths":12}'
```

- `attributionWindowDays` (default 60): days from a click on a link to the
  attribution.
- `conversionWindowDays`: days from attribution to the first payment; past it
  the attribution expires and earns nothing. Null is no limit.
- `planSlugs`: plans that earn. Empty is every plan.
- `partnerApproval` (default on): partners who join wait for an operator.

Add a partner yourself with `POST .../referrals/partners` (`programId`,
`endUserId`), or let end users join (below). Approve, suspend or re-rate one
with `PATCH .../referrals/partners/:partnerId`, and add a vanity code with
`POST .../referrals/partners/:partnerId/codes`. `GET .../referrals/attributions`
lists who each partner brought, with `status` and `reason`.

## Capturing a referral link in Next.js

Two steps. In the browser, `captureReferral` from `@rekey.dev/react` sees
`?ref=<code>`, calls `POST /api/v1/referrals/clicks` with the publishable key,
and keeps the signed token in a first-party `rekey_ref` cookie (`SameSite=Lax`)
until the program's window closes. In a first-touch program a token already
kept stays; in a last-touch program a newer link replaces it. The
token holds no personal data and cannot be edited to stretch the window.

```tsx
// app/referral-capture.tsx
'use client';
import { useEffect } from 'react';
import { captureReferral } from '@rekey.dev/react';
import { rekeyBrowser } from '@rekey.dev/nextjs/client';

export function ReferralCapture() {
  useEffect(() => {
    captureReferral(rekeyBrowser()).catch(() => undefined);
  }, []);
  return null;
}
```

Render `<ReferralCapture />` in your root layout. The click route allows 30
calls a minute per visitor address, which is why the browser makes it and not
your server.

Then, on the server, credit the new user right after sign-up. `attributeReferral`
reads the cookie, sends it with your secret key (`billing:write`, which `*`
keys hold) and deletes it:

```ts
// app/sign-up/actions.ts
'use server';
import { attributeReferral, signUp } from '@rekey.dev/nextjs/server';

export async function register(formData: FormData) {
  const { user } = await signUp({ email: String(formData.get('email')), password: String(formData.get('password')) });
  await attributeReferral(user.id).catch(() => null);
}
```

It resolves `{ attributed }`, or `null` when there was no cookie. The answer
never says why a buyer was not attributed, so a partner cannot probe which
accounts count as the same person; the operator sees the reason on the
attribution. A token the API refuses is deleted; any other failure throws and
keeps the cookie, so catch it where a sign-up must not fail over a referral.

### A browser-only React app

With the user's access token in the page, `captureReferral` does both steps:
pass the token and it credits the signed-in user and clears the cookie.

```tsx
import { useEffect } from 'react';
import { captureReferral, type RekeyBrowserClient } from '@rekey.dev/react';

export function ReferralCapture({ client, accessToken }: { client: RekeyBrowserClient; accessToken: string | null }) {
  useEffect(() => {
    captureReferral(client, accessToken).catch(() => undefined);
  }, [client, accessToken]);
  return null;
}
```

### Codes typed at checkout, and your own capture

A code the buyer typed is accepted from your server only, with the secret key,
because anyone can type any code. The browser call takes the link token alone.
From your server, name the user:

```ts
const { attributed } = await rekey.referrals.attribute({ endUserId: 'eu_123', code: 'ada-20' });
```

Send exactly one of `token` and `code`.

## The partner dashboard

`GET /api/v1/referrals/me`, with the end user's token, returns each program
they are a partner in: their codes, how many buyers they brought and how many
paid, balances and payable amounts by currency, and the 20 most recent payouts.
Nothing about any buyer.

The hosted portal shows the same page at `/<slug>/referrals` while the
Application has a program that is not archived. A link to
`/<slug>/referrals?join=partners` offers a signed-in customer to join the
`partners` program. To build it into your own app instead:

```tsx
// app/partners/page.tsx
import { redirect } from 'next/navigation';
import { auth } from '@rekey.dev/nextjs/server';
import { rekey } from '@/lib/rekey';

export default async function Partners() {
  const session = await auth();
  if (!session) redirect('/sign-in');
  const accounts = await rekey.referrals.partner(session.accessToken);
  return (
    <ul>
      {accounts.map(({ partner, programName, referred, paying, balances }) => (
        <li key={partner.id}>
          {programName}: share ?ref={partner.codes[0]?.code}. {referred} referred, {paying} paying.{' '}
          {balances.map((b) => `${b.payable} ${b.currency} payable`).join(', ')}
        </li>
      ))}
    </ul>
  );
}
```

An end user joins a program with `rekey.referrals.join(accessToken, 'partners')`,
which gives them one random code; in a program with `partnerApproval` the code
works once you approve them. Joining again returns the same partner.

## Paying partners

The panel's Referrals page lists what each partner can be paid now, and a
partner's page records payouts, voids and adjustments. With the API,
`GET .../referrals/payable` lists one row per partner and currency with a
positive amount payable now, largest first. `GET
.../referrals/partners/:partnerId/ledger` shows every entry behind it.

After you pay, record it with `POST .../referrals/partners/:partnerId/payouts`
(`amount`, `currency`, `method`, `externalReference`). A payout larger than
what is payable is refused with `REFERRAL_PAYOUT_EXCEEDS_PAYABLE`. A payout
recorded in error is voided with `POST .../referrals/payouts/:payoutId/void`,
and `POST .../referrals/partners/:partnerId/adjustments` corrects a balance
with a signed amount and a note. Approving or rejecting an attribution held for
review is `POST .../referrals/attributions/:attributionId/review`.

These money writes take a workspace OWNER or ADMIN in an operator session. An
operator token, an API key and the MCP are refused, and each write is recorded
in the audit log.

## Agents

`@rekey.dev/mcp` reads referrals with the operator token: `list_referral_programs`,
`list_referral_partners`, `get_referral_partner_ledger` and
`get_referral_payable`. It has no tool that records, voids or adjusts a payout.

## Errors

| Code | When |
| --- | --- |
| `REFERRAL_CODE_UNKNOWN` (404) | A click on a code that does not exist, is disabled, or whose partner or program is not active. `captureReferral` ignores it. |
| `REFERRAL_REFERENCE_REQUIRED` (400) | A server attribution with both or neither of `token` and `code`. |
| `REFERRAL_TOKEN_REQUIRED` (400) | A browser attribution without `token`, or with a `code`. Send a typed code from your server. |
| `REFERRAL_TOKEN_INVALID` (400) | A token that is not one Rekey signed for this Application. |
| `REFERRAL_PROGRAM_NOT_FOUND` (404) | Joining a program key that is not `ACTIVE`. |
| `REFERRAL_PAYOUT_EXCEEDS_PAYABLE` (409) | A payout larger than what the partner may be paid now. |
