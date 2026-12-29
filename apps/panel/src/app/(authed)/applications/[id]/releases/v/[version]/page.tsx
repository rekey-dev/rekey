import * as React from 'react';
import { api, getApplication, PanelApiError, readErrorFlash } from '@/lib/api';
import { ApiErrorText } from '@/components/api-error';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { Breadcrumb } from '@/components/Breadcrumb';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { Card, SectionHeader } from '@/components/Card';
import Link from '@/components/Link';
import { Modal } from '@/components/Modal';
import { RecordHeader } from '@/components/RecordHeader';
import { SavedBanner } from '@/components/SavedBanner';
import { DEFAULT_CHANNEL, RELEASE_FORM_ERR, formatFileSize } from '@/lib/release-form';
import type { ReleaseOverview } from '@/lib/release-overview';
import { publishedMessage, rolloutLabel } from '@/lib/release-rollout';
import { savedStateKey } from '@/lib/saved-state-key';
import { VERSION_STATUS, channelParam, nextPatchVersion, takesNewFiles, versionApiPath, versionHref, type ReleaseVersion } from '@/lib/release-versions';
import {
  addUploadedFile,
  attachSignature,
  explainNoAnswer,
  linkHostedFile,
  saveVersionAdvanced,
  saveVersionNotes,
  startReleaseUpload,
  type VersionTarget,
} from '../../actions';
import { AddFiles } from './AddFiles';
import { FileRows, FilesTable } from './FilesTable';
import { HostedFileForm } from './HostedFileForm';
import { RefreshWhilePending } from './RefreshWhilePending';
import { VersionActions, WithdrawVersion } from './VersionActions';
import { VersionAdvancedForm, VersionNotesForm } from './VersionForms';

