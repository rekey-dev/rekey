'use client';

/**
 * Small icon button that copies the current page URL, a shareable deep link
 * for ops reviewers. Sibling of CopyButton (same visual language) but reads
 * `window.location.href` at click time instead of taking a value prop, so it
 * works inside server components without threading the URL through.
 */

import { Icon } from '@/components/Icon';
import * as React from 'react';

export function CopyLinkButton(): React.JSX.Element {
  const [copied, setCopied] = React.useState(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard API (insecure context) or user denied, no-op.
    }
  }

  return (
    <button
      type="button"
      onClick={copy}
      title="Copy link to this page"
      aria-label="Copy link to this page"
      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] p-1.5 text-xs font-medium text-[var(--color-muted-fg)] transition-colors hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]"
    >
      {copied ? (
        <>
          <Icon name="check" size={14} className="text-green-600 dark:text-green-400" />
          Copied
        </>
      ) : (
        <Icon name="link" size={14} />
      )}
      <span aria-live="polite" className="sr-only">
        {copied ? 'Link copied to clipboard' : ''}
      </span>
    </button>
  );
}
