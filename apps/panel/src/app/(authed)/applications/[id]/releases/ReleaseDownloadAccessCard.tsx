import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Banner } from '@/components/Banner';
import { Card } from '@/components/Card';
import { ConfirmButton } from '@/components/ConfirmButton';
import { SubmitButton } from '@/components/SubmitButton';
import type { ReleaseDownloadAccess } from '@/lib/release-form';
import { setDownloadAccess } from './actions';

const secondaryButton =
  'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]';

/** Who may ask for a download link with the publishable key alone. */
export function ReleaseDownloadAccessCard({
  applicationId,
  access,
}: {
  applicationId: string;
  access: ReleaseDownloadAccess;
}): React.JSX.Element {
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Who can download</h3>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          This is for software that asks Rekey for a download link itself. Updates through electron-updater and
          downloads from a customer&apos;s account always need a valid licence.
        </p>
      </div>
      {access === 'PUBLIC' ? (
        <>
          <Banner tone="warning">
            Anyone can download your installers. The publishable key is inside every copy of your software, so anyone
            who has it can ask for a download link, with no licence. Releases limited to a plan still need a licence
            for that plan.
          </Banner>
          <ActionForm action={setDownloadAccess.bind(null, applicationId, 'LICENSE')} className="inline">
            <SubmitButton pendingLabel="Saving…" className={secondaryButton}>
              Require a licence
            </SubmitButton>
          </ActionForm>
        </>
      ) : (
        <>
          <p className="text-sm">
            Only customers with a valid licence, on a computer where they have activated it, get a download link.
          </p>
          <ActionForm action={setDownloadAccess.bind(null, applicationId, 'PUBLIC')} className="inline">
            <ConfirmButton
              title="Let anyone download?"
              confirm="Anyone with your app's publishable key can then download every release that is not limited to a plan. That key is inside every copy of your software, so treat this as making your installers public."
              confirmLabel="Let anyone download"
              pendingLabel="Saving…"
              variant="subtle"
              triggerClassName={secondaryButton}
            >
              Let anyone download
            </ConfirmButton>
          </ActionForm>
        </>
      )}
    </Card>
  );
}
