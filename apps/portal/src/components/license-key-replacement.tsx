'use client';

/**
 * The customer's licence key: shown again on request, and replaced only when
 * they ask for that. The key lives only in this component's state, from the
 * action response that carried it.
 */

import * as React from 'react';
import { useRouter } from 'next/navigation';
import type { LicenseKeyResult } from '@/lib/license-actions';
import { Banner } from './banner';
import { SubmitButton } from './submit-button';

const mutedCls = 'text-xs text-[var(--color-muted-fg)]';

export function LicenseKeyReplacement({
  appName,
  show,
  replace,
}: {
  appName: string;
  show: () => Promise<LicenseKeyResult>;
  replace: () => Promise<LicenseKeyResult>;
}): React.JSX.Element {
  const [key, setKey] = React.useState<{ value: string; replaced: boolean } | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [mustReplace, setMustReplace] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const router = useRouter();
  const shownRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (key || error) shownRef.current?.focus();
  }, [key, error]);

  if (key) {
    return (
      <div ref={shownRef} tabIndex={-1} className="space-y-2 rounded-lg border border-[var(--color-border)] p-3 outline-none">
        <p className="text-sm font-medium text-[var(--color-fg)]">Your licence key</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 break-all rounded-md bg-[var(--color-surface-muted)] px-2 py-1 font-mono text-sm text-[var(--color-fg)]">
            {key.value}
          </code>
          <button
            type="button"
            className="portal-link text-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(key.value).then(() => setCopied(true));
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <p className={mutedCls}>
          Enter it in {appName} to activate.{' '}
          {key.replaced
            ? 'Any earlier key for this licence no longer works, so computers activated with it need this one.'
            : 'Treat it like a password: anyone who has it can use your licence on their computer.'}
        </p>
      </div>
    );
  }

  const replaceForm = (
    <form
      action={async () => {
        const result = await replace();
        if (result.ok) {
          setKey({ value: result.key, replaced: true });
          router.refresh();
        } else setError(result.message);
      }}
      className="space-y-2"
    >
      <p className={mutedCls}>
        You get a new key for this licence. The key you have now stops working, and computers activated with it need
        the new one.
      </p>
      <SubmitButton variant="secondary" pendingLabel="Getting key…">
        Get a new key
      </SubmitButton>
    </form>
  );

  return (
    <div className="space-y-2 pt-1">
      {error && (
        <div ref={shownRef} tabIndex={-1} className="outline-none">
          <Banner tone={mustReplace ? 'info' : 'error'}>{error}</Banner>
        </div>
      )}
      {mustReplace ? (
        replaceForm
      ) : (
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
          <form
            action={async () => {
              const result = await show();
              if (result.ok) setKey({ value: result.key, replaced: false });
              else {
                setError(result.message);
                if (result.notStored) setMustReplace(true);
              }
            }}
          >
            <SubmitButton variant="secondary" pendingLabel="Getting key…">
              Show licence key
            </SubmitButton>
          </form>
          <details className="space-y-2">
            <summary className="cursor-pointer py-1.5 text-sm text-[var(--color-muted-fg)] underline underline-offset-2 hover:text-[var(--color-fg)]">
              Someone else has my key
            </summary>
            {replaceForm}
          </details>
        </div>
      )}
    </div>
  );
}
