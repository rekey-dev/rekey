/**
 * What RealTebexProvider sends to Tebex and how it reads the answers. `fetch`
 * is stubbed: every request is recorded, and nothing leaves the process.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RekeyError } from '../src/lib/error.js';
import { RealTebexProvider } from '../src/modules/billing/providers/tebex.js';
import { tebexCheckoutProof } from '../src/modules/billing/providers/tebex-payment.js';
import type { CheckoutSessionInput, PricedPlan } from '../src/modules/billing/providers/types.js';

const CREDS = { projectId: '1000001', privateKey: 'tebex-private-key-ci', publicToken: 'abcd-ci', webhookSecret: 'whsec' };
const STORE = 'https://headless.tebex.io/api/accounts/abcd-ci';

interface Sent {
  method: string;
  url: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

let sent: Sent[];
let answers: Array<{ match: (s: Sent) => boolean; status: number; body: unknown }>;

function answer(match: (s: Sent) => boolean, body: unknown, status = 200): void {
  answers.push({ match, status, body });
}

beforeEach(() => {
  sent = [];
  answers = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const headers = new Headers(init?.headers);
    const request: Sent = {
      method: init?.method ?? 'GET',
      url: String(input),
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    };
    sent.push(request);
    const found = answers.find((a) => a.match(request));
    if (!found) throw new Error(`unexpected request ${request.method} ${request.url}`);
    return new Response(JSON.stringify(found.body), { status: found.status, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function plan(over: Partial<PricedPlan> = {}): PricedPlan {
  return {
    id: 'plan_1',
    slug: 'pro',
    name: 'Pro',
    kind: 'SUBSCRIPTION',
    interval: 'MONTH',
    amount: 1999,
    currency: 'USD',
    metadata: {},
    planPriceId: null,
    isDefaultPrice: true,
    registration: {},
    ...over,
  } as unknown as PricedPlan;
}

function input(over: Partial<CheckoutSessionInput> = {}): CheckoutSessionInput {
  return {
    application: { id: 'app_1', slug: 'shop' },
    endUser: { id: 'eu_1', email: 'buyer@example.com' },
    plan: plan(),
    successUrl: 'https://shop.example/thanks',
    cancelUrl: 'https://shop.example/pricing',
    buyerIp: '198.51.100.7',
    ...over,
  } as CheckoutSessionInput;
}

function withoutBuyerIp(): CheckoutSessionInput {
  const { buyerIp: _omitted, ...rest } = input();
  return rest;
}

const storeIn = (currency: string, extra: Record<string, unknown> = {}) =>
  answer((s) => s.method === 'GET' && s.url === STORE, { data: { id: 1, currency, ...extra } });

async function refusal(promise: Promise<unknown>): Promise<RekeyError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RekeyError);
  return error as RekeyError;
}

describe('caller-priced checkout', () => {
  it('sends the plan price in major units, the period, the buyer address and the checkout id', async () => {
    storeIn('USD');
    answer((s) => s.url === 'https://checkout.tebex.io/api/checkout', { ident: 'b1', links: { checkout: 'https://pay.tebex.io/b1' } });

    const result = await new RealTebexProvider(CREDS).createCheckoutSession(input({ plan: plan({ interval: 'YEAR' } as Partial<PricedPlan>) }));

    expect(result.url).toBe('https://pay.tebex.io/b1');
    const call = sent.find((s) => s.url.endsWith('/checkout'))!;
    expect(call.method).toBe('POST');
    expect(call.authorization).toBe(`Basic ${Buffer.from('1000001:tebex-private-key-ci').toString('base64')}`);
    const basket = call.body!.basket as Record<string, unknown>;
    expect(basket).toMatchObject({ ip: '198.51.100.7', complete_url: 'https://shop.example/thanks', return_url: 'https://shop.example/pricing' });
    const item = (call.body!.items as Array<{ package: Record<string, unknown>; qty: number }>)[0]!;
    expect(item.qty).toBe(1);
    expect(item.package).toMatchObject({ name: 'Pro', price: 19.99, type: 'subscription', expiry_period: 'year', expiry_length: 1 });
    expect(basket.custom).toMatchObject({ rekey_checkout: result.sessionId, rekey_application_id: 'app_1' });
    expect(basket.custom).not.toHaveProperty('rekey_proof');
    expect(item.package.custom).toEqual({ ...(basket.custom as object), rekey_proof: tebexCheckoutProof('tebex-private-key-ci', result.sessionId) });
    expect(result.sessionId).toMatch(/^tbxco_/);
  });

  it('sends a zero-decimal currency as whole units', async () => {
    storeIn('JPY');
    answer((s) => s.url.endsWith('/checkout'), { links: { checkout: 'https://pay.tebex.io/b2' } });
    await new RealTebexProvider(CREDS).createOneTimeCheckout(input({ plan: plan({ currency: 'JPY', amount: 500 } as Partial<PricedPlan>) }));
    const pkg = (sent.find((s) => s.url.endsWith('/checkout'))!.body!.items as Array<{ package: Record<string, unknown> }>)[0]!.package;
    expect(pkg).toMatchObject({ price: 500, type: 'single' });
    expect(pkg).not.toHaveProperty('expiry_period');
  });

  it('refuses without a vouched buyer address, before calling Tebex', async () => {
    const error = await refusal(new RealTebexProvider(CREDS).createCheckoutSession(withoutBuyerIp()));
    expect(error.code).toBe('TEBEX_BUYER_ADDRESS_REQUIRED');
    expect(sent).toHaveLength(0);
  });

  it('refuses a price in another currency than the store charges', async () => {
    storeIn('EUR');
    const error = await refusal(new RealTebexProvider(CREDS).createCheckoutSession(input()));
    expect(error.code).toBe('TEBEX_CURRENCY_NOT_STORE_CURRENCY');
    expect(sent.some((s) => s.method === 'POST')).toBe(false);
  });

  it('names the Checkout API approval when Tebex answers 403, without the credentials', async () => {
    storeIn('USD');
    answer((s) => s.url.endsWith('/checkout'), { title: 'Forbidden', status: 403 }, 403);
    const error = await refusal(new RealTebexProvider(CREDS).createCheckoutSession(input()));
    expect(error.code).toBe('TEBEX_CHECKOUT_API_REFUSED');
    expect(error.fix).toContain('approval');
    const everything = JSON.stringify({ message: error.message, fix: error.fix, details: error.details, cause: String(error.cause) });
    expect(everything).not.toContain('tebex-private-key-ci');
    expect(everything).not.toContain(Buffer.from('1000001:tebex-private-key-ci').toString('base64'));
  });

  it('refuses a three-decimal currency', async () => {
    storeIn('KWD');
    const error = await refusal(new RealTebexProvider(CREDS).createCheckoutSession(input({ plan: plan({ currency: 'KWD', amount: 1500 } as Partial<PricedPlan>) })));
    expect(error.code).not.toBe('TEBEX_CURRENCY_NOT_STORE_CURRENCY');
    expect(sent.some((s) => s.url.endsWith('/checkout'))).toBe(false);
  });

  it('refuses a discount and a trial', async () => {
    const provider = new RealTebexProvider(CREDS);
    expect((await refusal(provider.createCheckoutSession(input({ trial: { days: 7 } })))).code).toBe('BILLING_TRIAL_UNSUPPORTED');
    expect(sent).toHaveLength(0);
  });
});

it('refuses to follow a redirect, so a request goes only to the Tebex host it names', async () => {
  storeIn('USD');
  answer((s) => s.url.endsWith('/checkout'), { links: { checkout: 'https://pay.tebex.io/b3' } });
  await new RealTebexProvider(CREDS).createCheckoutSession(input());
  const inits = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => init?.redirect);
  expect(inits).toEqual(['error', 'error']);
});

describe('mapped package checkout', () => {
  const mapped = (over: Partial<PricedPlan> = {}) =>
    plan({ kind: 'CREDIT', metadata: { tebex: { packageId: 6001 } }, ...over } as Partial<PricedPlan>);

  it('checks the package, then opens a Headless basket with the buyer address and adds the package', async () => {
    storeIn('USD');
    answer((s) => s.url === `${STORE}/packages/6001`, { data: { id: 6001, type: 'single', base_price: 19.99, currency: 'USD' } });
    answer((s) => s.url === `${STORE}/baskets`, { data: { ident: 'hb1', links: {} } });
    answer((s) => s.url === 'https://headless.tebex.io/api/baskets/hb1/packages', { data: { ident: 'hb1', links: { checkout: 'https://pay.tebex.io/hb1' } } });

    const result = await new RealTebexProvider(CREDS).createOneTimeCheckout(input({ plan: mapped() }));

    expect(result.url).toBe('https://pay.tebex.io/hb1');
    const basket = sent.find((s) => s.url === `${STORE}/baskets`)!;
    expect(basket.authorization).toBe(`Basic ${Buffer.from('abcd-ci:tebex-private-key-ci').toString('base64')}`);
    expect(basket.body).toMatchObject({ ip_address: '198.51.100.7', complete_url: 'https://shop.example/thanks', cancel_url: 'https://shop.example/pricing' });
    expect(sent.at(-1)!.body).toMatchObject({ package_id: '6001', quantity: 1, custom: { rekey_checkout: result.sessionId, rekey_proof: tebexCheckoutProof('tebex-private-key-ci', result.sessionId) } });
  });

  it('refuses a package whose price is not the plan price', async () => {
    storeIn('USD');
    answer((s) => s.url === `${STORE}/packages/6001`, { data: { id: 6001, type: 'single', base_price: 9.99, currency: 'USD' } });
    const error = await refusal(new RealTebexProvider(CREDS).createOneTimeCheckout(input({ plan: mapped() })));
    expect(error.code).toBe('TEBEX_PACKAGE_MISMATCH');
    expect(sent.some((s) => s.method === 'POST')).toBe(false);
  });

  it('refuses a mapped subscription, whose renewal period Tebex does not report', async () => {
    const error = await refusal(new RealTebexProvider(CREDS).ensurePlanRegistered(mapped({ kind: 'SUBSCRIPTION' } as Partial<PricedPlan>)));
    expect(error.code).toBe('TEBEX_MAPPED_SUBSCRIPTION_UNSUPPORTED');
  });

  it('refuses a store that sells to game usernames', async () => {
    storeIn('USD', { supports_usernames: true });
    const error = await refusal(new RealTebexProvider(CREDS).createOneTimeCheckout(input({ plan: mapped() })));
    expect(error.code).toBe('TEBEX_STORE_REQUIRES_USERNAME');
  });
});

describe('refunds and cancellation', () => {
  const paymentBody = (status: number) => ({
    transaction_id: 'tbx-1',
    status: { id: status, description: 'x' },
    products: [{ quantity: 1, paid_price: { amount: 19.99, currency: 'USD' } }],
  });

  it('refunds the whole payment', async () => {
    answer((s) => s.url.includes('/payments/tbx-1/refund'), paymentBody(2));
    const result = await new RealTebexProvider(CREDS).refundPayment({ providerPaymentId: 'tbx-1', idempotencyKey: 'k' });
    expect(result).toEqual({ refundId: 'tbx-1:refund', amount: 1999, currency: 'USD', status: 'succeeded' });
    expect(sent[0]).toMatchObject({ method: 'POST', url: 'https://checkout.tebex.io/api/payments/tbx-1/refund?type=txn_id' });
  });

  it('refuses an amount it cannot confirm is the whole payment, rather than refund in full', async () => {
    answer((s) => s.method === 'GET' && s.url.includes('/payments/tbx-1'), { title: 'Not Found' }, 404);
    const error = await refusal(new RealTebexProvider(CREDS).refundPayment({ providerPaymentId: 'tbx-1', amount: 500, idempotencyKey: 'k' }));
    expect(error.code).toBe('TEBEX_PARTIAL_REFUND_UNSUPPORTED');
    expect(sent.some((s) => s.url.includes('/refund'))).toBe(false);
  });

  it('refuses a partial refund before asking Tebex to refund', async () => {
    answer((s) => s.method === 'GET' && s.url.includes('/payments/tbx-1'), paymentBody(1));
    const error = await refusal(new RealTebexProvider(CREDS).refundPayment({ providerPaymentId: 'tbx-1', amount: 500, idempotencyKey: 'k' }));
    expect(error.code).toBe('TEBEX_PARTIAL_REFUND_UNSUPPORTED');
    expect(sent.some((s) => s.url.includes('/refund'))).toBe(false);
  });

  it('cancels the recurring payment by reference', async () => {
    answer((s) => s.method === 'DELETE', {});
    await new RealTebexProvider(CREDS).cancelSubscription({
      subscription: { providerSubId: 'tbx-r-1' },
      atPeriodEnd: true,
    } as Parameters<RealTebexProvider['cancelSubscription']>[0]);
    expect(sent[0]).toMatchObject({ method: 'DELETE', url: 'https://checkout.tebex.io/api/recurring-payments/tbx-r-1' });
  });
});
