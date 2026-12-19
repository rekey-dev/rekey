import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Banner } from '@/components/Banner';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Modal } from '@/components/Modal';
import { MoreOptions } from '@/components/MoreOptions';
import { SubmitButton } from '@/components/SubmitButton';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { systemLabel } from '@/lib/release-form';
import type { ReleaseOverview } from '@/lib/release-overview';
import { rolloutStanding } from '@/lib/release-rollout';
import { SIGNATURE_CHECK, publishGaps, publishPlan, type ReleaseVersion } from '@/lib/release-versions';
import { changeRollout, deleteVersion, draftVersion, publishVersion, withdrawVersion, type VersionTarget } from '../../actions';
import { RolloutFields } from './RolloutFields';

/** A first publish starts small, so a bad build reaches few installs. */
const FIRST_ROLLOUT = 10;

const menuButton = 'text-sm hover:underline';

/** The files a publish moves, what it leaves out, and what to check first. */
function PublishSummary({ files, includeWithdrawn }: { files: ReleaseVersion['files']; includeWithdrawn: boolean }): React.JSX.Element {
  const { included, withdrawn, missingPlatforms } = publishPlan(files, includeWithdrawn);
  const { warnings } = publishGaps(included);
  return (
    <div className="space-y-5">
      <Table>
        <THead>
          <TR>
            <TH>Platform</TH>
            <TH>File</TH>
            <TH>Signature</TH>
          </TR>
        </THead>
        <TBody>
          {included.map((f) => (
            <TR key={f.id}>
              <TD className="whitespace-nowrap py-2">{systemLabel(f.platform, f.arch)}</TD>
              <TD mono className="max-w-[16rem] truncate py-2" title={f.fileName}>
                {f.fileName}
              </TD>
              <TD muted={f.signature === null} className="py-2 text-xs">
                {f.signatureCheck ? SIGNATURE_CHECK[f.signatureCheck.status].label : f.signature ? 'Yes' : 'No'}
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
      {(missingPlatforms.length > 0 || withdrawn.length > 0) && (
        <div className="space-y-1 text-sm text-[var(--color-muted-fg)]">
          {missingPlatforms.length > 0 && <p>Not included: {missingPlatforms.join(', ')}.</p>}
          {withdrawn.length > 0 && (
            <p>
              Not included (withdrawn): <span className="font-mono text-xs">{withdrawn.map((f) => f.fileName).join(', ')}</span>
            </p>
          )}
        </div>
      )}
      {warnings.length > 0 && (
        <Banner tone="warning">
          <p className="font-medium">{warnings.length === 1 ? '1 thing to check' : `${warnings.length} things to check`}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {warnings.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </Banner>
      )}
    </div>
  );
}

/** Shown while the "publish the withdrawn files again" box is ticked, and hidden while it is not. Pure CSS, as this dialog renders on the server. */
const WHEN_TICKED = 'hidden group-has-[[name=includeWithdrawn]:checked]:block';
const WHEN_UNTICKED = 'group-has-[[name=includeWithdrawn]:checked]:hidden';

function ReviewAndPublish({
  applicationId,
  target,
  version,
  includeWithdrawn,
  error,
}: {
  applicationId: string;
  target: VersionTarget;
  version: ReleaseVersion;
  includeWithdrawn: boolean;
  error: React.ReactNode;
}): React.JSX.Element {
  const offerWithdrawn = !includeWithdrawn && version.files.some((f) => f.status === 'WITHDRAWN');
  const { blocking } = publishGaps(publishPlan(version.files, includeWithdrawn).included);
  return (
    <Modal
      modalKey="publish"
      size="lg"
      title={`Publish ${version.version}`}
      description="Check what customers will get, then choose who gets it first."
      trigger={includeWithdrawn ? 'Publish again' : 'Review and publish'}
    >
      <ActionForm action={publishVersion.bind(null, applicationId, target, includeWithdrawn)} className="group space-y-5">
        {error}
        {offerWithdrawn ? (
          <>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="includeWithdrawn" />
              Also publish the withdrawn files again
            </label>
            <div className={WHEN_UNTICKED}>
              <PublishSummary files={version.files} includeWithdrawn={false} />
            </div>
            <div className={WHEN_TICKED}>
              <PublishSummary files={version.files} includeWithdrawn />
            </div>
          </>
        ) : (
          <PublishSummary files={version.files} includeWithdrawn={includeWithdrawn} />
        )}
        {blocking.map((text) => (
          <Banner key={text} tone="error">
            {text}
          </Banner>
        ))}
        <div>
          <h3 className="text-sm font-medium">Release notes</h3>
          {version.notes ? (
            <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--color-surface-muted)] p-3 text-sm">{version.notes}</p>
          ) : (
            <p className="mt-1 text-sm text-[var(--color-muted-fg)]">No notes. Customers see none before they update.</p>
          )}
        </div>
        <RolloutFields initial={version.publishedAt === null ? FIRST_ROLLOUT : version.rolloutPercentage} publish disabled={blocking.length > 0} />
      </ActionForm>
    </Modal>
  );
}

function ChangeRollout({
  applicationId,
  target,
  version,
  newest,
  error,
}: {
  applicationId: string;
  target: VersionTarget;
  version: ReleaseVersion;
  newest: ReleaseOverview['newest'];
  error: React.ReactNode;
}): React.JSX.Element {
  const notes = new Set(
    version.platforms
      .map((platform) => rolloutStanding(version, newest.find((n) => n.channel === version.channel && n.platform === platform)).warning)
      .filter((w): w is string => w !== null),
  );
  return (
    <Modal modalKey="rollout" title={`Change rollout of ${version.version}`} description="Lowering it stops new offers. An install that already updated keeps this version." trigger="Change rollout">
      <ActionForm action={changeRollout.bind(null, applicationId, target)} className="space-y-4">
        {error}
        {[...notes].map((text) => (
          <Banner key={text} tone="warning">
            {text}
          </Banner>
        ))}
        <RolloutFields initial={version.rolloutPercentage} publish={false} />
      </ActionForm>
    </Modal>
  );
}

/** Stops offering every published file of the version, after a confirmation. */
export function WithdrawVersion({
  applicationId,
  target,
  version,
  label = 'Withdraw version',
  triggerClassName,
}: {
  applicationId: string;
  target: VersionTarget;
  version: string;
  label?: string;
  triggerClassName?: string;
}): React.JSX.Element {
  return (
    <ActionForm action={withdrawVersion.bind(null, applicationId, target)} className="inline">
      <ConfirmButton
        title={`Withdraw ${version}?`}
        confirm={`Stop offering ${version}? Customers who already updated keep it. You can add files and publish it again afterwards.`}
        confirmLabel="Withdraw"
        pendingLabel="Withdrawing…"
        {...(triggerClassName !== undefined && { triggerClassName })}
      >
        {label}
      </ConfirmButton>
    </ActionForm>
  );
}

/** One primary action for the version's status; the rarer ones fold under More options. */
export function VersionActions({
  applicationId,
  target,
  version,
  newest,
  publishError,
  rolloutError,
}: {
  applicationId: string;
  target: VersionTarget;
  version: ReleaseVersion;
  newest: ReleaseOverview['newest'];
  publishError: React.ReactNode;
  rolloutError: React.ReactNode;
}): React.JSX.Element {
  const { status } = version;
  const hasDraft = version.files.some((f) => f.status === 'DRAFT');
  const live = version.files.some((f) => f.status === 'PUBLISHED');
  return (
    <div className="flex flex-wrap items-start justify-end gap-2">
      {status === 'DRAFT' || (status === 'MIXED' && hasDraft) ? (
        <ReviewAndPublish applicationId={applicationId} target={target} version={version} includeWithdrawn={false} error={publishError} />
      ) : status === 'WITHDRAWN' ? (
        <ReviewAndPublish applicationId={applicationId} target={target} version={version} includeWithdrawn error={publishError} />
      ) : (
        <ChangeRollout applicationId={applicationId} target={target} version={version} newest={newest} error={rolloutError} />
      )}
      <MoreOptions form="release-version-actions">
        {live && <WithdrawVersion applicationId={applicationId} target={target} version={version.version} triggerClassName={menuButton} />}
        {status === 'WITHDRAWN' && (
          <ActionForm action={draftVersion.bind(null, applicationId, target)}>
            <SubmitButton pendingLabel="Saving…" className={menuButton}>
              Back to draft
            </SubmitButton>
          </ActionForm>
        )}
        <ActionForm action={deleteVersion.bind(null, applicationId, target)}>
          <TypedConfirmButton
            expected={version.version}
            title={`Delete version ${version.version}?`}
            description="Every file of this version stops being offered at once and is deleted. Files uploaded here are removed from storage; files you host yourself are not touched."
            triggerLabel="Delete version"
            confirmLabel="Delete version"
            pendingLabel="Deleting…"
          />
        </ActionForm>
      </MoreOptions>
    </div>
  );
}
