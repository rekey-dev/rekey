import type { ReactElement, ReactNode } from 'react';
import { statusWords } from '@/lib/status-words';

/**
 * The operator panel's small primitives (Icon, Badge, Card), copied rather
 * than imported: the two apps share no component package.
 */

/** Lucide outlines (ISC licence), the panel's icon set: 24px grid, 2px round stroke. */
const PATHS = {
  'arrow-left': <path d="m12 19-7-7 7-7M19 12H5" />,
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  inbox: (
    <>
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </>
  ),
  'log-out': (
    <>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <path d="M21 12H9" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  shield: (
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
  ),
  'user-round': (
    <>
      <circle cx="12" cy="8" r="5" />
      <path d="M20 21a8 8 0 0 0-16 0" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

/** Decorative unless `label` is given. */
export function Icon({ name, size = 16, label, className }: { name: IconName; size?: 14 | 16 | 24; label?: string; className?: string }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      className={className ? `shrink-0 ${className}` : 'shrink-0'}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      {PATHS[name]}
    </svg>
  );
}

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'brand';

const TONES: Record<Tone, string> = {
  neutral: 'bg-[var(--color-surface-muted)] text-[var(--color-fg)]',
  success: 'bg-[color-mix(in_srgb,var(--color-success-fg)_12%,transparent)] text-[var(--color-success-fg)]',
  warning: 'bg-[color-mix(in_srgb,var(--color-warn-fg)_12%,transparent)] text-[var(--color-warn-fg)]',
  danger: 'bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] text-[var(--color-danger)]',
  info: 'bg-[color-mix(in_srgb,var(--color-info-fg)_12%,transparent)] text-[var(--color-info-fg)]',
  brand: 'bg-[var(--color-primary-soft)] text-[var(--color-link)]',
};

const DOTS: Record<Tone, string> = {
  neutral: 'bg-[var(--color-faint-fg)]',
  success: 'bg-[var(--color-success-fg)]',
  warning: 'bg-[var(--color-warn-fg)]',
  danger: 'bg-[var(--color-danger)]',
  info: 'bg-[var(--color-info-fg)]',
  brand: 'bg-[var(--color-primary)]',
};

export function Badge({
  tone = 'neutral',
  dot = false,
  mono = false,
  children,
}: {
  tone?: Tone;
  dot?: boolean;
  mono?: boolean;
  children: ReactNode;
}): ReactElement {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium ${mono ? 'font-mono text-[11px]' : ''} ${TONES[tone]}`}
    >
      {dot && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOTS[tone]}`} />}
      {children}
    </span>
  );
}

/**
 * Status colours, the panel's map (apps/panel StatusPill.tsx is the canonical
 * one; change it there first). Red is for something wrong, never for
 * something that merely ended.
 */
const STATUS_TONES: Readonly<Record<string, Tone>> = {
  SUCCEEDED: 'success',
  PENDING: 'warning',
  PROCESSING: 'warning',
  FAILED: 'danger',
  REFUNDED: 'neutral',
  PARTIALLY_REFUNDED: 'neutral',
  ACTIVE: 'success',
  TRIALING: 'info',
  PAST_DUE: 'warning',
  CANCELED: 'neutral',
  EXPIRED: 'neutral',
  REVOKED: 'danger',
  SUSPENDED: 'danger',
  BLOCKED: 'danger',
  RELEASED: 'neutral',
};

/** A raw API status as a pill: `PAST_DUE` reads "Past due". */
export function StatusPill({ status }: { status: string }): ReactElement {
  const words = statusWords(status);
  return (
    <Badge tone={STATUS_TONES[status.toUpperCase()] ?? 'neutral'} dot>
      {words.charAt(0).toUpperCase() + words.slice(1)}
    </Badge>
  );
}

/** A key on the keyboard, as a hint beside the control it triggers. */
export function Kbd({ children }: { children: ReactNode }): ReactElement {
  return (
    <kbd className="hidden rounded border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-1.5 py-px font-sans text-[10px] font-medium text-[var(--color-faint-fg)] sm:inline-block">
      {children}
    </kbd>
  );
}

export const CARD = 'panel-card rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]';

/**
 * A titled block: the title row, an optional count and action, then the body.
 * `flush` drops the body padding for a list whose rows pad themselves.
 */
export function Card({
  title,
  count,
  action,
  flush = false,
  labelledBy,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  flush?: boolean;
  labelledBy?: string;
  children: ReactNode;
}): ReactElement {
  const id = labelledBy ?? `card-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return (
    <section aria-labelledby={id} className={CARD}>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-[var(--color-border)] px-4 py-2.5">
        <h2 id={id} className="text-sm font-semibold">
          {title}
          {count !== undefined && <span className="ml-1.5 font-normal text-[var(--color-muted-fg)]">{count}</span>}
        </h2>
        {action && <div className="flex flex-wrap items-center gap-2">{action}</div>}
      </div>
      <div className={flush ? '' : 'space-y-3 p-4'}>{children}</div>
    </section>
  );
}

/** One line of quiet text inside a card: an empty list, a state. */
export function Muted({ children }: { children: ReactNode }): ReactElement {
  return <p className="text-sm text-[var(--color-muted-fg)]">{children}</p>;
}

/** A row in a card's list. */
export const ROW = 'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5';
