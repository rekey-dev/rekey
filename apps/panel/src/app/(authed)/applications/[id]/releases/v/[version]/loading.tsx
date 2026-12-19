import * as React from 'react';
import { HeaderSkeleton, TableSkeleton } from '@/components/Skeleton';

/** A version's page while it loads: its header, then its files. */
export default function Loading(): React.JSX.Element {
  return (
    <div aria-busy="true" aria-label="Loading" className="animate-pulse space-y-5">
      <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
        <HeaderSkeleton />
      </div>
      <TableSkeleton rows={3} />
    </div>
  );
}
