# Licence keys in an installed app

How a desktop app, plugin, game or CLI checks a licence key with Rekey. Every call is plain HTTPS with a JSON body, so it works from any language. The examples use curl, Python and C#.

Use the **publishable key** (`rp_pub_…`) in software you ship. It names your product and grants nothing by itself, so it is safe inside a binary. Never ship a secret key. See [api-keys.md](api-keys.md).

## The three calls

| Call | When | What it does |
| --- | --- | --- |
| `POST /api/v1/licenses/verify` | First run, and whenever the user enters a key | Checks the key and takes a seat for this machine |
| `POST /api/v1/licenses/refresh` | Before the licence file's `leaseUntil` | Returns a new licence file. Never takes a seat |
| `POST /api/v1/licenses/deactivate` | On uninstall or "sign out of this computer" | Gives the seat back |

All three take `{ "key": "...", "machineFingerprint": "..." }`. `verify` also takes an optional `label` (for example the computer's name), which the customer sees in their portal.

From Node they are `rekey.licenses.verify`, `rekey.licenses.refresh` and `rekey.licenses.deactivate` in `@rekey.dev/node`.

`verify` and `refresh` also take two optional fields, `appVersion` (`"1.4.0"`) and `os` (`"windows"`). Rekey keeps the last ones sent beside each computer, so the panel and the API can tell you which versions are in use before you drop support for one. They are for reading only: nothing is refused because of them. Letters, digits, spaces and `. _ + ( ) / -` are kept, up to 64 characters, and the rest is dropped. Erasing the customer clears both. The Node and Rust desktop clients send the operating system by themselves, and the version once you give it to them.

`machineFingerprint` is any string that is stable for one machine and different on another: a hash of the hardware id, or a random id you generate once and store. Rekey treats it as opaque.

A key Rekey makes looks like `rl_lic_` followed by 27 letters, digits, `-` and `_`. A key imported from another seller keeps its own shape, so do not check the format in your app: send whatever the user typed, trimmed.

## Read `ok`, not the HTTP status

A bad key is an expected answer, so it comes back as `200` with `ok: false` and a `reason`:

```json
{ "success": true, "data": { "ok": false, "reason": "seats_exhausted" } }
```

| `reason` | Tell the user |
| --- | --- |
| `unknown`, `wrong_application` | That key is not valid for this product. |
| `revoked`, `suspended` | This licence is no longer active. Contact support. |
| `expired` | This licence has expired. |
| `seats_exhausted` | This licence is in use on the most computers it allows. Free one from your account page. |
| `device_blocked` | This computer has been blocked. Contact support. |
| `not_activated` (`refresh` only) | Run `verify` again. |

HTTP errors mean something else went wrong: `401` for a wrong publishable key, `403 BILLING_DISABLED` while the product's billing switch is off, `429` when the app calls too often. Do not lock the user out on those; fall back to the licence file.

## Working offline

On `ok: true`, `verify` and `refresh` return a `licenseFile`: a signed statement that this machine holds this licence. Save it next to your app's settings. With it the app starts with no network.

| Field | Meaning |
| --- | --- |
| `leaseUntil` | 14 days after the file was issued, or the licence's own expiry if that is sooner. Call `refresh` before this whenever the machine is online; once a day is plenty. |
| `graceUntil` | 7 days after `leaseUntil`. Between the two, let the app run and ask the user to go online. After it, ask for the key again. |
| `fingerprint` | The machine the file is for. A file copied to another machine fails the check. |
| `entitlements` | The plan's features and limits when the file was issued, so feature checks also work offline. |

So a machine that never reconnects keeps working for 21 days. The two lengths are the same for every product.

Check the file before trusting it. In this order:

1. `v` is `1`.
2. `kid` names one of the public key sets compiled into your app. Fetch them once, at build time, from `GET /.well-known/license-file-keys.json`. Do not fetch them at run time: an attacker who can redirect that request can sign their own files.
3. The signature holds. The signed bytes are the file without `sig`, encoded as canonical JSON ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785): keys sorted, no spaces). `sig.ed25519` is an Ed25519 signature over those bytes and `sig.mlDsa65` an ML-DSA-65 signature over the same bytes. Check both where your language has ML-DSA-65; Ed25519 alone is acceptable where it does not.
4. `fingerprint` is this machine's and `applicationId` is your product's.
5. The time is before `leaseUntil` (run), or before `graceUntil` (run and ask to go online).

In Node, `@rekey.dev/node` does all five:

