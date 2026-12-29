/**
 * Button primitive, three variants. `--color-primary` and its hover are
 * operator-brandable (layout.tsx overrides them). The keyboard focus outline
 * comes from globals.css, as for every interactive element.
 */

import type { ButtonHTMLAttributes, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'monochrome';

const VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'bg-[var(--color-primary)] font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-50',
  secondary:
    'border border-[var(--color-border)] bg-[var(--color-surface)] font-medium text-[var(--color-fg)] hover:bg-[var(--color-surface-muted)] disabled:opacity-50',
  // Apple allows its sign-in button in black or white only, so this one ignores the seller's colours.
  monochrome:
    'bg-black font-medium text-white hover:bg-neutral-800 dark:bg-white dark:text-black dark:hover:bg-neutral-200 disabled:opacity-50',
};

/** The button look, for a link that acts like one, such as a file download. */
export function buttonClasses(variant: ButtonVariant, className = ''): string {
  return [
    'inline-flex min-h-11 items-center justify-center gap-2 rounded-md text-center px-4 py-2 text-sm transition-colors sm:min-h-10',
    VARIANTS[variant],
    className,
  ]
    .filter(Boolean)
    .join(' ');
}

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
      className={buttonClasses(variant, className)}
      {...rest}
    >
      {children}
    </button>
  );
}
