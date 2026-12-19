/**
 * Tebex against a real store in Test Mode.
 *
 * Tebex has no sandbox: every basket created here is a real record in the
 * store the variables point at. Nothing is paid by the harness.
 *
 * Rekey ties a Tebex payment to its checkout with a proof in the package's
 * custom data (`tebexCheckoutProof`). It works only if Tebex keeps the proof
 * and echoes it in the payment webhook, and does not show it to the buyer.
 * This suite checks the first and the last against the store; the echo needs
 * a paid Test Mode payment's webhook body, captured by hand
 * (TEBEX_TEST_WEBHOOK_BODY_FILE, see docs/provider-sandbox-testing.md).
 *
 * A store not approved for the Checkout API answers with
 * TEBEX_CHECKOUT_API_REFUSED. That passes a casual run and fails one with
 * REKEY_SANDBOX_REQUIRE naming tebex, because then nothing above was checked.
 */

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { CHECKOUT_API_BASE, HEADLESS_API_BASE, basicAuth, tebexRequest } from '../src/modules/billing/providers/tebex-http.js';
import { asObject, carriesCheckoutProof, rekeyCustom } from '../src/modules/billing/providers/tebex-payment.js';
import { plansService } from '../src/modules/plans/plans.service.js';
import { describeSandbox, isRequired, tebexTestStore } from './support/credentials.js';
import { TEBEX_WEBHOOK_BODY_FILE_VAR } from './support/env-vars.js';
import { HARNESS_PREFIX, newRunId } from './support/naming.js';
import { closeSandboxApp, configureProvider, createFixture, startCheckout } from './support/fixture.js';

describeSandbox('tebex', 'Tebex store in Test Mode', tebexTestStore, (creds) => {
  let runId: string;
  let storeCurrency: string;

  beforeAll(async () => {
    runId = newRunId();
    const res = await fetch(`https://headless.tebex.io/api/accounts/${encodeURIComponent(creds.publicToken)}`, {
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(200);
    storeCurrency = ((await res.json()) as { data: { currency: string } }).data.currency.toUpperCase();
  });

  afterAll(async () => {
    await closeSandboxApp();
  });

  it('opens a caller-priced checkout, or names the missing Checkout API approval', async () => {
    const fixture = await createFixture('tebex-checkout');
    await configureProvider(fixture, 'tebex', {
      projectId: creds.projectId,
      privateKey: creds.privateKey,
      publicToken: creds.publicToken,
      webhookSecret: `${HARNESS_PREFIX}-${runId}`,
    });
    await plansService.create({
      applicationId: fixture.applicationId,
      slug: 'tebex-monthly',
      name: `${HARNESS_PREFIX} Tebex ${runId}`,
      price: { currency: storeCurrency, amount: 500 },
      interval: 'MONTH',
    });

    const res = await startCheckout(fixture, { planSlug: 'tebex-monthly', provider: 'tebex' });
    if (res.statusCode !== 200) {
      expect(res.json().error.code).toBe('TEBEX_CHECKOUT_API_REFUSED');
      expect(isRequired('tebex'), 'REKEY_SANDBOX_REQUIRE names tebex, and this store is not approved for the Checkout API, so the checkout proof was not checked').toBe(false);
      return;
    }
    const url = res.json().data.url as string;
    expect(url).toMatch(/^https:\/\/[^/]*tebex\.io\//);
    console.log(`Tebex test checkout: ${url}`);

    const ident = new URL(url).pathname.split('/').filter(Boolean).at(-1)!;
    const basket = (await tebexRequest('GET', `${CHECKOUT_API_BASE}/baskets/${encodeURIComponent(ident)}`, {
      authorization: basicAuth(creds.projectId, creds.privateKey),
    })) as { rows?: Array<{ custom?: Record<string, unknown> | null }> };
    const proof = basket.rows?.[0]?.custom?.rekey_proof;
    expect(proof).toMatch(/^[0-9a-f]{64}$/);

    // What a buyer holding the checkout link can read: the basket through the
    // Headless API with the public token, and the checkout page. Each must be
    // the real basket first, or the proof's absence from an error page or an
    // empty script shell would pass while proving nothing.
    const headlessUrl = `${HEADLESS_API_BASE}/accounts/${encodeURIComponent(creds.publicToken)}/baskets/${encodeURIComponent(ident)}`;
    const headless = await fetch(headlessUrl, { signal: AbortSignal.timeout(10_000) });
    const headlessBody = await headless.text();
    expect(headless.status, headlessUrl).toBe(200);
    expect((JSON.parse(headlessBody) as { data?: { ident?: string } }).data?.ident, 'the Headless API did not return this basket').toBe(ident);
    expect(headlessBody.includes(proof as string), 'the Headless basket shows the checkout proof to the buyer').toBe(false);

    const page = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const pageBody = await page.text();
    expect(page.status, url).toBe(200);
    expect(page.headers.get('content-type') ?? '', url).toMatch(/text\/html/);
    expect(pageBody.includes(ident), 'the checkout page does not render this basket, so the proof being absent from it proves nothing').toBe(true);
    expect(pageBody.includes(proof as string), 'the checkout page shows the checkout proof to the buyer').toBe(false);
  });

  it('finds the checkout proof echoed in a paid Test Mode payment webhook', () => {
    const file = process.env[TEBEX_WEBHOOK_BODY_FILE_VAR];
    if (!file) {
      expect(isRequired('tebex'), `REKEY_SANDBOX_REQUIRE names tebex, and ${TEBEX_WEBHOOK_BODY_FILE_VAR} is not set, so the echo was not checked`).toBe(false);
      return;
    }
    const event = JSON.parse(readFileSync(file, 'utf8')) as { subject?: unknown };
    const subject = asObject(event.subject);
    const payment = asObject(subject?.initial_payment) ?? subject;
    expect(payment, 'the webhook body has no payment').not.toBeNull();
    const custom = rekeyCustom(payment!);
    expect(custom?.checkoutSessionId, 'the webhook names no Rekey checkout').toMatch(/^tbxco_/);
    // A boolean, so a mismatch never prints a valid proof into the CI log.
    expect(carriesCheckoutProof(payment!, creds.privateKey, custom!.checkoutSessionId), 'the webhook does not carry a valid checkout proof').toBe(true);
  });
});
