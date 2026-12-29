# Your first sale

From a running Rekey server to a customer on a paid plan, with your app reading what they bought. About fifteen minutes, and you do not need a payment provider until the last step.

You need a product in the panel and one customer who can sign in. If you do not have those yet, start with [quickstart.md](quickstart.md).

## 1. Turn billing on

Panel → your product → Settings → Billing setup → **Turn on billing**.

Until this is on, plans, checkout and licence checks all answer `403 BILLING_DISABLED`. It takes no payments by itself.

## 2. Make a plan and say what it includes

Panel → your product → Plans → **New plan**. Give it a name and a price.

Then open the plan and add what it includes. These are what your app reads, so name them the way your code will ask for them:

| Kind | Example | Your app asks |
| --- | --- | --- |
| Feature, on or off | `export_pdf` | "Can this customer export?" |
| Feature, a number | `projects` = 5 | "How many projects may they have?" |
| Usage allowance | 1,000 `api_calls` a month | "How many calls are left?" |
| Credits | 500 each billing period | "Can they afford this?" |
| Licence | 2 computers | A licence key for an installed app. See [licenses.md](licenses.md). |

A usage allowance counts against a meter. Naming a meter that does not exist yet creates it; rename it and set its unit under Developers → Meters.

Make a free plan too if you want one: a plan with no price that customers start themselves, with no payment provider involved.

## 3. Put a customer on the plan without charging them

Panel → your product → Customers → the customer → Subscriptions and licences → **Grant subscription**.

This gives them the plan exactly as a purchase would: the same features, the same webhook events, the same answers to your app. Use it to build and test everything below before any payment provider is connected, and later for comped accounts.

## 4. Read what they have from your app

```ts
const entitlements = await rekey.billing.getEntitlements(userAccessToken);

if (entitlements.features.export_pdf) {
  show('Export is available');
}
```

One feature, without the rest: `GET /api/v1/billing/entitlements/features/export_pdf`.

Count usage from your server when the customer does the metered thing:

```ts
await rekey.usage.record({ meterSlug: 'api_calls', quantity: 1, endUserId: 'the-customer-id' });
```

Once the allowance is used up this answers `402`, so check the result before doing the work. How much is left: `GET /api/v1/usage/remaining`. The secret key that records usage needs the `billing:write` scope. See [billing.md](billing.md#usage-and-credits).

## 5. Hear about changes

Your app should not ask Rekey on every request. Listen for changes instead: Panel → your product → Developers → Webhooks → **Add endpoint**, and choose `subscription.activated`, `subscription.canceled` and `payment.failed` to start.

On a development server (`NODE_ENV=development`) the address may be `http://localhost:…`, so you can receive events on your own machine with no tunnel. In production it must be public `https`.

A receiver in Express. The signature is over the raw bytes, so read the body raw on this one route:

```js
import express from 'express';
import { verifyWebhookSignature } from '@rekey.dev/node';

const app = express();

app.post('/webhooks/rekey', express.raw({ type: 'application/json' }), (req, res) => {
  const ok = verifyWebhookSignature({
    header: req.get('x-rekey-signature'),
    payload: req.body, // a Buffer, because of express.raw
    secret: process.env.REKEY_WEBHOOK_SECRET,
  });
  if (!ok) return res.status(401).send('bad signature');

  const event = JSON.parse(req.body.toString('utf8'));
  // Deliveries can repeat: remember event.eventId and skip one you have handled.
  if (event.type === 'subscription.activated') {
    // refresh what you cache for this customer
  }
  res.send('ok');
});

app.listen(3000);
```

Grant and cancel a subscription from the panel to see both events arrive. Every attempt, and what your server answered, is listed under the endpoint in the panel. See [webhooks.md](webhooks.md).

## 6. Take real money

Panel → your product → Settings → Billing setup → Providers. Connect one:

| Provider | What you paste | Good to know |
| --- | --- | --- |
| Stripe | A secret key (`sk_test_…` to try it, `sk_live_…` to sell) | Start here if unsure. Customers can update a failed card themselves. |
| PayPal | Client id and secret | |
| Razorpay | Key id and secret | For selling in India. |
| Dodo Payments | API key | A merchant of record: it collects and pays sales tax for you. |

Use the provider's test keys first. Each provider's test cards and sandbox accounts are in [provider-sandbox-testing.md](provider-sandbox-testing.md).

After connecting, open Plans. A plan made before the provider was connected shows **Register**: press it so the provider knows the price. A plan that cannot be bought says why on that page.

Then send a customer to checkout:

```ts
const { url } = await rekey.billing.createCheckout(userAccessToken, {
  planSlug: 'pro',
  successUrl,
  cancelUrl,
});
redirectTo(url);
```

`successUrl` and `cancelUrl` must be on an address listed for the product (Settings → Product URL and redirect URLs). The subscription becomes active when the provider confirms the payment, a moment after the customer returns, so show "finishing up" on the success page and wait for `subscription.activated` or re-read entitlements.

If you would rather not build any of this, turn on the hosted portal (Settings → Portal): customers pick a plan, pay, and manage their subscription and licences there.

## When something is off

| You see | Why |
| --- | --- |
| `403 BILLING_DISABLED` | Step 1. |
| A plan marked "not on sale yet" | No payment provider is connected. Step 6. |
| A plan marked "cannot be bought" | The plan was made before the provider was connected, or the provider cannot charge its currency. The plan's row says which; **Register** fixes the first. |
| `USAGE_METER_NOT_FOUND` | The meter slug your code sends is not the one on the plan. |
| A webhook endpoint refused as unsafe | A private address outside development. Use a public `https` address. Trying things out against an app on the same machine: set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` in `.env` and restart, and take it out again before the server is public. |
| Checkout returns but nothing changes | The provider's own webhook is not reaching Rekey. Billing setup → Providers shows the address to register with the provider. |

Every error code is in [errors.md](errors.md).
