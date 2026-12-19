/**
 * The environment variables the sandbox harness reads.
 *
 * Their own module, with NO vitest import, because `global-setup.ts` needs the
 * names for its banner and vitest's global setup runs in a different context,
 * importing anything that pulls in `describe`/`expect` there fails the run with
 * "Vitest failed to access its internal state".
 *
 * The names deliberately do NOT match anything the API itself reads. There is
 * no deployment-wide Stripe key in Rekey, credentials are per-Application and
 * BYO (see `providers/index.ts`), so a bare `STRIPE_SECRET_KEY` in the
 * environment would be a variable the product does not have and must not learn
 * to want. Every name below says TEST or SANDBOX and belongs to the harness.
 */

/** Stripe **test-mode** secret key (`sk_test_…`). */
export const STRIPE_KEY_VAR = 'STRIPE_TEST_SECRET_KEY';
/** PayPal **sandbox** REST app client id. */
export const PAYPAL_CLIENT_ID_VAR = 'PAYPAL_SANDBOX_CLIENT_ID';
/** PayPal **sandbox** REST app client secret. */
export const PAYPAL_CLIENT_SECRET_VAR = 'PAYPAL_SANDBOX_CLIENT_SECRET';
/** PayPal sandbox webhook id, needed for the ONLINE signature verifier. */
export const PAYPAL_WEBHOOK_ID_VAR = 'PAYPAL_SANDBOX_WEBHOOK_ID';
/** Razorpay **test-mode** key id (`rzp_test_…`). */
export const RAZORPAY_KEY_ID_VAR = 'RAZORPAY_TEST_KEY_ID';
/** Razorpay **test-mode** key secret. */
export const RAZORPAY_KEY_SECRET_VAR = 'RAZORPAY_TEST_KEY_SECRET';
/** Project ID of a Tebex store with **Test Mode** on. Tebex has no sandbox. */
export const TEBEX_PROJECT_ID_VAR = 'TEBEX_TEST_PROJECT_ID';
/** Private key of that store. */
export const TEBEX_PRIVATE_KEY_VAR = 'TEBEX_TEST_PRIVATE_KEY';
/** Public (Headless) token of that store. */
export const TEBEX_PUBLIC_TOKEN_VAR = 'TEBEX_TEST_PUBLIC_TOKEN';
/**
 * Path to the raw body of a `payment.completed` or `recurring-payment.started`
 * webhook from a Test Mode payment of a checkout this harness opened. Optional.
 */
export const TEBEX_WEBHOOK_BODY_FILE_VAR = 'TEBEX_TEST_WEBHOOK_BODY_FILE';
/** Dodo Payments **test-mode** API key, made in the dashboard while it is in Test Mode. */
export const DODO_API_KEY_VAR = 'DODO_TEST_API_KEY';
/** Opt-in flag for the browser-driven Checkout completion. */
export const BROWSER_VAR = 'REKEY_SANDBOX_BROWSER';
/** Comma-separated providers whose absence must FAIL rather than skip. */
export const REQUIRE_VAR = 'REKEY_SANDBOX_REQUIRE';
/** Path the harness writes its skip log to, for the closing banner. */
export const SKIP_LOG_VAR = 'REKEY_SANDBOX_SKIP_LOG';
