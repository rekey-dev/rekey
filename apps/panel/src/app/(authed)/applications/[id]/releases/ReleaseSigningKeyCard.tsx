import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Card } from '@/components/Card';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import type { ReleaseSigningKey } from '@/lib/release-form';
import { removeSigningKey, saveSigningKey } from './actions';

const secondaryButton =
  'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]';

/** The public key every file must be signed with before it is published. Set only here, from a signed-in session. */
export function ReleaseSigningKeyCard({
  applicationId,
  signingKey,
}: {
  applicationId: string;
  signingKey: ReleaseSigningKey | null;
}): React.JSX.Element {
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Signing key</h3>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          With your minisign public key here (Tauri&apos;s updater key), Rekey publishes a file only when its signature
          checks out against it, so a leaked CI token cannot ship a build with a broken or forged signature. Files must
          be uploaded through Rekey: a file you host yourself cannot be checked.
        </p>
      </div>
      {signingKey && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-[var(--color-muted-fg)]">Key id</dt>
          <dd className="font-mono text-xs">{signingKey.keyId}</dd>
          <dt className="text-[var(--color-muted-fg)]">Public key</dt>
          <dd className="truncate font-mono text-xs" title={signingKey.publicKey}>
            {signingKey.publicKey}
          </dd>
        </dl>
      )}
      <ActionForm action={saveSigningKey.bind(null, applicationId)} className="space-y-3">
        <Field
          label={signingKey ? 'Replace with' : 'Public key'}
          hint="The RW… line of the .pub file, the whole file, or the pubkey value from tauri.conf.json."
        >
          <textarea name="publicKey" rows={2} required maxLength={4096} className={`${fieldInputCls} font-mono text-xs`} />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton pendingLabel="Saving…">{signingKey ? 'Replace key' : 'Save key'}</SubmitButton>
        </div>
      </ActionForm>
      {signingKey && (
        <ActionForm action={removeSigningKey.bind(null, applicationId)} className="inline">
          <ConfirmButton
            title="Remove the signing key?"
            confirm="Rekey stops checking signatures, so any file can be published with any signature, or none."
            confirmLabel="Remove key"
            pendingLabel="Removing…"
            variant="subtle"
            triggerClassName={secondaryButton}
          >
            Remove key
          </ConfirmButton>
        </ActionForm>
      )}
    </Card>
  );
}
