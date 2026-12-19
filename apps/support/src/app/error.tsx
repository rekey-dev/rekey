'use client';

import { startTransition, type ReactElement } from 'react';
import { useRouter } from 'next/navigation';
import { parseBusyDigest } from '@/lib/api-busy';
import { PRIMARY_BUTTON } from '@/components/button-styles';
import { CenteredCard } from '@/components/BrandCard';

/**
 * A page outside the signed-in area failed to render (the sign-in page, the
 * second-factor step), or the signed-in layout itself did: `[slug]/(authed)/
 * error.tsx` only catches what renders inside that layout. Both read the
 * portal's look from the API first, so an API that is restarting lands here.
 *
 * Only the error's digest reaches this component in production, so a busy API
 * is told apart from everything else by that and nothing from the API is shown.
 */
export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}): ReactElement {
  const router = useRouter();
  const busy = parseBusyDigest(error.digest);
  // `reset()` alone re-renders the payload the router already holds, which
  // still contains the error. Fetch the page again in the same transition.
  const retry = (): void =>
    startTransition(() => {
      router.refresh();
      reset();
    });
  return (
    <CenteredCard title={busy ? 'The service is busy' : 'This page could not be loaded'}>
      <p className="text-sm text-[var(--color-muted-fg)]">
        {busy
          ? `Nothing is wrong with your account. Try again in about ${busy.retryAfterSeconds} seconds.`
          : 'Nothing was changed. Try again, and if it keeps failing, tell whoever runs this portal.'}
      </p>
      <button type="button" className={PRIMARY_BUTTON} onClick={retry}>
        Try again
      </button>
    </CenteredCard>
  );
}