function str(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Flags a refusal carries to say which dialog it belongs in. Without one it shows at the top of the page. */
const DIALOG_FLAGS = ['linkFile', 'signature', 'publish', 'rollout', 'advanced'] as const;

async function readVersion(applicationId: string, target: VersionTarget): Promise<ReleaseVersion | null> {
  try {
    return await api<ReleaseVersion>({
      method: 'GET',
      path: versionApiPath(applicationId, target.version, target.channel),
      // A version nobody has registered yet is the page that starts it, not a 404.
      interruptOnAccessError: false,
    });
  } catch (err) {
    if (err instanceof PanelApiError && err.code === 'RELEASE_VERSION_NOT_FOUND') return null;
    throw err;
  }
}

function savedMessage(sp: Record<string, string | string[] | undefined>, version: string): { params: string[]; message: string } | null {
  const share = Number(str(sp.published) ?? str(sp.rolledOut));
  if (str(sp.published)) return { params: ['published'], message: publishedMessage(version, share) };
  if (str(sp.rolledOut)) return { params: ['rolledOut'], message: `${version} is offered to ${rolloutLabel(share) ?? 'everyone'}.` };
  if (sp.withdrawn === '1') {
    return {
      params: ['withdrawn'],
      message: `${version} withdrawn. Nobody is offered it or can get a new download link. For up to five minutes, a link already handed out still works and a cached update check can still offer it.`,
    };
  }
  if (sp.drafted === '1') return { params: ['drafted'], message: `${version} is a draft again.` };
  if (sp.added === '1') return { params: ['added'], message: 'File added as a draft.' };
  if (sp.fileDeleted === '1') return { params: ['fileDeleted'], message: 'File removed.' };
  if (str(sp.signed)) return { params: ['signed'], message: sp.signed === 'removed' ? 'Signature removed.' : 'Signature saved.' };
  if (str(sp.saved)) return { params: ['saved'], message: sp.saved === 'advanced' ? 'Saved for every file of this version.' : 'Notes saved for every file of this version.' };
  return null;
}

export default async function ReleaseVersionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; version: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, version: rawVersion } = await params;
  const sp = await searchParams;
  const target: VersionTarget = { version: decodeURIComponent(rawVersion), channel: channelParam(sp.channel) };
  const app = await getApplication(id);
  if (!app.billingConfig.enabled) return <BillingDisabledState applicationId={id} />;

  const appPath = `/api/v1/tenant/applications/${encodeURIComponent(id)}`;
  const [version, overview] = await Promise.all([
    readVersion(id, target),
    api<ReleaseOverview>({ method: 'GET', path: `${appPath}/release-overview` }),
  ]);

  const error = str(sp.error);
  const { detail, fix } = await readErrorFlash(error);
  const dialog = DIALOG_FLAGS.find((flag) => str(sp[flag]) !== undefined);
  const banner = (fallback: string): React.ReactNode =>
    error && (
      <Banner tone="error">
        <ApiErrorText code={error} detail={detail} fix={fix} map={RELEASE_FORM_ERR} fallback={fallback} />
      </Banner>
    );
  const saved = savedMessage(sp, target.version);
  const files = version?.files ?? [];
  const listHref = `/applications/${id}/releases`;
  const setupHref = `/applications/${id}/release-setup`;
  const status = version ? VERSION_STATUS[version.status] : null;
  const takesFiles = takesNewFiles(version);
  const nextVersion = nextPatchVersion(target.version);
  const signatureFlash = { releaseId: dialog === 'signature' ? str(sp.signature) : undefined, banner: banner('The signature could not be saved.') };
  const fileRows = { applicationId: id, target, files, showStatus: version?.status === 'MIXED', signatureFlash };

  return (
    <div className="space-y-5">
      {saved && <SavedBanner params={saved.params} message={saved.message} />}
      {error && !dialog && banner('That did not work.')}
      {files.some((f) => f.upload?.status === 'PENDING') && <RefreshWhilePending />}

      <Breadcrumb items={[{ label: 'Versions', href: listHref }, { label: target.version }]} />
      <RecordHeader
        title={
          <>
            <span className="font-mono">{target.version}</span>
            {status ? <Badge tone={status.tone}>{status.label}</Badge> : <Badge>New</Badge>}
          </>
        }
        meta={
          <>
            {target.channel === DEFAULT_CHANNEL ? 'Latest channel' : `${target.channel} channel`}
            {version && version.status !== 'DRAFT' && version.status !== 'WITHDRAWN' && ` · ${rolloutLabel(version.rolloutPercentage) ?? 'Everyone'}`}
            {version && ` · ${formatFileSize(version.totalSize)}`}
          </>
        }
        action={
          version && (
            <VersionActions
              applicationId={id}
              target={target}
              version={version}
              newest={overview.newest}
              publishError={dialog === 'publish' && banner('It could not be published.')}
              rolloutError={dialog === 'rollout' && banner('The rollout could not be changed.')}
            />
          )
        }
      />

      {!version && (
        <Banner tone="info">Nothing is saved until you add a file.</Banner>
      )}

      <section className="space-y-3">
        <SectionHeader
          title="Files"
          count={files.length > 0 ? `(${files.length})` : undefined}
          description="One installer per platform and type. Customers get the one that fits their computer."
          action={
            takesFiles && (
              <Modal
                modalKey="linkFile"
                size="lg"
                title="Link a hosted file"
                description="Add an installer that is already online, such as on your own download server."
                trigger="Link a hosted file"
                triggerClassName="text-sm text-[var(--color-primary)] underline underline-offset-2"
              >
                <HostedFileForm
                  key={savedStateKey(files.map((f) => f.id))}
                  action={linkHostedFile.bind(null, id, target)}
                  target={target}
                  notes={version?.notes ?? null}
                  error={dialog === 'linkFile' ? error : undefined}
                >
                  {dialog === 'linkFile' && banner('The file could not be added.')}
                </HostedFileForm>
              </Modal>
            )
          }
        />
        {takesFiles ? (
          <AddFiles
            target={target}
            notes={version?.notes ?? null}
            uploads={overview.storage.uploads === null ? null : { maxFileBytes: overview.storage.maxFileBytes }}
            existing={files.filter((f) => f.publishedAt === null).map((f) => ({ id: f.id, fileName: f.fileName }))}
            start={startReleaseUpload.bind(null, id)}
            add={addUploadedFile.bind(null, id)}
            attach={attachSignature.bind(null, id)}
            explainNoAnswer={explainNoAnswer.bind(null, id)}
            setupHref={setupHref}
            rows={<FileRows {...fileRows} />}
            fileCount={files.length}
          />
        ) : (
          <>
            <FilesTable {...fileRows} />
            <div className="text-sm text-[var(--color-muted-fg)]">
              Published versions can&apos;t take new files.{' '}
              <WithdrawVersion applicationId={id} target={target} version={target.version} triggerClassName="text-[var(--color-primary)] underline underline-offset-2" label="Withdraw" />{' '}
              to add more, or{' '}
              <Link href={versionHref(id, nextVersion, target.channel)} className="text-[var(--color-primary)] underline underline-offset-2">
                start <span className="font-mono">{nextVersion}</span>
              </Link>
              .
            </div>
          </>
        )}
      </section>

      {version && (
        <>
          <Card className="space-y-3">
            <div>
              <h3 className="text-sm font-medium">Notes</h3>
              <p className="mt-1 text-sm text-[var(--color-muted-fg)]">They apply to every file of this version.</p>
            </div>
            <VersionNotesForm
              key={savedStateKey({ notes: version.notes, releaseDate: version.releaseDate })}
              action={saveVersionNotes.bind(null, id, target, version.releaseDate)}
              notes={version.notes}
              releaseDate={version.releaseDate}
            />
          </Card>
          <VersionAdvancedForm
            key={savedStateKey({ minimumVersion: version.minimumVersion, entitlementKey: version.entitlementKey })}
            action={saveVersionAdvanced.bind(null, id, target)}
            minimumVersion={version.minimumVersion}
            entitlementKey={version.entitlementKey}
            open={dialog === 'advanced' || version.minimumVersion !== null || version.entitlementKey !== null}
          >
            {dialog === 'advanced' && banner('It could not be saved.')}
          </VersionAdvancedForm>
        </>
      )}
    </div>
  );
}
