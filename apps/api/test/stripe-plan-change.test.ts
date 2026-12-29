/** What Stripe is asked for a plan change, and how its answers are read. */

import { describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PricedPlan } from '../src/modules/billing/providers/types.js';
import { changeStripePlan, previewStripePlanChange, readStripePlan } from '../src/modules/billing/providers/stripe-plan-change.js';

const END = 1_800_000_000;
const NOW = Math.floor(Date.now() / 1000);

const target = (amount: number, interval: 'MONTH' | 'YEAR' = 'MONTH') =>
  ({ slug: 'team', currency: 'USD', amount, interval, registration: { stripe: { priceId: 'price_team' } } }) as unknown as PricedPlan;

function stripeWith(subscription: Record<string, unknown> = {}, invoices: Record<string, unknown>[] = []) {
  const held = {
    status: 'active',
    cancel_at_period_end: false,
    cancel_at: null,
    collection_method: 'charge_automatically',
    schedule: null,
    pause_collection: null,
    items: {
      data: [
        {
          id: 'si_1',
          quantity: 1,
          current_period_start: END - 100,
          current_period_end: END,
          price: { id: 'price_pro', unit_amount: 1000, recurring: { interval: 'month', interval_count: 1 } },
        },
      ],
    },
    ...subscription,
  };
  const moved = { ...held, items: { data: [{ ...held.items.data[0], price: { id: 'price_team' } }] } };
  const update = vi.fn(async (..._args: unknown[]) => moved);
  const createPreview = vi.fn(async (params: { preview_mode?: string }) => (params.preview_mode === 'recurring' ? { total: 3000 } : invoices[0]));
  const stripe = { subscriptions: { retrieve: vi.fn(async () => held), update }, invoices: { createPreview } };
  return { stripe: stripe as unknown as Stripe, update, createPreview };
}

const change = (stripe: Stripe, plan: PricedPlan, creditUnusedTime = true) =>
  changeStripePlan(stripe, { providerSubId: 'sub_1', target: plan, creditUnusedTime, idempotencyKey: 'key_1' });

const line = (amount: number, proration: boolean, start = NOW, end = END) => ({
  amount,
  discount_amounts: [],
  period: { start, end },
  parent: { subscription_item_details: { proration } },
});

