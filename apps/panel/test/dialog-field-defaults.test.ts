/**
 * Dialogs open on the field the owner came to fill in, and a reset on open
 * never shows a choice the form's state does not hold.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { focusFirstField } from '@/components/Modal';
import { keepSelectDefault } from '@/lib/select-default';

interface FakeField {
  name: string;
  disabled?: boolean;
  inClosedDetails?: boolean;
  invalid?: boolean;
}

let focused: string | null = null;

function body(fields: FakeField[]) {
  const nodes = fields.map((f) => ({
    name: f.name,
    matches: (selector: string) => selector === ':disabled' && f.disabled === true,
    closest: (selector: string) => (selector === 'details:not([open])' && f.inClosedDetails ? {} : null),
    focus: () => {
      focused = f.name;
    },
  }));
  return {
    contains: (el: unknown) => nodes.includes(el as (typeof nodes)[number]),
    querySelectorAll: (selector: string) =>
      selector === '[aria-invalid="true"]' ? nodes.filter((_, i) => fields[i]!.invalid) : nodes,
  } as unknown as HTMLElement;
}

afterEach(() => {
  focused = null;
});

describe('opening a dialog', () => {
  it('focuses the first field, not the close button', () => {
    (globalThis as { document?: unknown }).document = { activeElement: { name: 'close' } };
    focusFirstField(body([{ name: 'code' }, { name: 'percent' }]));
    expect(focused).toBe('code');
  });

  it('skips disabled fields and fields folded under More options, and prefers one marked invalid', () => {
    (globalThis as { document?: unknown }).document = { activeElement: null };
    focusFirstField(body([{ name: 'role', disabled: true }, { name: 'metadata', inClosedDetails: true }, { name: 'email' }]));
    expect(focused).toBe('email');
    focusFirstField(body([{ name: 'email' }, { name: 'seats', invalid: true }]));
    expect(focused).toBe('seats');
  });
});

describe('a controlled select reset by its dialog', () => {
  it('resets to the option state holds, not the first one', () => {
    const options = [
      { value: '', defaultSelected: false },
      { value: 'pro', defaultSelected: false },
      { value: 'team', defaultSelected: false },
    ];
    keepSelectDefault('team')({ options });
    expect(options.map((o) => o.defaultSelected)).toEqual([false, false, true]);
    keepSelectDefault('')({ options });
    expect(options.map((o) => o.defaultSelected)).toEqual([true, false, false]);
  });
});
