'use client';

import type { ReactElement } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { CARD, Icon } from '@/components/ui';

/**
 * Something inside a portal the agent is signed in to is not there: a
 * customer who is not in this Application, or was deleted. Shown under the
 * portal's own header, with the way back to the cases. A client component
 * only to read the slug: a not-found page is given no params.
 */
export default function PortalNotFound(): ReactElement {
  const params = useParams<{ slug: string }>();
  return (
    <div className={`${CARD} mx-auto max-w-lg space-y-3 p-6`}>
      <h1 className="text-lg font-semibold">No customer here</h1>
      <p className="text-sm text-[var(--color-muted-fg)]">
        They may have been deleted, or the link is for another product.
      </p>
      <Link
        href={`/${params.slug}`}
        className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--color-link)] hover:underline"
      >
        <Icon name="arrow-left" size={14} />
        Open cases
      </Link>
    </div>
  );
}
