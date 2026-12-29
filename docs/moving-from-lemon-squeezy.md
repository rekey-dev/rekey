# Moving from Lemon Squeezy

Lemon Squeezy stops processing payments on 31 March 2027. This is how to move a product that sells licence keys there to a Rekey server you run, without asking customers to do anything.

What comes across:

| From Lemon Squeezy | In Rekey |
| --- | --- |
| Each licence key | The same key string. Customers do not get new keys. |
| Activation limit | The number of computers the licence allows |
| Expiry and status (active, disabled, expired) | The same |
| Each current activation | A computer on the licence, so nobody has to activate again |
| The customer | A customer account at the same email address, with no password yet |

What does not: payment methods and running subscriptions. Cards are held by Lemon Squeezy as the merchant of record and cannot be moved to another seller. Subscribers finish their paid period there and subscribe again through the payment provider you connect in Rekey. One-time purchases need nothing.

Nothing in the import sends an email.

## 1. Bring the keys in

In the panel: your product → Developers → **Lemon Squeezy import**.

1. Create an API key in Lemon Squeezy (Settings → API) and paste it. Rekey uses it for this step and does not store it.
2. Run the preview. It lists every key and what would happen to it. Nothing is written.
3. Apply, pasting the API key again. Only what the preview showed is written.

Running it again later is safe: keys already imported are left alone. An account with more keys than one run reads is imported one store at a time.

A key is held back when the buyer's address already belongs to an account here that has never confirmed the address. That protects the buyer: the account might be someone else's. It imports on the next run after the address is confirmed.

## 2. Point your app at Rekey

Rekey answers the three Lemon Squeezy licence calls in Lemon Squeezy's own request and response shape:

```
POST /api/v1/lemon-squeezy/<your-product-slug>/v1/licenses/activate
POST /api/v1/lemon-squeezy/<your-product-slug>/v1/licenses/validate
POST /api/v1/lemon-squeezy/<your-product-slug>/v1/licenses/deactivate
```

In your app, replace `https://api.lemonsqueezy.com` with `https://<your-api-host>/api/v1/lemon-squeezy/<your-product-slug>` and ship that update. The panel shows the exact address after an import. These addresses answer 404 until an import has been applied to the product, and 403 while its billing switch is off.

Copies that are never updated keep calling Lemon Squeezy and stop working when it shuts down, so ship this update early and give customers time to install it.

## 3. Take payments somewhere else

Connect a payment provider in the panel (your product → Settings → Billing setup → Providers) and create your plans with a licence attached. From then on a purchase issues the licence by itself. See [first-sale.md](first-sale.md).

Lemon Squeezy was a merchant of record: it collected and paid sales tax for you. Stripe, PayPal and Razorpay are not. If you want that to continue, connect a provider that is a merchant of record; Rekey supports Dodo Payments, which is one (see [billing-providers.md](billing-providers.md)).

## 4. Before you stop selling there

Run the import once more to bring in keys sold since the first run. Then stop selling on Lemon Squeezy.

## Later, at your own pace

The Lemon Squeezy calls keep working for as long as you run Rekey. When you next rework licensing in your app, move to the native calls in [licenses.md](licenses.md): they add a signed licence file, so the app starts with no network, and signed update checks ([releases.md](releases.md)).

## Customers who need to sign in

Imported customers have no password. They get into the portal by asking for a sign-in link or a password reset at their purchase address. If your server has no email delivery set up, an owner or admin can make a reset link for one customer from their page in the panel and pass it on.
