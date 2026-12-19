'use client';

/**
 * Download a string as a text file. Used for "save your backup codes"
 * and similar one-time-show flows.
 */

import { Icon } from '@/components/Icon';
import * as React from 'react';

export function DownloadButton({
  filename,
  content,
  label = 'Download',
}: {
  filename: string;
  content: string;
  label?: string;
}): React.JSX.Element {
  function download(): void {
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return (
    <button
      type="button"
      onClick={download}
      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-neutral-50 dark:hover:bg-neutral-800 px-2 py-1 text-xs font-medium"
    >
      <Icon name="download" size={14} />
      {label}
    </button>
  );
}
