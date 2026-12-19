import * as React from 'react';

/**
 * "Can only be bought after": the plan a customer must already hold before
 * checkout sells this one. Empty sells it any time.
 */
export function RequiredPlanField({
  id,
  defaultValue,
  plans,
  labelClass,
  inputClass,
  onChange,
}: {
  id: string;
  defaultValue: string | null;
  plans: ReadonlyArray<{ slug: string; name: string }>;
  labelClass: string;
  inputClass: string;
  onChange?: (slug: string) => void;
}): React.JSX.Element {
  return (
    <div>
      <label className={labelClass} htmlFor={id}>
        Can only be bought after
      </label>
      <select
        id={id}
        name="requiresPlan"
        defaultValue={defaultValue ?? ''}
        onChange={onChange && ((e) => onChange(e.currentTarget.value))}
        className={inputClass}
      >
        <option value="">Any time</option>
        {plans.map((p) => (
          <option key={p.slug} value={p.slug}>
            {p.name}
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
        Checkout refuses a customer who does not currently hold that plan. Use it to sell steps,
        such as one extra device at a time: a customer holding two plans gets the higher number,
        not the sum, so each step should require the one before it. Plans you give a customer
        yourself, and purchases your own billing system reports, are not checked.
      </p>
    </div>
  );
}
