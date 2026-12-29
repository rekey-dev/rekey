'use client';

import { useState, type ReactNode } from 'react';
import { Button } from './button';

/**
 * Confirms a plan change, then loads the page it answers with afresh. See
 * KeepPlanButton for why this is not a form action.
 */
export function SwitchPlanButton({ change, planName }: { change: () => Promise<string>; planName: string }): ReactNode {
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
          window.location.assign(await change());
        } catch {
          window.location.reload();
        }
      }}
    >
      {pending ? 'Switching…' : `Switch to ${planName}`}
    </Button>
  );
}
