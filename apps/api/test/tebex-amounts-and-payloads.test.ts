/**
 * Tebex amounts are decimal major units; Rekey stores the smallest unit. And
 * Tebex documents two shapes of a recurring payment, both of which are read.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { tebexAmountToMinor, toTebexAmount } from '../src/modules/billing/providers/tebex-money.js';
import { productsAmount, readRecurringPayment, rekeyCustom } from '../src/modules/billing/providers/tebex-payment.js';
import { tebexSignature } from '../src/modules/billing/providers/modules/tebex/index.js';

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/tebex/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;

describe('amount conversion', () => {
  it('converts two-decimal currencies exactly, both ways', () => {
    expect(toTebexAmount('USD', 1999)).toBe(19.99);
    expect(toTebexAmount('USD', 5)).toBe(0.05);
    expect(toTebexAmount('GBP', 1100)).toBe(11);
    expect(tebexAmountToMinor('USD', 19.99)).toBe(1999);
    expect(tebexAmountToMinor('USD', 0.29)).toBe(29);
    expect(tebexAmountToMinor('USD', 1.005)).toBeNaN();
  });

  it('passes zero-decimal currencies through as whole units', () => {
    expect(toTebexAmount('JPY', 500)).toBe(500);
    expect(tebexAmountToMinor('JPY', 500)).toBe(500);
    expect(tebexAmountToMinor('JPY', 500.5)).toBeNaN();
  });

  it('refuses to sell in a three-decimal currency, and still reads one exactly', () => {
    expect(() => toTebexAmount('KWD', 1500)).toThrow();
    expect(tebexAmountToMinor('KWD', 1.5)).toBe(1500);
    expect(tebexAmountToMinor('KWD', 1.2345)).toBeNaN();
  });

  it('reads nothing it cannot be sure of', () => {
    for (const bad of ['19.99', -1, Number.NaN, Number.POSITIVE_INFINITY, null, 1e21]) {
      expect(tebexAmountToMinor('USD', bad)).toBeNaN();
    }
    expect(tebexAmountToMinor(null, 10)).toBeNaN();
  });
});

describe('payment subject', () => {
  it('reads the documented example as its products total, before tax', () => {
    expect(productsAmount(fixture('payment-subject'))).toEqual({ amount: 1100, currency: 'GBP' });
  });

  it('has no Rekey checkout when custom is null', () => {
    expect(rekeyCustom(fixture('payment-subject'))).toBeNull();
  });

  it('refuses to attribute a payment whose custom data names two checkouts', () => {
    const payment = {
      custom: { rekey_checkout: 'a', rekey_application_id: 'app' },
      products: [{ custom: { rekey_checkout: 'b', rekey_application_id: 'app' } }],
    };
    expect(rekeyCustom(payment)).toBeNull();
  });

  it('does not total lines in different currencies or of more than one unit', () => {
    expect(productsAmount({ products: [{ quantity: 1, paid_price: { amount: 1, currency: 'GBP' } }, { quantity: 1, paid_price: { amount: 1, currency: 'USD' } }] }).amount).toBeNaN();
    expect(productsAmount({ products: [{ quantity: 2, paid_price: { amount: 1, currency: 'GBP' } }] }).amount).toBeNaN();
  });
});

describe('recurring payment shapes', () => {
  it('reads the webhook subject', () => {
    expect(readRecurringPayment(fixture('recurring-payment-subject'))).toMatchObject({
      reference: 'tbx-r-xxxxx',
      nextPaymentAt: new Date('2021-09-23T11:34:13.000Z'),
    });
  });

  it('reads the Checkout API object, taking a date with no zone as UTC', () => {
    expect(readRecurringPayment(fixture('checkout-api-recurring-payment'))).toMatchObject({
      reference: '88',
      nextPaymentAt: new Date('2022-12-30T16:43:06.000Z'),
      initialPayment: null,
    });
  });
});

describe('signature', () => {
  it('is HMAC-SHA256 keyed with the secret over the hex SHA-256 of the body', () => {
    // Computed with openssl: sha256 of the body as hex text, then HMAC-SHA256 of that text.
    expect(tebexSignature('{"id":"1"}', 'secret')).toBe('f2e119b397696b6fcec4c4836459a4a805eace2f907df238601f174ec84df3f7');
  });
});