describe('changing a Stripe subscription to another price', () => {
  it.each([
    ['a dearer plan', target(3000), true, 'always_invoice'],
    ['a yearly plan', target(500, 'YEAR'), true, 'always_invoice'],
    ['a cheaper plan', target(500), true, 'create_prorations'],
    ['a cheaper plan whose credits are used', target(500), false, 'none'],
    ['a yearly plan whose monthly credits are used', target(9000, 'YEAR'), false, 'none'],
  ])('swaps the one item for %s, and a refused card changes nothing', async (_name, plan, credit, proration) => {
    const { stripe, update } = stripeWith();
    await expect(change(stripe, plan, credit)).resolves.toMatchObject({ providerPriceId: 'price_team', currentPeriodEnd: new Date(END * 1000) });
    expect(update).toHaveBeenCalledWith(
      'sub_1',
      { items: [{ id: 'si_1', price: 'price_team', quantity: 1 }], proration_behavior: proration, payment_behavior: 'error_if_incomplete' },
      { idempotencyKey: 'key_1', maxNetworkRetries: 0 },
    );
  });

  it('ends a discount that was for the plan being left, in the preview too', async () => {
    const { stripe, update, createPreview } = stripeWith({}, [{ currency: 'usd', amount_due: 2000, lines: { data: [line(2000, true)], has_more: false } }]);
    const input = { providerSubId: 'sub_1', target: target(3000), creditUnusedTime: true, endDiscount: true };
    await previewStripePlanChange(stripe, input);
    expect(createPreview.mock.calls.every(([params]) => (params as { discounts?: unknown }).discounts === '')).toBe(true);
    await changeStripePlan(stripe, { ...input, idempotencyKey: 'key_1' });
    expect(update.mock.calls[0]?.[1]).toMatchObject({ discounts: '' });
    await change(stripe, target(3000));
    expect(update.mock.calls[1]?.[1]).not.toHaveProperty('discounts');
  });

  it('takes a price that is already the target as done', async () => {
    const { stripe, update } = stripeWith({
      items: { data: [{ id: 'si_1', price: { id: 'price_team' }, current_period_start: 1, current_period_end: END }] },
    });
    await expect(change(stripe, target(3000))).resolves.toMatchObject({ providerPriceId: 'price_team' });
    expect(update).not.toHaveBeenCalled();
  });

  it('says a declined card is a declined card', async () => {
    const { stripe, update } = stripeWith();
    update.mockRejectedValueOnce(Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', statusCode: 402 }));
    await expect(change(stripe, target(3000))).rejects.toMatchObject({ statusCode: 402, code: 'SUBSCRIPTION_CHANGE_PAYMENT_FAILED' });
  });

  it.each([
    ['past due', { status: 'past_due' }],
    ['ending', { cancel_at_period_end: true }],
    ['paid by invoice', { collection_method: 'send_invoice' }],
    ['on a schedule', { schedule: 'sub_sched_1' }],
    ['paused', { pause_collection: { behavior: 'void' } }],
    ['for several seats', { items: { data: [{ id: 'si_1', quantity: 3, price: { id: 'price_pro' } }] } }],
    ['for several prices', { items: { data: [{ id: 'si_1', price: {} }, { id: 'si_2', price: {} }] } }],
  ])('leaves a subscription that is %s at Stripe alone', async (_name, held) => {
    const { stripe, update } = stripeWith(held);
    await expect(change(stripe, target(3000))).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGE_OUT_OF_STEP' });
    expect(update).not.toHaveBeenCalled();
  });

  it('names no price when it holds several', async () => {
    const { stripe } = stripeWith({ items: { data: [{ id: 'a', price: { id: 'x' } }, { id: 'b', price: { id: 'y' } }] } });
    await expect(readStripePlan(stripe, 'sub_1')).resolves.toBeNull();
  });
});

describe("previewing it from Stripe's own invoice", () => {
  const preview = (stripe: Stripe, plan: PricedPlan) => previewStripePlanChange(stripe, { providerSubId: 'sub_1', target: plan, creditUnusedTime: true });
  const invoice = (amountDue: number, lines: unknown[]) => ({ currency: 'usd', amount_due: amountDue, lines: { data: lines, has_more: false } });

  it('charges an upgrade now and renews on the same date', async () => {
    const { stripe, createPreview } = stripeWith({}, [invoice(1000, [line(-500, true), line(1500, true)])]);
    await expect(preview(stripe, target(3000))).resolves.toEqual({
      currency: 'USD', amountDueNow: 1000, credit: 0, renewalAmount: 3000, renewsAt: new Date(END * 1000),
    });
    expect(createPreview).toHaveBeenCalledWith(expect.objectContaining({ subscription_details: expect.objectContaining({ proration_behavior: 'always_invoice' }) }));
  });

  it('leaves the next renewal out of what is charged now when Stripe lists both', async () => {
    const { stripe } = stripeWith({}, [invoice(4000, [line(-500, true), line(1500, true), line(3000, false, END, END + 100)])]);
    expect((await preview(stripe, target(3000))).amountDueNow).toBe(1000);
  });

  it('charges nothing now for a cheaper plan, and says what is credited', async () => {
    const { stripe } = stripeWith({}, [invoice(100, [line(-500, true), line(250, true), line(500, false, END, END + 100)])]);
    await expect(preview(stripe, target(500))).resolves.toMatchObject({ amountDueNow: 0, credit: 250 });
  });

  it('starts the new period today when the interval changes', async () => {
    const yearEnd = NOW + 365 * 86_400;
    const { stripe } = stripeWith({}, [invoice(9500, [line(-500, true), line(10_000, false, NOW, yearEnd)])]);
    await expect(preview(stripe, target(10_000, 'YEAR'))).resolves.toMatchObject({ amountDueNow: 9500, renewsAt: new Date(yearEnd * 1000) });
  });
});
