/**
 * `rekey doctor`: each money check trips on a fixture that should trip it and
 * passes on a clean one, with the exit code that follows. The same for each
 * check `--production` adds.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ADMIN_KEY,
  OPERATOR_TOKEN,
  coupon,
  credential,
  paged,
  plan,
  price,
  runCli,
  servedPublicly,
  startStubServer,
  valid,
  type StubServer,
} from './helpers.js';

interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail' | 'skipped';
  message: string;
  fix?: string;
  applicationId?: string;
}

const APPS = 'GET /api/v1/tenant/applications?limit=100&offset=0';
const OUTBOX = 'GET /api/v1/admin/metrics/billing-outbox';
const MONEY_CHECKS = [
  'plan-currencies',
  'provider-currencies',
  'price-providers',
  'coupon-coverage',
  'unapplied-payments',
  'unpriced-subscriptions',
  'reconciliation',
];

const INR = price({ id: 'pp_inr', currency: 'INR', amount: 149900, isDefault: false });
const PRO = plan({ prices: [price(), INR] });
const STRIPE = credential({ currencies: ['USD', 'INR'] });

function report(counts: Record<string, number> = {}) {
  return valid('ReconciliationReportSchema', {
    applicationId: 'app_1',
    from: '2026-10-04T00:00:00.000Z',
    to: '2026-10-11T00:00:00.000Z',
    paymentsLoggedSince: '2026-09-01T00:00:00.000Z',
    subscriptionsLoggedSince: '2026-09-01T00:00:00.000Z',
    checked: { payments: 12, refunds: 1, subscriptions: 4, events: 40 },
    counts: { payment_without_event: 0, event_without_payment: 0, refund_mismatch: 0, subscription_without_event: 0, ...counts },
    findings: [],
    truncated: false,
  });
}

function stats(unpricedLiveSubscriptions = 0) {
  return valid('BillingStatsDtoSchema', {
    activeSubscriptions: 4,
    pastDueSubscriptions: 0,
    canceledLast30d: 0,
    newSubscriptionsLast30d: 1,
    unpricedLiveSubscriptions,
    reportingCurrency: 'USD',
    mrr: [{ currency: 'USD', mrrCents: 5700, activeSubscriptions: 3 }],
    revenueLast30d: [{ currency: 'USD', grossCents: 0, refundedCents: 0, netCents: 0, payments: 0 }],
    unverified: [],
    paymentsLast30d: { succeeded: 0, failed: 0 },
    monthlyRevenue: [],
  });
}

function outbox(over: Record<string, unknown> = {}) {
  return valid('BillingOutboxStatusSchema', { pending: 0, due: 0, failing: 0, failingThreshold: 5, oldestPendingAt: null, stuck: [], ...over });
}

/** A row of `GET …/unapplied-payments`, a copy of what `toRow` in the API's unapplied-payments service returns. */
function unapplied(over: Record<string, unknown> = {}) {
  return {
    id: 'up_1',
    paymentId: 'pay_1',
    provider: 'stripe',
    amount: 1900,
    currency: 'USD',
    refundedAmount: 0,
    status: 'OPEN',
    endUserId: null,
    endUserEmail: null,
    providerPaymentId: 'in_1',
    providerRefundId: null,
    resolutionNote: null,
    resolvedBy: null,
    resolvedAt: null,
    openedAt: '2026-10-01T09:00:00.000Z',
    ageDays: 10,
    refundable: true,
    ...over,
  };
}

