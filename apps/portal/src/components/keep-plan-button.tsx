'use client';

import { useState, type ReactNode } from 'react';
import { Button } from './button';

/**
 * Withdraws a cancellation, then loads the page afresh. A form action that
 * answers this quickly can leave a production build showing "Saving…" over
 * the old page, so the result is followed with a full navigation.
 */
export function KeepPlanButton({ resume }: { resume: () => Promise<string> }): ReactNode {
  const [pending, setPending] = useState(false);
  return (
    <Button
      type="button"
      variant="primary"
      disabled={pending}
      aria-busy={pending}
      onClick={async () => {
        setPending(true);
        try {
          window.location.assign(await resume());
        } catch {
          window.location.reload();
        }
      }}
    >
      {pending ? 'Saving…' : 'Keep my plan'}
    </Button>
  );
}
