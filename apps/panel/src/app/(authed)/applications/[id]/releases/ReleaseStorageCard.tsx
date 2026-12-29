import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { ApiErrorText } from '@/components/api-error';
import { Banner } from '@/components/Banner';
import { Card } from '@/components/Card';
import { Modal } from '@/components/Modal';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { formatDateTime } from '@/lib/date';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import { STORAGE_FORM_ERR, formatFileSize, type ReleaseStorage } from '@/lib/release-form';
import { storageLimitGib, storageNotice, storageUsage, type ReleaseOverview } from '@/lib/release-overview';
import { uploadCheckNotice, type UploadCheck } from '@/lib/release-upload-check';
import { checkReleaseStorage, removeReleaseStorage, saveReleaseStorage, saveStorageLimit } from './actions';
import { ReleaseStorageForm } from './ReleaseStorageForm';
import { UploadCorsRule } from './UploadCorsRule';

const secondaryButton =
  'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]';

/**
 * Download storage. Write-only: the API never returns the keys, so this shows
 * that they are set and when, and a save always replaces both.
 */
export function ReleaseStorageCard({
  applicationId,
  storage,
  uploads,
  uploadCheck,
  error,
  limit,
}: {
  applicationId: string;
  storage: ReleaseStorage | null;
  uploads: ReleaseOverview['storage'];
  /** What the last check of the storage found. */
  uploadCheck: UploadCheck | null;
  error: { code: string | undefined; detail: string | undefined; fix: string | undefined };
  /** Present for a workspace owner or admin, who may set this product's limit. `error` is the last refused save. */
  limit?: { error: string | undefined; detail: string | undefined; fix: string | undefined };
}): React.JSX.Element {
  const usage = storageUsage(uploads);
  const notice = storageNotice(uploads);
  const checked = uploadCheck && uploadCheckNotice(uploadCheck);
  const managed = uploads.applicationLimitBytes !== null;
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Where installers are stored</h3>
        <p className="mt-1 text-sm">
          {uploads.uploads === 'OWN'
            ? uploads.uploadProven
              ? 'An installer uploaded from this page goes to your own bucket, below.'
              : 'An installer uploaded from this page would go to your own bucket, below, but no upload has gone through with its key yet. If the key can only read, give each installer\'s address instead; if it can also write and delete, choose "Upload it here" when you add a release.'
            : uploads.uploads === 'MANAGED'
              ? 'An installer uploaded from this page goes to the storage this Rekey deployment provides. Customers get a download link that works for five minutes.'
              : 'This Rekey deployment has no storage for installers. Host each file yourself and give its address, or add your own bucket below to upload from this page.'}
        </p>
        {uploads.uploads !== null && (
          <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
            {usage ? `${usage}. ` : ''}
            {usage && typeof uploads.workspaceLimitBytes === 'number' && typeof uploads.workspaceRemainingBytes === 'number'
              ? `The workspace has ${formatFileSize(uploads.workspaceRemainingBytes)} left of ${formatFileSize(uploads.workspaceLimitBytes)}, shared by every product. `
              : ''}
            The largest single file is {formatFileSize(uploads.maxFileBytes)}.
          </p>
        )}
        {notice && (
          <Banner tone={notice.tone} className="mt-2">
            {notice.text}
          </Banner>
        )}
        {uploads.uploads !== null && (
          <div className="mt-3 space-y-2">
            {checked && <Banner tone={checked.tone}>{checked.text}</Banner>}
            <ActionForm action={checkReleaseStorage.bind(null, applicationId)}>
              <SubmitButton pendingLabel="Checking…" className={secondaryButton}>
                Check uploads
              </SubmitButton>
            </ActionForm>
            <p className="text-xs text-[var(--color-muted-fg)]">
              Asks the storage whether it accepts uploads from this panel, and adds the missing rule when it can. The
              saved key is used, so you do not enter it again.
            </p>
          </div>
        )}
        {uploads.uploads === 'OWN' && (
          <div className="mt-2">
            <UploadCorsRule open={uploadCheck?.uploadCors === 'refused'} />
          </div>
        )}
      </div>
      {managed && (
        <div>
          <h4 className="text-sm font-medium">This product&apos;s limit</h4>
          <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
            {uploads.ownLimitBytes === null
              ? `No limit of its own: it may hold up to ${formatFileSize(uploads.maxApplicationBytes ?? 0)}, which whoever runs this Rekey deployment sets for every product.`
              : uploads.applicationLimitSource === 'APPLICATION'
                ? `Set to ${formatFileSize(uploads.ownLimitBytes)}, so this product cannot use up the storage the workspace's other products share.`
                : `Set to ${formatFileSize(uploads.ownLimitBytes)}, but no product may hold more than ${formatFileSize(uploads.maxApplicationBytes ?? 0)} on this Rekey deployment, so that applies.`}{' '}
            {limit ? 'Lowering it deletes nothing: uploads are refused until the product holds less.' : 'A workspace owner or admin can change it.'}
          </p>
          {limit && (
            <div className="mt-2">
              <Modal
                modalKey="storageLimit"
                title="Limit this product's storage"
                description="The most this product may hold in the storage this Rekey deployment provides. Leave it empty for no limit of its own."
                trigger={uploads.ownLimitBytes === null ? 'Set a limit' : 'Change the limit'}
                triggerClassName={secondaryButton}
              >
                <ActionForm action={saveStorageLimit.bind(null, applicationId)}>
                  <div className="space-y-4">
                    {limit.error && (
                      <Banner tone="error">
                        <ApiErrorText
                          code={limit.error}
                          detail={limit.detail}
                          fix={limit.fix}
                          map={{
                            limitGib: 'Give the limit as a number of GiB, such as 5 or 0.5, at least one byte, or leave it empty.',
                            TENANT_ROLE_INSUFFICIENT: 'Only workspace owners and admins can set a product\'s storage limit.',
                          }}
                          fallback="The limit could not be saved."
                        />
                      </Banner>
                    )}
                    <Field label="Limit in GiB" hint={`Nothing is deleted if this is below the ${formatFileSize(uploads.usedBytes)} the product holds now.`}>
                      <input
                        type="number"
                        name="limitGib"
                        min={0}
                        step="any"
                        inputMode="decimal"
                        defaultValue={uploads.ownLimitBytes === null ? '' : storageLimitGib(uploads.ownLimitBytes)}
                        className={`${fieldInputCls} font-mono`}
                      />
                    </Field>
                    <SubmitButton pendingLabel="Saving…">Save limit</SubmitButton>
                  </div>
                </ActionForm>
              </Modal>
            </div>
          )}
        </div>
      )}
      <div>
        <h4 className="text-sm font-medium">Your own bucket</h4>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          Only needed if your installers sit in a private bucket of yours. If the download address opens in a browser,
          skip this. With a read-only key here, each customer gets a download link that works for five minutes; a key
          that can also write lets you upload from this page into that bucket.
        </p>
      </div>
      {storage ? (
        <p className="text-sm">
          Credentials are set for <span className="font-mono">{storage.host}</span> ({storage.region}), saved{' '}
          {formatDateTime(storage.updatedAt)} UTC. They are never shown again.
        </p>
      ) : (
        <p className="text-sm text-[var(--color-muted-fg)]">No credentials set.</p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Modal
          modalKey="storage"
          title={storage ? 'Replace storage credentials' : 'Add storage credentials'}
          description="An access key that can read your release bucket and nothing else. It is stored encrypted and cannot be read back, here or anywhere."
          trigger={storage ? 'Replace credentials' : 'Add credentials'}
          triggerClassName={secondaryButton}
        >
          <ReleaseStorageForm
            key={storage?.updatedAt ?? 'none'}
            action={saveReleaseStorage.bind(null, applicationId)}
            stored={storage}
            error={error.code}
          >
            {error.code && (
              <Banner tone="error">
                <ApiErrorText
                  code={error.code}
                  detail={error.detail}
                  fix={error.fix}
                  map={STORAGE_FORM_ERR}
                  fallback="The credentials could not be saved."
                />
              </Banner>
            )}
          </ReleaseStorageForm>
        </Modal>
        {storage && (
          <ActionForm action={removeReleaseStorage.bind(null, applicationId)} className="inline">
            <TypedConfirmButton
              expected={storage.host}
              title="Remove storage credentials?"
              description="Downloads go straight to each release's download address from now on. If the bucket is private, customers' updates will fail until you add credentials again."
              triggerLabel="Remove"
              confirmLabel="Remove credentials"
              pendingLabel="Removing…"
            />
          </ActionForm>
        )}
      </div>
    </Card>
  );
}