describe('rekey doctor', () => {
  let stub: StubServer;
  let operator: Record<string, string>;
  let both: Record<string, string>;

  beforeAll(async () => {
    stub = await startStubServer();
    operator = { REKEY_URL: stub.url, REKEY_OPERATOR_TOKEN: OPERATOR_TOKEN };
    both = { ...operator, SUPER_ADMIN_KEY: ADMIN_KEY };
  });

  afterAll(async () => {
    await stub.close();
  });

  const app = (id: string) => `/api/v1/tenant/applications/${id}`;

  /** Answers under which every check of `id` passes. A test then replaces the one answer it is about. */
  function cleanApplication(id: string): void {
    stub.ok(`GET ${app(id)}/plans?limit=100&offset=0`, paged([PRO], 100));
    stub.ok(`GET ${app(id)}/billing-credentials`, [STRIPE]);
    stub.ok(`GET ${app(id)}/coupons?limit=100&offset=0`, paged([coupon()], 100));
    stub.ok(`GET ${app(id)}/unapplied-payments?status=OPEN&limit=100&offset=0`, paged([], 100));
    stub.ok(`GET ${app(id)}/billing/stats`, stats());
    stub.ok(`GET ${app(id)}/billing/reconciliation`, report());
  }

  beforeEach(() => {
    stub.reset();
    stub.ok('GET /health', { status: 'ok' });
    // Only `id` is read. The rest is a partial copy of an Application row.
    stub.ok(APPS, paged([{ id: 'app_1', tenantId: 'tn_1', name: 'A', slug: 'a', publicKey: 'rp_pub_a' }], 100));
    stub.ok(OUTBOX, outbox());
    cleanApplication('app_1');
  });

  async function doctor(env: Record<string, string>, args: string[] = []) {
    const r = await runCli(['doctor', ...args, '--json'], env);
    const { checks } = JSON.parse(r.stdout) as { checks: Check[] };
    const named = (name: string, applicationId = 'app_1') =>
      checks.find((check) => check.name === name && (check.applicationId ?? 'app_1') === applicationId)!;
    return { code: r.code, checks, named };
  }

  // ---------- the clean run, and its shape ----------

  it('a clean deployment passes every money check and exits 0', async () => {
    const { code, checks } = await doctor(both);
    expect(code).toBe(0);
    expect(checks.map((check) => [check.name, check.status, check.applicationId])).toEqual([
      ['api-url', 'ok', undefined],
      ['admin-key', 'ok', undefined],
      ['health', 'ok', undefined],
      ['applications', 'ok', undefined],
      ['plan-currencies', 'ok', 'app_1'],
      ['provider-currencies', 'ok', 'app_1'],
      ['price-providers', 'ok', 'app_1'],
      ['coupon-coverage', 'ok', 'app_1'],
      ['unapplied-payments', 'ok', 'app_1'],
      ['unpriced-subscriptions', 'ok', 'app_1'],
      ['reconciliation', 'ok', 'app_1'],
      ['billing-outbox', 'ok', undefined],
    ]);
    for (const check of checks) {
      expect(typeof check.message).toBe('string');
      if (check.status !== 'ok') expect(check.fix).toBeTruthy();
    }
  });

  it('reads with the operator token, the outbox with the admin key, and sends only GETs', async () => {
    await doctor(both);
    expect(stub.requests.every((q) => q.key.startsWith('GET '))).toBe(true);
    const auth = Object.fromEntries(stub.requests.map((q) => [q.key, q.auth]));
    expect(auth[OUTBOX]).toBe(`Bearer ${ADMIN_KEY}`);
    expect(auth[`GET ${app('app_1')}/plans?limit=100&offset=0`]).toBe(`Bearer ${OPERATOR_TOKEN}`);
    expect(auth[`GET ${app('app_1')}/billing/reconciliation`]).toBe(`Bearer ${OPERATOR_TOKEN}`);
  });

  it('checks every Application the token sees, across pages, or only --app', async () => {
    stub.ok(APPS, paged([{ id: 'app_1' }], 100, 0, 101));
    stub.ok('GET /api/v1/tenant/applications?limit=100&offset=100', paged([{ id: 'app_2' }], 100, 100, 101));
    cleanApplication('app_2');
    const all = await doctor(operator);
    expect(all.code).toBe(0);
    expect(all.checks.filter((check) => check.name === 'reconciliation').map((check) => check.applicationId)).toEqual(['app_1', 'app_2']);

    stub.requests.length = 0;
    const one = await doctor(operator, ['--app', 'app_2']);
    expect(one.checks.filter((check) => check.applicationId !== undefined).every((check) => check.applicationId === 'app_2')).toBe(true);
    expect(one.checks.some((check) => check.name === 'applications')).toBe(false);
    expect(stub.requests.some((q) => q.key.startsWith('GET /api/v1/tenant/applications?'))).toBe(false);
  });

  it('prints each check as text, with the Application and the fix', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [credential({ currencies: ['USD', 'INR', 'KWD'], unsupportedCurrencies: ['KWD'] })]);
    const r = await runCli(['doctor'], operator);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('✓ plan-currencies [app_1] 1 active plan, every price in a sellable currency\n');
    expect(r.stdout).toContain('✗ provider-currencies [app_1] A provider stores currencies it cannot charge: stripe stores KWD\n  fix: Remove them');
    expect(r.stdout).toContain('Billing setup → Providers → Edit');
    expect(r.stdout).toContain('- billing-outbox not checked: it needs the super-admin key\n  fix: Set SUPER_ADMIN_KEY');
  });

  // ---------- skipped ----------

  it('without an operator token every money check is skipped, naming the token and the scope, and the run exits 0', async () => {
    const { code, checks } = await doctor({ REKEY_URL: stub.url, SUPER_ADMIN_KEY: ADMIN_KEY });
    expect(code).toBe(0);
    for (const name of MONEY_CHECKS) {
      const check = checks.find((each) => each.name === name)!;
      expect(check.status).toBe('skipped');
      expect(check.fix).toContain('REKEY_OPERATOR_TOKEN');
      expect(check.fix).toContain('with the read scope');
    }
    expect(checks.find((check) => check.name === 'billing-outbox')?.status).toBe('ok');
    expect(stub.requests.map((q) => q.key).sort()).toEqual(['GET /health', OUTBOX].sort());
  });

  it('without the admin key the outbox check is skipped, not ok', async () => {
    const { code, checks } = await doctor(operator);
    expect(code).toBe(0);
    const check = checks.find((each) => each.name === 'billing-outbox')!;
    expect(check.status).toBe('skipped');
    expect(check.fix).toContain('SUPER_ADMIN_KEY');
    expect(stub.requests.some((q) => q.key === OUTBOX)).toBe(false);
  });

  it('a token that may not read billing leaves that check skipped, and another API error fails it', async () => {
    stub.error(`GET ${app('app_1')}/coupons?limit=100&offset=0`, 403, { code: 'SCOPE_INSUFFICIENT', message: "This action requires the 'billing:read' scope." });
    stub.error(`GET ${app('app_1')}/billing/reconciliation`, 503, { code: 'ANALYTICS_TIMEOUT', message: 'too slow', fix: 'Retry with a shorter period.' });
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    expect(named('coupon-coverage')).toMatchObject({ status: 'skipped', message: expect.stringContaining('SCOPE_INSUFFICIENT') });
    expect(named('coupon-coverage').fix).toContain('with the read scope');
    expect(named('reconciliation')).toMatchObject({
      status: 'fail',
      message: expect.stringContaining('ANALYTICS_TIMEOUT'),
      fix: 'Retry with a shorter period.',
    });
    expect(named('plan-currencies').status).toBe('ok');
  });

  it('a token the API rejects fails the applications check', async () => {
    stub.error(APPS, 401, { code: 'TENANT_SESSION_INVALID', message: 'the token is invalid', fix: 'Mint a new token.' });
    const { code, checks } = await doctor(operator);
    expect(code).toBe(1);
    expect(checks.find((check) => check.name === 'applications')).toMatchObject({ status: 'fail', fix: 'Mint a new token.' });
  });

  it('with no API URL, or an API that does not answer /health, the money checks are skipped', async () => {
    const noUrl = await runCli(['doctor', '--json'], { REKEY_OPERATOR_TOKEN: OPERATOR_TOKEN });
    const first = (JSON.parse(noUrl.stdout) as { checks: Check[] }).checks;
    expect(noUrl.code).toBe(1);
    expect(first.find((check) => check.name === 'reconciliation')?.status).toBe('skipped');

    stub.error('GET /health', 503, { code: 'DOWN', message: 'down' });
    const down = await doctor(both);
    expect(down.code).toBe(1);
    expect(down.checks.find((check) => check.name === 'billing-outbox')?.status).toBe('skipped');
    expect(stub.requests.map((q) => q.key)).toEqual(['GET /health']);
  });

  // ---------- plan-currencies ----------

  it('plan-currencies fails on an unsellable currency and a malformed amount, naming each plan', async () => {
    const kwd = plan({ id: 'p2', slug: 'gulf', prices: [price({ id: 'pp_kwd', currency: 'KWD', amount: 1000 })] });
    const huf = plan({ id: 'p3', slug: 'forint', prices: [price({ id: 'pp_huf', currency: 'HUF', amount: 500050 })] });
    const retired = plan({ id: 'p5', slug: 'retired', active: false, prices: [price({ id: 'pp_bhd', currency: 'BHD', amount: 1000 })] });
    stub.ok(`GET ${app('app_1')}/plans?limit=100&offset=0`, paged([PRO, kwd, huf, retired], 100));
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [credential({ currencies: ['USD', 'INR', 'HUF', 'KWD'] })]);
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    const check = named('plan-currencies');
    expect(check.status).toBe('fail');
    expect(check.message).toContain('gulf: KWD is not a currency a price can be in');
    // Intl puts a no-break space between the code and the number.
    expect(check.message).toMatch(/forint: HUF\s5,000\.50 \(HUF is priced in whole units/);
    expect(check.message).not.toContain('retired');
    expect(check.fix).toContain('rekey plans prices archive <plan> <currency> --app app_1');
    expect(check.fix).toContain('{"price": {"currency": "USD", "amount": 1900}}');
  });

  // ---------- provider-currencies ----------

  it('provider-currencies fails when a provider stores a currency it cannot charge', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [
      credential({ currencies: ['USD', 'INR'] }),
      credential({ provider: 'razorpay', currencies: ['INR', 'KWD', 'BHD'], unsupportedCurrencies: ['BHD', 'KWD'] }),
    ]);
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    expect(named('provider-currencies')).toMatchObject({
      status: 'fail',
      message: 'A provider stores currencies it cannot charge: razorpay stores BHD, KWD',
    });
    expect(named('provider-currencies').fix).toBeTruthy();
  });

  it('provider-currencies warns on an enabled provider with no currency: an empty list means none', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [
      credential({ currencies: ['USD', 'INR'] }),
      credential({ provider: 'paypal', currencies: [] }),
      credential({ provider: 'razorpay', currencies: [], enabled: false }),
    ]);
    const { code, named } = await doctor(operator);
    expect(code).toBe(0);
    expect(named('provider-currencies')).toMatchObject({
      status: 'warn',
      message: 'Enabled with no currency, so not used for any checkout: paypal',
    });
    expect(named('provider-currencies').fix).toContain('Tick the currencies the account charges');
  });

  it('price-providers reads an enabled provider with no currency as charging nothing', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [credential({ currencies: [] })]);
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    expect(named('price-providers')).toMatchObject({ status: 'fail', message: expect.stringContaining('default prices: pro USD') });
  });

  // ---------- price-providers ----------

  it('price-providers warns on an additional price nobody can charge, and exits 0', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [credential({ currencies: ['USD'] })]);
    const { code, named } = await doctor(operator);
    expect(code).toBe(0);
    const check = named('price-providers');
    expect(check.status).toBe('warn');
    expect(check.message).toContain('additional prices, whose buyers pay the default price instead: pro INR');
    expect(check.fix).toContain('rekey billing preview --app app_1');
  });

  it('price-providers fails on a default price nobody can charge', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [credential({ currencies: ['INR'] })]);
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    expect(named('price-providers')).toMatchObject({ status: 'fail', message: 'No enabled provider can charge default prices: pro USD' });
  });

  it('price-providers does not count a disabled provider, or a currency the provider stores but cannot charge', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [
      credential({ currencies: ['USD'], enabled: false }),
      credential({ provider: 'paypal', currencies: ['INR', 'USD'], unsupportedCurrencies: ['USD'] }),
    ]);
    const { named } = await doctor(operator);
    expect(named('price-providers')).toMatchObject({ status: 'fail', message: 'No enabled provider can charge default prices: pro USD' });
  });

  it('price-providers says so when no provider is enabled, and surfaces the API blocker for a plan it did not catch', async () => {
    stub.ok(`GET ${app('app_1')}/billing-credentials`, []);
    const none = await doctor(operator);
    expect(none.named('price-providers').message).toContain('No billing provider is enabled.');

    const blocked = plan({
      checkout: { ready: false, blockers: [{ provider: null, code: 'PLAN_CURRENCY_UNSUPPORTED', message: 'No enabled provider is set up to charge USD', fix: 'Add USD.' }] },
    });
    stub.ok(`GET ${app('app_1')}/plans?limit=100&offset=0`, paged([blocked], 100));
    stub.ok(`GET ${app('app_1')}/billing-credentials`, [credential({ currencies: ['USD'] })]);
    const api = await doctor(operator);
    expect(api.code).toBe(1);
    expect(api.named('price-providers')).toMatchObject({ status: 'fail', message: expect.stringContaining('pro: PLAN_CURRENCY_UNSUPPORTED') });
  });

  // ---------- coupon-coverage ----------

  const EUR_ONLY = {
    code: 'euro',
    discountType: 'AMOUNT',
    basisPoints: null,
    amounts: [{ currency: 'EUR', amountOff: 500 }],
    coveredCurrencies: ['EUR'],
  };

  it('coupon-coverage fails on an active coupon that covers none of its plans currencies', async () => {
    stub.ok(`GET ${app('app_1')}/coupons?limit=100&offset=0`, paged([coupon(), coupon({ ...EUR_ONLY, planSlugs: ['pro'] })], 100));
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    expect(named('coupon-coverage')).toMatchObject({
      status: 'fail',
      message: '1 active coupon can never be redeemed: euro covers EUR, but its plans (pro) are priced in INR, USD',
    });
    expect(named('coupon-coverage').fix).toContain('rekey coupons update <code> --app app_1 --amount CUR=n');
  });

  it('coupon-coverage judges a coupon for every plan against every active plan', async () => {
    stub.ok(`GET ${app('app_1')}/coupons?limit=100&offset=0`, paged([coupon(EUR_ONLY)], 100));
    const { named } = await doctor(operator);
    expect(named('coupon-coverage').message).toContain('euro covers EUR, but the plans are priced in INR, USD');
  });

  it('coupon-coverage ignores an inactive coupon, an ended one, and one that covers a currency of its plans', async () => {
    stub.ok(
      `GET ${app('app_1')}/coupons?limit=100&offset=0`,
      paged(
        [
          coupon({ ...EUR_ONLY, active: false }),
          coupon({ ...EUR_ONLY, code: 'ended', endsAt: '2020-01-01T00:00:00.000Z' }),
          coupon({ ...EUR_ONLY, code: 'rupee', amounts: [{ currency: 'INR', amountOff: 40000 }], coveredCurrencies: ['INR'] }),
        ],
        100,
      ),
    );
    const { code, named } = await doctor(operator);
    expect(code).toBe(0);
    expect(named('coupon-coverage')).toMatchObject({ status: 'ok', message: '1 active coupon, each covering a currency its plans are priced in' });
  });

  // ---------- unapplied-payments ----------

  it('unapplied-payments warns with the count and the money per currency, and exits 0', async () => {
    const rows = [unapplied(), unapplied({ id: 'up_2', amount: 3800, refundedAmount: 800 }), unapplied({ id: 'up_3', amount: 5000, currency: 'JPY' })];
    stub.ok(`GET ${app('app_1')}/unapplied-payments?status=OPEN&limit=100&offset=0`, paged(rows, 100));
    const { code, named } = await doctor(operator);
    expect(code).toBe(0);
    expect(named('unapplied-payments')).toMatchObject({
      status: 'warn',
      message: '3 open unapplied payments, net of refunds: ¥5,000 (1), $49.00 (2)',
    });
    expect(named('unapplied-payments').fix).toContain('/api/v1/tenant/applications/app_1/unapplied-payments?status=OPEN');
    // Where the panel shows them: the Unapplied tab under Payments.
    expect(named('unapplied-payments').fix).toContain('Payments → Unapplied');
  });

  // ---------- reconciliation ----------

  it('reconciliation fails when the log and the records disagree', async () => {
    stub.ok(`GET ${app('app_1')}/billing/reconciliation`, report({ payment_without_event: 2, refund_mismatch: 1 }));
    const { code, named } = await doctor(operator);
    expect(code).toBe(1);
    expect(named('reconciliation')).toMatchObject({
      status: 'fail',
      message:
        'The billing log and the records disagree, 2026-10-04T00:00:00.000Z to 2026-10-11T00:00:00.000Z: 2 payment_without_event, 1 refund_mismatch',
    });
    expect(named('reconciliation').fix).toContain('rekey billing reconciliation --app app_1');
  });

  // ---------- billing-outbox ----------

  it('billing-outbox fails on stuck rows, naming the Applications they belong to', async () => {
    const row = { id: 'ob_1', applicationId: 'app_1', type: 'coupon.redeemed', attempts: 7, lastError: 'boom', createdAt: '2026-10-01T09:00:00.000Z', nextAttemptAt: '2026-10-11T09:00:00.000Z' };
    stub.ok(OUTBOX, outbox({ pending: 9, due: 2, failing: 3, oldestPendingAt: '2026-10-01T09:00:00.000Z', stuck: [row, { ...row, id: 'ob_2' }, { ...row, id: 'ob_3', applicationId: 'app_9' }] }));
    const { code, checks } = await doctor(both);
    expect(code).toBe(1);
    const check = checks.find((each) => each.name === 'billing-outbox')!;
    expect(check.status).toBe('fail');
    expect(check.message).toBe(
      '3 billing events failed 5 times or more and are missing from the billing log: app_1 (2), app_9 (1). Oldest waiting since 2026-10-01T09:00:00.000Z',
    );
    expect(check.fix).toContain('/api/v1/admin/metrics/billing-outbox');
  });

  it('billing-outbox fails when the admin key is refused', async () => {
    stub.error(OUTBOX, 401, { code: 'ADMIN_AUTH_INVALID', message: 'wrong key', fix: 'Verify SUPER_ADMIN_KEY.' });
    const { code, checks } = await doctor(both);
    expect(code).toBe(1);
    expect(checks.find((each) => each.name === 'billing-outbox')).toMatchObject({ status: 'fail', fix: 'Verify SUPER_ADMIN_KEY.' });
  });

  // ---------- unpriced-subscriptions ----------

  it('unpriced-subscriptions passes at zero, read from the billing stats with the operator token', async () => {
    const { code, named } = await doctor(operator);
    expect(code).toBe(0);
    expect(named('unpriced-subscriptions')).toMatchObject({
      status: 'ok',
      message: 'every live subscription on a plan that has a price records its own price',
    });
    const read = stub.requests.find((q) => q.key === `GET ${app('app_1')}/billing/stats`);
    expect(read?.auth).toBe(`Bearer ${OPERATOR_TOKEN}`);
  });

  it('unpriced-subscriptions warns with the count and a fix that names the grant route, per Application', async () => {
    stub.ok(APPS, paged([{ id: 'app_1' }, { id: 'app_2' }], 100));
    cleanApplication('app_2');
    stub.ok(`GET ${app('app_1')}/billing/stats`, stats(3));
    const { code, named } = await doctor(operator);
    expect(code).toBe(0);
    const check = named('unpriced-subscriptions');
    expect(check.status).toBe('warn');
    expect(check.message).toBe(
      "3 live subscriptions on a plan that has a price record no price of their own. Each shows no price and is not counted in MRR",
    );
    expect(check.fix).toContain('POST /api/v1/tenant/applications/app_1/end-users/<endUserId>/subscriptions with {"planSlug": "<slug>"}');
    expect(named('unpriced-subscriptions', 'app_2').status).toBe('ok');

    stub.ok(`GET ${app('app_1')}/billing/stats`, stats(1));
    const one = await doctor(operator);
    expect(one.named('unpriced-subscriptions').message).toBe(
      "1 live subscription on a plan that has a price records no price of its own. It shows no price and is not counted in MRR",
    );
  });

  it('unpriced-subscriptions is skipped when the token may not read the stats, and fails when they cannot be read', async () => {
    stub.error(`GET ${app('app_1')}/billing/stats`, 403, { code: 'APP_ACCESS_DENIED', message: 'No.' });
    const denied = await doctor(operator);
    expect(denied.named('unpriced-subscriptions').status).toBe('skipped');

    stub.error(`GET ${app('app_1')}/billing/stats`, 503, { code: 'ANALYTICS_TIMEOUT', message: 'Too slow.', fix: 'Retry in a minute.' });
    const failed = await doctor(operator);
    expect(failed.code).toBe(1);
    expect(failed.named('unpriced-subscriptions')).toMatchObject({ status: 'fail', fix: 'Retry in a minute.' });
  });

  // ---------- --production ----------

  describe('--production', () => {
    const READY = 'GET /health/ready';
    const KEYS = 'GET /.well-known/license-file-keys.json';
    const WEBHOOKS = `GET ${app('app_1')}/webhooks?limit=100&offset=0`;
    const EMAIL = `GET ${app('app_1')}/email-config`;
    const PROVIDERS = `GET ${app('app_1')}/billing-credentials`;

    const ready = (over: Record<string, string> = {}) => ({
      status: 'ready',
      db: 'ok',
      redis: 'ok',
      version: '4.0.0',
      commit: 'abc1234',
      ...over,
    });
    const endpoint = (url: string, enabled = true) => ({
      id: 'we_1',
      url,
      events: ['*'],
      enabled,
      createdAt: '2026-10-01T09:00:00.000Z',
    });
    const webhooks = (endpoints: unknown[], httpsRequired = true) => ({ ...paged(endpoints, 100), httpsRequired });

    function cleanProduct(id: string): void {
      stub.ok(`GET ${app(id)}/email-config`, {
        emailConfig: null,
        hasCustomCredentials: true,
        transport: 'byo_smtp',
        provider: 'smtp',
        effectiveFromAddress: 'hello@example.com',
      });
      stub.ok(`GET ${app(id)}/webhooks?limit=100&offset=0`, webhooks([endpoint('https://example.com/hook')]));
    }

    beforeEach(() => {
      stub.ok(APPS, paged([{ id: 'app_1', environment: 'PRODUCTION', authConfig: { signupMode: 'public', requireEmailVerification: true } }], 100));
      stub.bare(READY, 200, ready());
      stub.bare(KEYS, 200, { keys: [{ kid: 'k1', ed25519: 'a', mlDsa65: 'b' }] });
      cleanProduct('app_1');
    });

    const production = (args: string[] = [], env: Record<string, string> = {}) =>
      doctor({ ...both, ...servedPublicly(stub), ...env }, ['--production', ...args]);
    const failed = (checks: Check[]) => checks.filter((check) => check.status === 'fail').map((check) => check.name);

    it('a server ready for customers passes every added check, leaves backups skipped, and exits 0', async () => {
      const { code, checks, named } = await production();
      expect(code).toBe(0);
      expect(checks.slice(-10).map((check) => [check.name, check.status, check.applicationId])).toEqual([
        ['public-url', 'ok', undefined],
        ['readiness', 'ok', undefined],
        ['licence-signing-keys', 'ok', undefined],
        ['email-delivery', 'ok', 'app_1'],
        ['sign-up-verification', 'ok', 'app_1'],
        ['provider-live-mode', 'ok', 'app_1'],
        ['provider-webhooks', 'ok', 'app_1'],
        ['webhook-https', 'ok', 'app_1'],
        ['webhook-https-required', 'ok', undefined],
        ['backups', 'skipped', undefined],
      ]);
      expect(checks.slice(0, -1).every((check) => check.status === 'ok')).toBe(true);
      expect(named('readiness').message).toContain('server version 4.0.0');
      expect(named('backups').fix).toContain('docs/deploy-single-server.md#backups');
      expect(stub.requests.every((q) => q.key.startsWith('GET '))).toBe(true);
    });

    it('checks one product with --app, without listing the others', async () => {
      stub.ok(`GET ${app('app_2')}`, { id: 'app_2', environment: 'PRODUCTION' });
      cleanApplication('app_2');
      cleanProduct('app_2');
      const { code, named } = await production(['--app', 'app_2']);
      expect(code).toBe(0);
      expect(named('email-delivery', 'app_2').status).toBe('ok');
      expect(stub.requests.some((q) => q.key === APPS || q.key.includes('app_1'))).toBe(false);
    });

    it.each([
      ['http://rekey.example.com', 'it is not https'],
      ['https://localhost:3030', 'localhost is a local or private address'],
      ['https://api', 'api is a local or private address'],
      ['https://192.168.1.20', '192.168.1.20 is a local or private address'],
      ['https://172.31.0.1', '172.31.0.1 is a local or private address'],
      ['https://[::1]:3030', '[::1] is a local or private address'],
      ['https://[::ffff:10.0.0.1]', 'is a local or private address'],
      ['https://[fd00::1]', '[fd00::1] is a local or private address'],
    ])('public-url fails on %s', async (url, problem) => {
      const { code, checks, named } = await production([], { REKEY_URL: url, STUB_PUBLIC_URL: url });
      expect(code).toBe(1);
      expect(failed(checks)).toEqual(['public-url']);
      expect(named('public-url').message).toContain(problem);
      expect(named('public-url').fix).toContain('https://');
    });

    it('public-url passes on a public address', async () => {
      const { named } = await production([], { REKEY_URL: 'https://172.32.0.1', STUB_PUBLIC_URL: 'https://172.32.0.1' });
      expect(named('public-url').status).toBe('ok');
    });

    it('readiness fails when Redis is down, naming it and the version, and still says what it did not check', async () => {
      stub.bare(READY, 503, ready({ status: 'not_ready', redis: 'unreachable' }));
      stub.bare('GET /health', 503, { status: 'degraded', service: 'rekey-api', db: 'ok', redis: 'unreachable' });
      const { code, named } = await production();
      expect(code).toBe(1);
      expect(named('readiness')).toMatchObject({
        status: 'fail',
        message: 'The server is not ready: database ok, Redis unreachable, server version 4.0.0',
        fix: expect.stringContaining('REDIS_URL'),
      });
      expect(named('email-delivery').status).toBe('skipped');
      expect(named('backups').status).toBe('skipped');
    });

    it('readiness fails when the route does not answer as the Rekey API does', async () => {
      stub.bare(READY, 404, 'not found');
      const { code, checks, named } = await production();
      expect(code).toBe(1);
      expect(failed(checks)).toEqual(['readiness']);
      expect(named('readiness').message).toContain('HTTP 404');
    });

    it.each([
      [404, { error: 'not found' }],
      [200, { keys: [] }],
    ])('licence-signing-keys fails on a %i without keys', async (status, body) => {
      stub.bare(KEYS, status, body);
      const { code, checks, named } = await production();
      expect(code).toBe(1);
      expect(failed(checks)).toEqual(['licence-signing-keys']);
      expect(named('licence-signing-keys').message).toContain('/.well-known/license-file-keys.json serves no signing keys');
      expect(named('licence-signing-keys').fix).toContain('/.well-known/');
    });

    it('sign-up-verification warns when anyone can sign up without confirming their address', async () => {
      stub.ok(APPS, paged([{ id: 'app_1', environment: 'PRODUCTION', authConfig: { signupMode: 'public', requireEmailVerification: false } }], 100));
      const { code, named } = await production();
      expect(named('sign-up-verification').status).toBe('warn');
      expect(code).toBe(0);
    });

    it('email-delivery fails with no transport, saying what the customer does not get', async () => {
      stub.ok(EMAIL, { emailConfig: null, hasCustomCredentials: false, transport: 'none', provider: 'none', effectiveFromAddress: null });
      const { code, checks, named } = await production();
      expect(code).toBe(1);
      expect(failed(checks)).toEqual(['email-delivery']);
      expect(named('email-delivery').message).toContain('password resets, email verification and licence key emails never reach the customer');
      expect(named('email-delivery').fix).toContain('Settings → Email sending');
    });

    it('provider-live-mode fails on an enabled test-mode provider of a production product only', async () => {
      const testing = credential({ currencies: ['USD', 'INR'], mode: 'test' });
      stub.ok(PROVIDERS, [testing]);
      const live = await production();
      expect(live.code).toBe(1);
      expect(failed(live.checks)).toEqual(['provider-live-mode']);
      expect(live.named('provider-live-mode').message).toBe(
        'In test mode on a production product, so no real payment is taken: stripe',
      );

      stub.ok(APPS, paged([{ id: 'app_1', environment: 'STAGING' }], 100));
      const staging = await production();
      expect(staging.code).toBe(0);
      expect(staging.named('provider-live-mode').status).toBe('ok');

      stub.ok(APPS, paged([{ id: 'app_1', environment: 'PRODUCTION' }], 100));
      stub.ok(PROVIDERS, [STRIPE, credential({ provider: 'paypal', mode: 'test', enabled: false })]);
      expect((await production()).code).toBe(0);
    });

    it('provider-webhooks fails on an enabled provider with no webhook, and ignores a disabled one', async () => {
      stub.ok(PROVIDERS, [
        credential({ currencies: ['USD', 'INR'], webhookConfigured: false }),
        credential({ provider: 'paypal', enabled: false, webhookConfigured: false }),
      ]);
      const { code, checks, named } = await production();
      expect(code).toBe(1);
      expect(failed(checks)).toEqual(['provider-webhooks']);
      expect(named('provider-webhooks').message).toBe(
        'Enabled with no webhook configured, so payments would not be recorded: stripe',
      );
    });

    it('webhook-https fails on a plain http endpoint the server sends nothing to', async () => {
      stub.ok(WEBHOOKS, webhooks([endpoint('http://example.com/hook'), endpoint('http://old.example.com', false)]));
      const { code, checks, named } = await production();
      expect(code).toBe(1);
      expect(failed(checks)).toEqual(['webhook-https']);
      expect(named('webhook-https').message).toBe('This server sends nothing to a plain http webhook endpoint: http://example.com/hook');
    });

    it('webhook-https and webhook-https-required warn when the server permits plain http', async () => {
      stub.ok(WEBHOOKS, webhooks([endpoint('http://10.0.0.5/hook')], false));
      const { code, named } = await production();
      expect(code).toBe(0);
      expect(named('webhook-https')).toMatchObject({ status: 'warn', message: expect.stringContaining('http://10.0.0.5/hook') });
      expect(named('webhook-https-required')).toMatchObject({
        status: 'warn',
        message: expect.stringContaining('Either it is not in production mode or it allows private webhook targets'),
      });
    });

    it.each([
      [401, 'TENANT_SESSION_INVALID'],
      [403, 'OPERATOR_TOKEN_NOT_ACCEPTED'],
    ])('a server whose routes take only panel sessions (%i %s) leaves those checks skipped, not passed', async (status, code) => {
      stub.error(EMAIL, status, { code, message: 'no' });
      stub.error(WEBHOOKS, status, { code, message: 'no' });
      const run = await production();
      expect(run.code).toBe(0);
      expect(run.named('email-delivery')).toMatchObject({
        status: 'skipped',
        message: 'not checked: this server does not let an operator token read the email setup',
        fix: 'Check it yourself in Panel → your product → Settings → Email sending.',
      });
      expect(run.named('webhook-https').status).toBe('skipped');
      expect(run.named('webhook-https-required').status).toBe('skipped');
    });

    it('skips the product checks without an operator token, and fails when the products cannot be read', async () => {
      const none = await production([], { REKEY_OPERATOR_TOKEN: '' });
      expect(none.code).toBe(0);
      expect(none.named('email-delivery')).toMatchObject({ status: 'skipped', fix: expect.stringContaining('REKEY_OPERATOR_TOKEN') });
      expect(none.named('readiness').status).toBe('ok');

      stub.error(APPS, 401, { code: 'OPERATOR_TOKEN_INVALID', message: 'no', fix: 'Mint a new token.' });
      const refused = await production();
      expect(refused.code).toBe(1);
      expect(refused.named('products')).toMatchObject({ status: 'fail', fix: 'Mint a new token.' });
      expect(refused.named('email-delivery').status).toBe('skipped');
    });

    it('without --production none of these checks or their requests are made', async () => {
      const { checks } = await doctor(both);
      expect(checks.map((check) => check.name)).not.toContain('public-url');
      expect(stub.requests.some((q) => [READY, KEYS, EMAIL, WEBHOOKS].includes(q.key))).toBe(false);
    });
  });
});
