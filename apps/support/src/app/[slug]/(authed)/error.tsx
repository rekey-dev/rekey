'use client';

import type { ReactElement } from 'react';
import { parseBusyDigest } from '@/lib/api-busy';
import { PRIMARY_BUTTON } from '@/components/button-styles';
import { CARD } from '@/components/ui';

/**
 * A page behind sign-in failed to render. The error's message never reaches
 * this component in production, only its digest, so a busy API is told apart
 * from everything else by that and nothing from the API is shown.
 */
export default function PortalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}): ReactElement {
  const busy = parseBusyDigest(error.digest);
  return (
    <div className={`${CARD} mx-auto max-w-lg space-y-3 p-6`}>
      <h1 className="text-lg font-semibold">{busy ? 'The service is busy' : 'This page could not be loaded'}</h1>
      <p className="text-sm text-[var(--color-muted-fg)]">
        {busy
          ? `Nothing is wrong with your session. Try again in about ${busy.retryAfterSeconds} seconds.`
          : 'Nothing was changed. Try again, and if it keeps failing, tell whoever runs this portal.'}
      </p>
      <button type="button" className={PRIMARY_BUTTON} onClick={reset}>
        Try again
      </button>
    </div>
  );
}
