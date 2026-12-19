'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';

/**
 * The storage credentials form. A client component so a refused save keeps the
 * bucket address and region; the two keys are left uncontrolled, so React
 * empties them after every submit and they are never written back to the page.
 */
export function ReleaseStorageForm({
  action,
  stored,
  error,
  children,
}: {
  action: (formData: FormData) => void | Promise<void>;
  stored: { host: string; region: string } | null;
  /** The code of the last refusal; its field is focused. */
  error: string | undefined;
  /** The error banner for the last refused save. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [host, setHost] = React.useState(stored?.host ?? '');
  const [region, setRegion] = React.useState(stored?.region ?? '');
  const fields = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!error) return;
    const named = fields.current?.querySelector<HTMLElement>(`[name="${error}"]`);
    (named ?? fields.current?.querySelector<HTMLElement>('input'))?.focus();
  }, [error]);

  return (
    <ActionForm action={action}>
      <div ref={fields} className="space-y-4">
        {children}
        <Field
          label="Bucket address"
          required
          hint="The host your download addresses start with, such as my-bucket.s3.eu-west-1.amazonaws.com. Only downloads on this host use the key."
        >
          <input
            type="text"
            name="host"
            required
            value={host}
            onChange={(e) => setHost(e.currentTarget.value)}
            maxLength={253}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <Field label="Region" required hint="Where the bucket is, such as eu-west-1. For Cloudflare R2, enter auto.">
          <input
            type="text"
            name="region"
            required
            value={region}
            onChange={(e) => setRegion(e.currentTarget.value)}
            maxLength={64}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <Field label="Access key ID" required>
          <input type="text" name="accessKeyId" required autoComplete="off" maxLength={256} className={`${fieldInputCls} font-mono`} />
        </Field>
        <Field label="Secret access key" required hint="The page never keeps it. If a save is refused, type it again.">
          <input
            type="password"
            name="secretAccessKey"
            required
            autoComplete="new-password"
            maxLength={256}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <SubmitButton pendingLabel="Saving…">Save credentials</SubmitButton>
      </div>
    </ActionForm>
  );
}
