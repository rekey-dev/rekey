'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import { MoreOptions } from '@/components/MoreOptions';

/**
 * The preview form. The store id is held in state so a refused preview keeps
 * it; the API key is left uncontrolled on purpose, so React's reset after the
 * action clears it and it is never held anywhere in the page.
 */
export function PreviewForm({
  action,
  children,
}: {
  action: (formData: FormData) => void | Promise<void>;
  /** The error banner for the last refused preview. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [storeId, setStoreId] = React.useState('');
  const keyRef = React.useRef<HTMLInputElement>(null);
  const refused = Boolean(children);
  React.useEffect(() => {
    if (refused) keyRef.current?.focus();
  }, [refused]);
  return (
    <ActionForm action={action} className="space-y-4">
      {children}
      <Field
        label="Lemon Squeezy API key"
        required
        hint="In Lemon Squeezy: Settings, API, then create a key in live mode. Rekey uses it for this preview only and does not keep it."
      >
        <input ref={keyRef} type="password" name="apiKey" required autoComplete="off" spellCheck={false} className={`${fieldInputCls} font-mono`} />
      </Field>
      <MoreOptions form="lemon-squeezy-import" summary="One store only" mustOpen={storeId !== ''}>
        <Field
          label="Only this store"
          hint="A store id from Lemon Squeezy. Leave empty to read every store the key can see. Use it when you sell from several stores, or when one import would be too large."
        >
          <input
            type="text"
            inputMode="numeric"
            name="storeId"
            pattern="[0-9]*"
            value={storeId}
            onChange={(e) => setStoreId(e.currentTarget.value)}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
      </MoreOptions>
      <SubmitButton pendingLabel="Reading Lemon Squeezy…">Preview the import</SubmitButton>
    </ActionForm>
  );
}
