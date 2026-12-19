/**
 * Button primitive, two variants. `--color-primary` and its hover are
 * operator-brandable (layout.tsx overrides them). The keyboard focus outline
 * comes from globals.css, as for every interactive element.
 */

import type { ButtonHTMLAttributes, ReactNode } from 'react';

type ButtonVariant = 'primary' | 'secondary';

const VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'bg-[var(--color-primary)] font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-50',
  secondary:
    'border border-[var(--color-border)] bg-[var(--color-surface)] font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] disabled:opacity-50',
};

export function Button({
  variant = 'primary',
  className = '',
  children,
  ...rest
}: {
  variant?: ButtonVariant;
  className?: string;
  children: ReactNode;
} & ButtonHTMLAttributes<HTMLButtonElement>): ReactNode {
  return (
    <button
      className={[
        'inline-flex min-h-11 items-center justify-center gap-2 rounded-md text-center px-4 py-2 text-sm transition-colors sm:min-h-10',
        VARIANTS[variant],
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    >
      {children}
    </button>
  );
}
