import type { ReactElement, ReactNode } from 'react';

// The panel's tinted strips: a 10% fill and a 25% edge of the tone's colour.
const TONE = {
  error:
    'border-[color-mix(in_srgb,var(--color-danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-[var(--color-danger)]',
  success:
    'border-[color-mix(in_srgb,var(--color-success-fg)_25%,transparent)] bg-[color-mix(in_srgb,var(--color-success-fg)_10%,transparent)] text-[var(--color-success-fg)]',
  warn: 'border-[color-mix(in_srgb,var(--color-warn-fg)_25%,transparent)] bg-[color-mix(in_srgb,var(--color-warn-fg)_10%,transparent)] text-[var(--color-warn-fg)]',
} as const;

/** A message about what just happened or what is in the way. */
export function Banner({ tone, children }: { tone: keyof typeof TONE; children: ReactNode }): ReactElement {
  return (
    <p role={tone === 'error' ? 'alert' : 'status'} className={`rounded-md border px-3 py-2 text-sm ${TONE[tone]}`}>
      {children}
    </p>
  );
}
