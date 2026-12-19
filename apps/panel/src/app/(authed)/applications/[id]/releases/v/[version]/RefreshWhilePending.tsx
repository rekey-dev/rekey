'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';

const EVERY_MS = 5000;

/** Re-reads the page every few seconds while a file is being checked, and not while a form is sending. */
export function RefreshWhilePending(): null {
  const router = useRouter();
  React.useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.querySelector('[aria-busy="true"]') === null) router.refresh();
    }, EVERY_MS);
    return () => window.clearInterval(timer);
  }, [router]);
  return null;
}
