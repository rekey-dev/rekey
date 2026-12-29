import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Badge } from '@/components/Badge';
import { ConfirmButton } from '@/components/ConfirmButton';
import { Table, TBody, TR, TD } from '@/components/Table';
import { STATUS_LABEL, formatFileSize, systemLabel, type ReleaseRow } from '@/lib/release-form';
import { SIGNATURE_CHECK } from '@/lib/release-versions';
import { deleteFile, saveSignature, type VersionTarget } from '../../actions';
import { FilesHead } from './FilesHead';
import { SignatureDialog } from './SignatureDialog';

const linkButton =
  'inline-block py-1.5 cursor-pointer rounded text-xs text-[var(--color-primary)] underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]';

function CheckState({ file }: { file: ReleaseRow }): React.JSX.Element {
  if (file.upload === null) return <Badge title="Rekey does not read files you host, so it has no checksum of its own to compare.">Hosted by you</Badge>;
  if (file.upload.status === 'VERIFIED') return <Badge tone="success">Checked</Badge>;
  if (file.upload.status === 'PENDING') return <Badge tone="info">Checking</Badge>;
  return (
    <span>
      <Badge tone="danger" title={file.upload.failure ?? undefined}>
        Failed check
      </Badge>
      <span className="mt-0.5 block text-xs text-[var(--color-muted-fg)]">Not the file that was chosen. Remove it and add it again.</span>
    </span>
  );
}

function SignatureState({ file, othersSigned }: { file: ReleaseRow; othersSigned: boolean }): React.JSX.Element {
  const { signature, signatureCheck } = file;
  if (signatureCheck) {
    if (file.upload === null && signatureCheck.status === 'unverifiable') {
      return (
        <Badge tone="success" title={signatureCheck.reason}>
          Signed with your key
        </Badge>
      );
    }
    const { label, tone } = SIGNATURE_CHECK[signatureCheck.status];
    return (
      <Badge tone={tone} title={signatureCheck.reason}>
        {label}
      </Badge>
    );
  }
  if (signature !== null) return <>{signature.includes('BEGIN PGP SIGNATURE') ? 'Signed (.asc)' : 'Signed (.sig)'}</>;
  if (othersSigned) return <Badge tone="warning" title="Other files of this version are signed. If your app checks signatures, this one will fail to install.">Unsigned</Badge>;
  return <span className="text-[var(--color-muted-fg)]">No signature</span>;
}

type RowsProps = {
  applicationId: string;
  target: VersionTarget;
  files: readonly ReleaseRow[];
  /** Show each file's own status, for a version whose files differ. */
  showStatus: boolean;
  /** The file whose signature save was refused, and the banner to show in its dialog. */
  signatureFlash: { releaseId: string | undefined; banner: React.ReactNode };
};

/** One row per file of a version, with what can still be done to each. */
export function FileRows({ applicationId, target, files, showStatus, signatureFlash }: RowsProps): React.JSX.Element {
  const anySigned = files.some((f) => f.signature !== null);
  return (
    <>
      {files.map((f) => {
        const name = f.fileName;
        return (
          <TR key={f.id} hover>
            <TD>
              {systemLabel(f.platform, f.arch)}
              <span className="block font-mono text-xs text-[var(--color-muted-fg)]">{f.format}</span>
            </TD>
            <TD className="max-w-[16rem]">
              <span className="block truncate font-mono text-xs" title={name}>
                {name}
              </span>
              {showStatus && <span className="text-xs text-[var(--color-muted-fg)]">{STATUS_LABEL[f.status]}</span>}
            </TD>
            <TD align="right" mono className="whitespace-nowrap">{formatFileSize(f.size)}</TD>
            <TD>
              <CheckState file={f} />
            </TD>
            <TD className="whitespace-nowrap text-xs">
              <SignatureState file={f} othersSigned={anySigned} />
            </TD>
            <TD align="right">
              <div className="flex flex-wrap items-center justify-end gap-x-3">
                {f.publishedAt === null && (
                  <SignatureDialog
                    key={f.signature ?? ''}
                    releaseId={f.id}
                    fileName={name}
                    stored={f.signature}
                    action={saveSignature.bind(null, applicationId, target, f.id)}
                    triggerClassName={linkButton}
                  >
                    {signatureFlash.releaseId === f.id && signatureFlash.banner}
                  </SignatureDialog>
                )}
                {f.status === 'DRAFT' && (
                  <ActionForm action={deleteFile.bind(null, applicationId, target, f.id)} className="inline">
                    <ConfirmButton
                      title={`Remove ${name}?`}
                      confirm={f.upload ? 'The uploaded file is deleted from storage.' : 'Rekey forgets this file. The file you host is not touched.'}
                      confirmLabel="Remove file"
                      pendingLabel="Removing…"
                    >
                      Remove file
                    </ConfirmButton>
                  </ActionForm>
                )}
              </div>
            </TD>
          </TR>
        );
      })}
    </>
  );
}

/** The files of a version that takes no more, such as a published one. */
export function FilesTable(props: RowsProps): React.JSX.Element {
  return (
    <Table minWidth="min-w-[52rem]">
      <FilesHead />
      <TBody>
        <FileRows {...props} />
      </TBody>
    </Table>
  );
}
