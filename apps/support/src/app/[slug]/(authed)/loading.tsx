import type { ReactElement } from 'react';

/**
 * Shown under the portal's header while a page behind sign-in loads: a
 * customer page reads several things from the API before it can render.
 */
export default function PortalLoading(): ReactElement {
  const block = 'animate-pulse rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] motion-reduce:animate-none';
  return (
    <div role="status" aria-live="polite" className="space-y-5">
      <span className="sr-only">Loading…</span>
      <div className="h-7 w-64 animate-pulse rounded-md bg-[var(--color-surface-muted)] motion-reduce:animate-none" />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="space-y-5">
          <div className={`h-24 ${block}`} />
          <div className={`h-44 ${block}`} />
        </div>
        <div className={`h-56 ${block}`} />
      </div>
    </div>
  );
}
