// @vitest-environment jsdom

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkPlanAmount, priceChangeNote } from '@/lib/money-input';
import { PlanEditForm } from '@/components/PlanEditForm';

describe('editing a plan amount down to zero', () => {
  it('asks before a paid plan becomes free, naming the plan', () => {
    expect(checkPlanAmount({ name: 'Lumen Pro', paid: true }, '0', 'USD')).toEqual({
      kind: 'make-free',
      question: 'Make Lumen Pro free? New buyers will pay nothing.',
    });
    expect(checkPlanAmount({ name: 'Lumen Pro', paid: true }, '0.00', 'USD').kind).toBe('make-free');
  });

  it('does not ask for a plan that is already free, or for a real price', () => {
    expect(checkPlanAmount({ name: 'Starter', paid: false }, '0', 'USD')).toEqual({ kind: 'ok' });
    expect(checkPlanAmount({ name: 'Lumen Pro', paid: true }, '39', 'USD')).toEqual({ kind: 'ok' });
  });

  it('refuses a negative amount and says why', () => {
    const check = checkPlanAmount({ name: 'Lumen Pro', paid: true }, '-5', 'USD');
    expect(check.kind).toBe('invalid');
    expect(check.kind === 'invalid' && check.message).toContain('cannot be negative');
  });
});

describe('what the plan form says about current subscribers', () => {
  it('does not promise a kept price where the owner’s own billing system charges', () => {
    expect(priceChangeNote('checkout')).toBe('Current subscribers keep the price they signed up at.');
    expect(priceChangeNote('own')).not.toContain('keep the price');
    expect(priceChangeNote('both')).toContain('bought through checkout keep the price');
  });
});

describe('the make-it-free question in the browser', () => {
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    actEnv.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    actEnv.IS_REACT_ACT_ENVIRONMENT = false;
  });

  it('keeps asking when Enter is pressed again, and saves only from Make it free', async () => {
    const sent: Array<string | null> = [];
    const action = (data: FormData): void => {
      sent.push(data.get('amount') as string | null);
    };
    await act(async () => {
      root.render(
        React.createElement(PlanEditForm, {
          plan: {
            slug: 'pro',
            name: 'Lumen Pro',
            price: { amount: 2900, currency: 'USD' },
            unpricedCurrency: 'USD',
            interval: 'MONTH',
            priority: null,
            priceEditable: true,
            requiresPlan: null,
          },
          otherPlans: [],
          action,
        }),
      );
    });

    const form = container.querySelector('form')!;
    const amount = container.querySelector<HTMLInputElement>('input[name=amount]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(amount, '0');
      amount.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.requestSubmit();
    });
    expect(container.querySelector('[role=alertdialog]')?.textContent).toContain('Make Lumen Pro free?');

    // Enter in a text field presses the form's first submit button.
    const defaultButton = [...form.elements].find((e): e is HTMLButtonElement => e instanceof HTMLButtonElement && e.type === 'submit')!;
    await act(async () => {
      defaultButton.click();
    });
    expect(sent, 'Enter must not turn the question into a save').toEqual([]);
    expect(container.querySelector('[role=alertdialog]')).not.toBeNull();

    const makeFree = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Make it free')!;
    await act(async () => {
      makeFree.click();
    });
    expect(sent).toEqual(['0']);
  });
});
