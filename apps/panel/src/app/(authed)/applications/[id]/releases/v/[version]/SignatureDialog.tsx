'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { Modal } from '@/components/Modal';
import { SubmitButton } from '@/components/SubmitButton';
import { MAX_SIGNATURE_LENGTH } from '@/lib/release-file-detect';

/**
 * Set, replace or clear one file's detached signature. The text can be pasted
 * or read from a `.sig` / `.asc` file. Controlled, so a refused save keeps it.
 */
export function SignatureDialog({
  releaseId,
  fileName,
  stored,
  action,
  triggerClassName,
  children,
}: {
  releaseId: string;
  fileName: string;
  stored: string | null;
  action: (formData: FormData) => void | Promise<void>;
  triggerClassName: string;
  /** The error banner for the last refused save. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [signature, setSignature] = React.useState(stored ?? '');
  return (
    <Modal
      modalKey="signature"
      modalValue={releaseId}
      title={stored ? 'Replace signature' : 'Add signature'}
      description={`The detached signature your app checks before it installs ${fileName}. Leave it empty to remove it.`}
      trigger={stored ? 'Replace signature' : 'Add signature'}
      triggerClassName={triggerClassName}
    >
      <ActionForm action={action} className="space-y-4">
        {children}
        <Field label="Signature file" hint="A .sig or .asc file. Its text is read into the box below.">
          <input
            type="file"
            accept=".sig,.asc,text/plain"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              if (file) void file.text().then((text) => setSignature(text.trim()));
            }}
            className={`${fieldInputCls} file:mr-3 file:rounded file:border-0 file:bg-[var(--color-surface-muted)] file:px-2 file:py-1 file:text-xs`}
          />
        </Field>
        <Field label="Signature">
          <textarea
            name="signature"
            rows={5}
            maxLength={MAX_SIGNATURE_LENGTH}
            value={signature}
            onChange={(e) => setSignature(e.currentTarget.value)}
            className={`${fieldInputCls} font-mono text-xs`}
          />
        </Field>
        <SubmitButton pendingLabel="Saving…">Save signature</SubmitButton>
      </ActionForm>
    </Modal>
  );
}
