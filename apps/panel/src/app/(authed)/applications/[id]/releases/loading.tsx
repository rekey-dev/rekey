import * as React from 'react';
import { CardSkeleton, TableSkeleton } from '@/components/Skeleton';

/** The versions list while it loads. Inside the releases layout, so the title stays on screen. */
export default function Loading(): React.JSX.Element {
  return (
    <div aria-busy="true" aria-label="Loading" className="animate-pulse space-y-4">
      <TableSkeleton rows={5} />
      <CardSkeleton cards={1} />
    </div>
  );
}
