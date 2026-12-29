import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Banner } from '@/components/Banner';
import { Card } from '@/components/Card';
import { ConfirmButton } from '@/components/ConfirmButton';
import { SubmitButton } from '@/components/SubmitButton';
import type { ReleaseDownloadAccess } from '@/lib/release-form';
import { setAccountAccess, setDownloadAccess } from './actions';

const GUIDE = 'https://github.com/rekey-dev/rekey/blob/main/docs/releases.md#who-gets-updates';

const secondaryButton =
  'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]';

function AccessRow({
  title,
  state,
  children,
  action,
}: {
  title: string;
  state: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-t border-[var(--color-border)] pt-3">
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-sm font-medium">
          {title} <span className="ml-1 text-xs font-normal text-[var(--color-muted-fg)]">{state}</span>
        </p>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">{children}</p>
      </div>
      {action}
    </div>
  );
}

/** Who may check for updates and download installers. Licence holders always may; the other two are the operator's choice. */
export function ReleaseDownloadAccessCard({
  applicationId,
  access,
  accountAccess,
}: {
  applicationId: string;
  access: ReleaseDownloadAccess;
  accountAccess: boolean;
}): React.JSX.Element {
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Who gets updates</h3>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          These settings apply to the update feed, the Tauri updater endpoint and download links. Choose the
          options that match how customers use your app. You can turn on more than one.{' '}
          <a href={GUIDE} target="_blank" rel="noreferrer" className="text-[var(--color-primary)] underline underline-offset-2">
            Compare the options
          </a>
          .
        </p>
      </div>

      <AccessRow title="Licence key holders" state="Always on">
        A customer who has activated a licence key on the computer. Use this when customers enter a key in your app.
        A release limited to a plan needs a licence from that plan.
      </AccessRow>

      <AccessRow
        title="Signed-in customers"
        state={accountAccess ? 'On' : 'Off'}
        action={
          <ActionForm action={setAccountAccess.bind(null, applicationId, !accountAccess)} className="inline">
            <SubmitButton pendingLabel="Saving…" className={secondaryButton}>
              {accountAccess ? 'Turn off' : 'Turn on'}
            </SubmitButton>
          </ActionForm>
        }
      >
        A customer signed in to your app with their account, without a licence key. Use this when your app has
        accounts and plans. A release limited to a plan is offered when what the customer&apos;s plan includes
        matches the release.
      </AccessRow>

      <AccessRow
        title="Anyone with your app"
        state={access === 'PUBLIC' ? 'On' : 'Off'}
        action={
          access === 'PUBLIC' ? (
            <ActionForm action={setDownloadAccess.bind(null, applicationId, 'LICENSE')} className="inline">
              <SubmitButton pendingLabel="Saving…" className={secondaryButton}>
                Turn off
              </SubmitButton>
            </ActionForm>
          ) : (
            <ActionForm action={setDownloadAccess.bind(null, applicationId, 'PUBLIC')} className="inline">
              <ConfirmButton
                title="Offer updates to anyone?"
                confirm="Anyone with your app's publishable key can then check for updates and download every release that is not limited to a plan. That key is inside every copy of your software, so treat this as making those installers public."
                confirmLabel="Turn on"
                pendingLabel="Saving…"
                variant="subtle"
                triggerClassName={secondaryButton}
              >
                Turn on
              </ConfirmButton>
            </ActionForm>
          )
        }
      >
        Every copy of your app, signed in or not. Use this for a free version, or so that security fixes reach every
        user. Releases limited to a plan are never offered this way.
      </AccessRow>

      {access === 'PUBLIC' && (
        <Banner tone="warning">
          Your installers are public. The publishable key is inside every copy of your software, so anyone who has it
          can download releases that are not limited to a plan.
        </Banner>
      )}
    </Card>
  );
}