```ts
import { verifyLicenseFile, type ReleaseSigningKeySet } from '@rekey.dev/node';

declare const publicKeys: ReleaseSigningKeySet[]; // from /.well-known/license-file-keys.json, compiled in
declare const saved: unknown; // the licenseFile you stored
declare const fingerprint: string;

const check = verifyLicenseFile(saved, { publicKeys, profile: 'dual', applicationId: 'your-application-id', fingerprint });
if (check.ok) {
  show(`Licensed until ${check.file.leaseUntil}`);
} else if (check.code === 'LICENSE_FILE_LEASE_EXPIRED' && check.inGrace) {
  show('Connect to the internet soon to keep using this app.');
} else {
  show('Enter your licence key.');
}
```

`profile: 'dual'` needs Node 24 or newer; use `'ed25519'` on older runtimes. Electron's main process uses a different cryptography library from Node's, and a runtime that cannot check ML-DSA-65 refuses every file with `LICENSE_FILE_BAD_ML_DSA_SIGNATURE`: in Electron use `'ed25519'` unless you have seen `'dual'` accept a real file on the Electron version you ship. For an Electron or Node desktop app, `@rekey.dev/node/desktop` does the whole flow (fingerprint, storage, activate, offline check, refresh); see [electron.md](electron.md). The Rust client in `crates/rekey-client` does the same checks, and the failure codes are listed in [errors.md](errors.md). Test files for your own verifier, with the answer each must give, are in `packages/shared-types/test-vectors/licence-file`.

## Examples

```bash
curl -s https://api.example.com/api/v1/licenses/verify \
  -H "Authorization: Bearer rp_pub_yourproduct_…" \
  -H "Content-Type: application/json" \
  -d '{"key":"rl_lic_…","machineFingerprint":"9f2c…","label":"Studio Mac"}'
```

```python
import json, urllib.error, urllib.request

def verify(key: str, fingerprint: str) -> dict | None:
    request = urllib.request.Request(
        "https://api.example.com/api/v1/licenses/verify",
        data=json.dumps({"key": key, "machineFingerprint": fingerprint}).encode(),
        headers={"Authorization": "Bearer rp_pub_yourproduct_…", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)["data"]
    except (urllib.error.URLError, TimeoutError):
        return None  # offline, 401, 429 or a server fault: not an answer about the key

result = verify(entered_key, machine_id)
if result is None:
    start_from_saved_license_file()
elif result["ok"]:
    save_license_file(result.get("licenseFile"))
else:
    show_message(result["reason"])
```

```csharp
using System.Net.Http.Json;

var http = new HttpClient { BaseAddress = new Uri("https://api.example.com") };
http.DefaultRequestHeaders.Authorization = new("Bearer", "rp_pub_yourproduct_…");

var response = await http.PostAsJsonAsync("/api/v1/licenses/verify",
    new { key = enteredKey, machineFingerprint = machineId });
var data = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("data");

if (data.GetProperty("ok").GetBoolean())
    SaveLicenseFile(data.GetProperty("licenseFile"));
else
    ShowMessage(data.GetProperty("reason").GetString());
```

In JavaScript or TypeScript on a server, use `rekey.licenses.verify(...)` from `@rekey.dev/node`.

## Free trial without an account

Let someone run the full app for a number of days before they buy, with no sign-up, no card and no key.

1. On a plan of kind LICENSE, set **Free trial without an account (days)** in the panel, or `licenseTrialDays` (1 to 365) on the plan routes.
2. On first run, when no licence is saved, the app starts the trial with the publishable key:

```bash
curl -s https://api.example.com/api/v1/licenses/trial \
  -H "Authorization: Bearer rp_pub_yourproduct_…" \
  -H "Content-Type: application/json" \
  -d '{"planSlug":"pro","fingerprint":"9f2c…","label":"Studio Mac"}'
```

