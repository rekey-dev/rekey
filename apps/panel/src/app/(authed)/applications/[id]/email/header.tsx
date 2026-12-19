'use client';

import * as React from 'react';
import { useSelectedLayoutSegment } from 'next/navigation';
import { PageHeader } from '@/components/PageHeader';

/**
 * One layout serves two nav items: `/email` is Settings, Email sending, and
 * the pages below it are Emails. The heading says which one you are on.
 */
export function EmailHeader(): React.JSX.Element {
  const onSending = useSelectedLayoutSegment() === null;
  return (
    <PageHeader
      level={2}
      title={onSending ? 'Email sending' : 'Email'}
      description="Transactional mail this product sends to its customers. Workspace mail (operator invitations and the like) is separate and is not affected by anything here."
    />
  );
}
