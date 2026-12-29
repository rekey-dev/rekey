'use client';

import * as React from 'react';
import { OAuthRedirectUriSchema, WebsiteOriginSchema } from '@rekey.dev/shared-types';
import { fieldInputCls } from './Field';

const ADDRESS_SCHEMA = { website: WebsiteOriginSchema, redirect: OAuthRedirectUriSchema } as const;

/** What the browser says about an address the API would refuse, or '' when it is fine. */
export function addressProblem(kind: keyof typeof ADDRESS_SCHEMA, value: string): string {
  if (value.trim() === '') return '';
  const checked = ADDRESS_SCHEMA[kind].safeParse(value.trim());
  return checked.success ? '' : (checked.error.issues[0]?.message ?? 'This address is not accepted.');
}

/**
 * A list of addresses, one input per row, each posted under the same `name`.
 * The server action reads them with `addressLines(formData, name)`.
 *
 * @example
 * <AddressListField kind="website" name="websiteOrigins" label="Your websites" initial={[]} placeholder="https://example.com"
 *   addLabel="Add website" empty="No website is listed." hint="…" />
 */
export function AddressListField({
  kind,
  name,
  label,
  hint,
  initial,
  placeholder,
  addLabel,
  empty,
}: {
  kind: keyof typeof ADDRESS_SCHEMA;
  name: string;
  label: string;
  hint: React.ReactNode;
  initial: readonly string[];
  placeholder: string;
  addLabel: string;
  /** Shown in place of the rows when there are none: what an empty list means. */
  empty: string;
}): React.JSX.Element {
  const id = React.useId();
  const groupRef = React.useRef<HTMLDivElement>(null);
  const addRef = React.useRef<HTMLButtonElement>(null);
  const nextKey = React.useRef(initial.length);
  const [rows, setRows] = React.useState(() => initial.map((value, key) => ({ key, value })));

  // The unsaved-changes bar listens for `input` on the form, and adding or
  // removing a row fires none by itself.
  const rowCount = React.useRef(rows.length);
  React.useEffect(() => {
    if (rowCount.current === rows.length) return;
    rowCount.current = rows.length;
    groupRef.current?.dispatchEvent(new Event('input', { bubbles: true }));
  }, [rows.length]);

  // React resets the form after a refused save, and controlled rows would keep
  // an edit that every other field had lost.
  React.useEffect(() => {
    const form = groupRef.current?.closest('form');
    const restore = (): void => setRows(initial.map((value, key) => ({ key, value })));
    form?.addEventListener('reset', restore);
    return () => form?.removeEventListener('reset', restore);
  }, [initial]);

  return (
    <div ref={groupRef} role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`} className="space-y-2">
      <span id={`${id}-label`} className="block text-xs font-medium text-[var(--color-fg)]">
        {label}
      </span>
      {rows.length === 0 && <p className="text-xs text-[var(--color-muted-fg)]">{empty}</p>}
      {rows.map((row, index) => (
        <div key={row.key} className="flex items-center gap-2">
          <input
            ref={(input) => input?.setCustomValidity(addressProblem(kind, row.value))}
            type="url"
            name={name}
            required
            autoFocus={row.key >= initial.length}
            aria-label={`${label}, address ${index + 1}`}
            placeholder={placeholder}
            value={row.value}
            onChange={(e) =>
              setRows((current) => current.map((r) => (r.key === row.key ? { ...r, value: e.target.value } : r)))
            }
            className={`${fieldInputCls} font-mono text-[var(--color-fg)]`}
          />
          <button
            type="button"
            aria-label={`Remove ${row.value || `address ${index + 1}`}`}
            onClick={() => {
              setRows((current) => current.filter((r) => r.key !== row.key));
              addRef.current?.focus();
            }}
            className="min-h-[2.375rem] rounded-md px-2 text-xs text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]"
          >
            Remove
          </button>
        </div>
      ))}
      <button
        ref={addRef}
        type="button"
        onClick={() => setRows((current) => [...current, { key: nextKey.current++, value: '' }])}
        className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)]"
      >
        {addLabel}
      </button>
      <div id={`${id}-hint`} className="text-xs text-[var(--color-muted-fg)]">
        {hint}
      </div>
    </div>
  );
}