The answer has `trial` (`planSlug`, `startedAt`, `expiresAt`) and a `licenseFile`. The file is signed and checked like any other ([Working offline](#working-offline)), with three differences: its `policy` is `trial`, its `subject` is `trial:<id>`, and `leaseUntil` and `graceUntil` are both the end of the trial. So the app needs the network once, to start, and never after. The file carries the plan's features.

- **One per machine and product.** Asking again returns the same trial with the same end date, even for another plan. Once it has ended, the answer is `403 LICENSE_TRIAL_ENDED`. When the hosted portal is on and the plan is on sale, `details.buyUrl` is the page to buy it.
- **It is not a licence.** It takes no seat and is in no licence list or sales figure. Your product → Licences lists trials on their own, and so does `GET /api/v1/tenant/applications/:id/license-trials`.
- **Buying ends it.** Call `verify` with the bought key and save the new file over the trial's.
- **Limits.** One network address can start 5 new trials a day, and one product 5,000. Past that the answer is `429 LICENSE_TRIAL_LIMIT_REACHED` with a `Retry-After` header. An office behind one address can reach the first limit. Trials already started are not affected.
- **Changing the plan** affects trials started from then on. Emptying the field stops new ones.

The fingerprint comes from the customer's own machine, so someone who changes it can get another trial. This keeps honest people to one trial each. It is not copy protection.

In Node, `licence.startTrial('pro')` from `@rekey.dev/node/desktop` starts and saves it, and `check()` then answers `status: 'trial'` with `daysLeft`. In Rust it is `rekey.start_trial("pro")` and `State::Trial`.

## Many keys at once

For a reseller, a bundle, or a company buying for its staff, issue a batch: up to 500 licences in one request, each with its own key, all held by one customer.

In the panel: your product → Licences → **Issue licence** → **Issue several at once**. You get the keys as a list and a CSV file, once.

From a script, with an API token (panel → Account → API tokens):

```bash
curl -X POST "$REKEY_URL/api/v1/tenant/applications/$APP_ID/licenses/batch" \
  -H "Authorization: Bearer $REKEY_API_TOKEN" \
  -H "Idempotency-Key: order-1001" \
  -H "Content-Type: application/json" \
  -d '{"endUserId":"<the reseller>","kind":"PERPETUAL","count":25,"label":"Acme reseller, March"}'
```

Every key is in `data.licenses[].rawKey`. The licences share `data.batchId`: `GET …/licenses?batchId=` lists them, and `POST …/licenses/batch/<batchId>/revoke` ends the ones that still work. Send the `Idempotency-Key` header so a retried request does not issue a second set. `seatsAllowed` is per licence, not for the batch.

## Changing a licence after it is issued

Extend a licence, bring an expired one back, or change how many computers it covers, without giving the customer a new key:

```bash
curl -X PATCH "$REKEY_URL/api/v1/tenant/applications/$APP_ID/licenses/$LICENSE_ID" \
  -H "Authorization: Bearer $REKEY_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"expiresAt":"2027-12-31T23:59:59Z","seatsAllowed":5}'
```

Send any of `expiresAt`, `seatsAllowed` and `updatesUntil`. `expiresAt: null` removes the end date, except on a TIMED licence. `seatsAllowed` applies to a SEATS licence; lowering it below the computers in use removes nobody and refuses new computers until enough are removed. A revoked licence cannot be changed. In the panel, open the licence's computers and use "Change the end date, seats or updates"; from a terminal, `rekey licenses update <licenseId> --app <id> --expires 2027-12-31`. Endpoints subscribed to `license.updated` are told.

## Issuing a key by hand

`POST /api/v1/tenant/applications/:id/licenses` with `endUserId` and `kind` issues one key and returns it once. Two optional fields are worth knowing:

- `planId`, a plan of kind LICENSE in the same product. The licence file then carries that plan's features, exactly as if the customer had bought it. Use it for a key you give away, sell somewhere else, or bring over from another seller.
- `emailKey: true` sends the customer the `license_ready` email with the key. `data.email` in the answer is `sent`, `no_email_delivery` (this server cannot send email) or `not_sent` (the email is switched off, or the address cannot be mailed). In the last two cases pass the key on yourself.

## Sell without sign-up

Put a **Buy** button on your website. The buyer pays without creating an account first, and the licence key is emailed to them.

1. Connect Stripe, and create a plan of kind LICENSE with a price that is paid once.
2. Turn on **Buy without an account** in Panel → your product → Settings → Billing setup → Defaults, or send `{ "guestCheckout": true }` to `PATCH /api/v1/tenant/applications/:id/billing-config`. It is off by default.
3. Add your website under Settings → Allowed origins & IPs, so its pages may call the API.
4. Call `POST /api/v1/billing/checkout/guest` with the publishable key and send the buyer to the `url` it returns:

```html
<button id="buy">Buy Pixelforge Pro</button>
<script>
  document.getElementById('buy').addEventListener('click', async (event) => {
    event.target.disabled = true;
    const response = await fetch('https://auth.example.com/api/v1/billing/checkout/guest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rp_pub_…' },
      body: JSON.stringify({
        planSlug: 'pro',
        successUrl: 'https://example.com/thanks',
        cancelUrl: 'https://example.com/pricing',
      }),
    });
    const { data, error } = await response.json();
    if (data) window.location.assign(data.url);
    else {
      event.target.disabled = false;
      alert(error.message);
    }
  });
</script>
```

In React, use `createGuestCheckout()` on the client from `@rekey.dev/react`. From a server, use `rekey.with({ clientIp }).billing.createGuestCheckout()` in `@rekey.dev/node`, with the visitor's address, because checkouts are limited per address.

**What the buyer gets.** Stripe's page asks for their email address and takes the payment. When Stripe confirms it, Rekey finds or creates the customer with that address, records the payment, issues the licence and emails the key (`license_ready`). Set up email sending before you turn this on: that email is how the key reaches them. Your `successUrl` page should say to check their inbox. The key is never put in a URL. Your webhooks receive `payment.succeeded` and `license.issued` as for any sale. If the address already holds this licence, no second key is issued: the payment is recorded, an update window moves on, and the key they have is emailed again.

**How they reach the portal later.** The account has no password and an unconfirmed email address. They choose **Forgot password** in the portal, or an emailed sign-in link if you offer one, and the link proves the address is theirs. The account is created even when sign-up is closed or limited to some email domains, because the buyer has already paid.

**If the address already has an account.** The licence goes to that account. If the account never confirmed its address and has never paid, its password and sessions are removed first, so that someone who registered the buyer's address before them cannot sign in and read the key. The buyer gets in with **Forgot password** as above.

**What it does not sell.** Subscriptions, credit packs, usage plans, renewing licences, free plans and plans that require another plan need a signed-in customer, and so does a product that bills team accounts. Only Stripe is supported. A coupon that limits uses per customer is refused, because nobody is known until they pay. A coupon with a total limit works; each open checkout holds one use for an hour.

**When there is nobody to give it to.** If Stripe reports no email address, the address belongs to a banned customer, or your workspace has no room for another account, the payment is recorded and no licence is issued. It appears under [Unapplied payments](billing.md#unapplied-payments--money-we-could-not-apply), where you can refund it.

**What a visitor can learn.** Nothing about your customers. The request has no email field, the answer is the same for everyone, and nothing is linked to a customer until the payment arrives. Checkouts are limited per network address (`CHECKOUT_LIMIT_PER_IP_HOUR`) and per product (`CHECKOUT_LIMIT_PER_APP_HOUR`, counted apart from signed-in checkouts).

## A licence that comes with a subscription

When a subscription plan includes a licence, the key works for as long as the customer is subscribed to that plan. After the subscription ends, `POST /licenses/verify` answers `ok: false` with `reason: "expired"`, and a refresh does too, so an installed copy stops when its current licence file runs out. Licence lists mark it with `subscriptionEnded: true`, and the panel and portal say so. The key is kept: if the customer subscribes again, the same key works again. A key from a one-time purchase (a plan of kind LICENSE) is the buyer's to keep, and a TIMED licence ends on its own date, which each paid period moves forward.

## How a buyer gets their key

When a purchase gives someone a licence, Rekey emails them the key (the `license_ready` email) with a link to the portal's Licences page when the hosted portal is on. It is sent once per licence, needs email sending to be set up, and can be switched off or reworded under your product → Emails. A key you issue by hand is not emailed: the panel, the API and the CLI show it to you so you can pass it on yourself.

## What the customer can do themselves

From the hosted portal's Licences page a customer sees each licence and the computers on it, frees a seat, and shows their key again if they lost it. Showing the key changes nothing. If someone else has the key, they can replace it, which also signs every computer out. See [portal.md](portal.md) and [devices.md](devices.md).

A key issued before Rekey 4.0 was never stored in a form that can be shown, so for those the portal offers a replacement key only.

## Moving from Lemon Squeezy

Your customers keep their keys and your shipped app keeps its code. See [moving-from-lemon-squeezy.md](moving-from-lemon-squeezy.md).

## Updates

To deliver installers and update checks to licensed machines, see [releases.md](releases.md).

### A year of updates

The usual way to sell a desktop app: the key works forever, and the purchase includes new versions for a set time.

1. Give the plan an update window. On a LICENSE plan whose key is PERPETUAL or SEATS, set **Updates included (days)** in the panel, `licenseUpdateDays` on the plan routes, or `--license-update-days 365` in the CLI. Leave it empty and the licence gets every version.
2. A purchase stamps the licence with `updatesUntil`: the purchase date plus that many days. Changing the plan later affects licences sold from then on.
3. The update feed and downloads offer that licence the newest release whose `releaseDate` is on or before `updatesUntil`. A customer whose window has ended keeps the last version they were entitled to, and can reinstall it.
4. The licence file carries `updatesUntil`, so the app can check it offline. Compile the build's date into the app and pass it as `buildDate` to `verifyLicenseFile` in `@rekey.dev/node`; a build dated after the window gets `LICENSE_FILE_BUILD_NOT_COVERED`, which is where to offer the renewal. In another language, compare the two dates yourself.

**Renewing.** When the same customer buys the plan again, they keep their key and the window moves on by the plan's length, counted from where it ends, or from today if it has already ended. To change one licence by hand, send `updatesUntil` to `PATCH …/licenses/:licenseId` (`null` for every version), use "Change the end date, seats or updates" in the panel, or `rekey licenses update <id> --app <id> --updates-until 2027-12-31`. A key you issue by hand takes `updatesUntil` in the same request.

The window is about new versions only. It never stops a key from verifying; that is what `expiresAt` and a TIMED licence are for.
