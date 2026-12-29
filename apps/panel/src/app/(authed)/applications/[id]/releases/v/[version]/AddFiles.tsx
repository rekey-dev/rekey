'use client';

import * as React from 'react';
import Link from '@/components/Link';
import { Table, TBody, TR, TD } from '@/components/Table';
import {
  RELEASE_FORMATS,
  RELEASE_SYSTEMS,
  formatFileSize,
  systemLabel,
  type CreateReleaseBody,
  type ReleaseArch,
  type ReleaseFormat,
  type ReleasePlatform,
} from '@/lib/release-form';
import { safeFileName, signedFileName } from '@rekey.dev/shared-types';
import { detectInstaller, readSignatureText } from '@/lib/release-file-detect';
import { noAnswerReason, type UploadCheck } from '@/lib/release-upload-check';
import { sha512Base64 } from '@/lib/sha512';
import { FILE_COLUMNS, FilesHead } from './FilesHead';
import { UploadCorsRule } from '../../UploadCorsRule';

/** What is sent to ask for somewhere to upload one file: the file, and the release it is for. */
export interface UploadRequest {
  fileName: string;
  size: number;
  sha512: string;
  version: string;
  platform: string;
  arch: string;
  channel?: string;
  format?: string;
}

/** What the server action answers when asked for somewhere to upload one file. */
export type StartedUpload =
  | { ok: true; uploadId: string; url: string; headers: Record<string, string> }
  | { ok: false; message: string };

type StepResult = { ok: true } | { ok: false; message: string };

/** A file already in the version that a signature dropped on its own can attach to. */
export interface SignableFile {
  id: string;
  fileName: string;
}

type Progress =
  | { step: 'ready' }
  | { step: 'reading' | 'uploading'; progress: number | null }
  | { step: 'adding' }
  | { step: 'done' }
  | { step: 'failed'; message: string; blockedByBucket?: boolean };

type Item =
  | {
      key: string;
      kind: 'installer';
      file: File;
      system: string;
      format: ReleaseFormat;
      signature: { name: string; text: string } | null;
      progress: Progress;
    }
  | { key: string; kind: 'signature'; file: File; target: SignableFile; text: string; progress: Progress }
  | { key: string; kind: 'skipped'; name: string; reason: string };

/** PUT the file straight to the storage, reporting progress. Resolves with the HTTP status, 0 when nothing answered. */
function putFile(file: File, upload: { url: string; headers: Record<string, string> }, signal: AbortSignal, onProgress: (fraction: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', upload.url);
    for (const [name, value] of Object.entries(upload.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => resolve(0);
    xhr.onabort = () => reject(new DOMException('Stopped', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort());
    // The File itself is the body, so the browser streams it from disk.
    xhr.send(file);
  });
}

const BAD_SIGNATURE = 'This signature is not text Rekey can keep: up to 4096 characters, such as a minisign .sig or an armoured .asc.';

/**
 * Sort dropped files into installers, signatures that go with them, and
 * signatures for files already in the version. A signature is read as text
 * here; one that matches nothing is listed with the reason. Stored files are
 * matched by the name the API keeps, so `My App.exe.sig` finds `My-App.exe`.
 */
async function sortDropped(
  files: readonly File[],
  existing: readonly SignableFile[],
  queued: readonly Item[],
): Promise<{ items: Item[]; signedQueued: Map<string, { name: string; text: string }> }> {
  const items: Item[] = [];
  const installers: Array<Extract<Item, { kind: 'installer' }>> = [];
  const signatures: File[] = [];
  for (const file of files) {
    const key = `${file.name}:${file.size}:${file.lastModified}:${Math.random()}`;
    if (signedFileName(file.name) !== null) {
      signatures.push(file);
      continue;
    }
    const detected = detectInstaller(file.name);
    if (!detected) {
      items.push({ key, kind: 'skipped', name: file.name, reason: 'Not an installer. Rekey writes the update files your app reads, so this one is not needed.' });
      continue;
    }
    const installer = { key, kind: 'installer' as const, file, ...detected, signature: null, progress: { step: 'ready' as const } };
    installers.push(installer);
    items.push(installer);
  }
  const waiting = queued.filter((i): i is Extract<Item, { kind: 'installer' }> => i.kind === 'installer' && i.progress.step === 'ready');
  const signedQueued = new Map<string, { name: string; text: string }>();
  for (const file of signatures) {
    const key = `${file.name}:${Math.random()}`;
    const target = signedFileName(file.name)!;
    const text = readSignatureText(await file.text());
    const installer = installers.find((i) => i.file.name === target);
    const queuedInstaller = waiting.find((i) => i.file.name === target);
    const stored = existing.find((f) => f.fileName === safeFileName(target));
    if (text === null) {
      items.push({ key, kind: 'skipped', name: file.name, reason: BAD_SIGNATURE });
    } else if (installer) {
      installer.signature = { name: file.name, text };
    } else if (queuedInstaller) {
      signedQueued.set(queuedInstaller.key, { name: file.name, text });
    } else if (stored) {
      items.push({ key, kind: 'signature', file, target: stored, text, progress: { step: 'ready' } });
    } else {
      items.push({ key, kind: 'skipped', name: file.name, reason: `No file named ${target} in this version. Drop it with its installer, or use Add signature on the file.` });
    }
  }
  return { items, signedQueued };
}

function progressText(p: Progress): string {
  switch (p.step) {
    case 'ready':
      return '';
    case 'reading':
      return 'Reading';
    case 'uploading':
      return 'Uploading';
    case 'adding':
      return 'Adding';
    case 'done':
      return 'Added';
    case 'failed':
      return p.message;
  }
}

/**
 * Add installers to a version by dropping them, several at once. Each file's
 * platform and type are guessed from its name and can be changed before the
 * upload. A file is hashed in the browser, sent straight to the storage, then
 * added to the version as a draft; neither the panel nor the API holds its bytes.
 * Queued files show as rows under the version's own, until the page comes back
 * with the real file.
 */
export function AddFiles({
  target,
  notes,
  uploads,
  existing,
  start,
  add,
  attach,
  explainNoAnswer,
  setupHref,
  rows,
  fileCount = 0,
}: {
  target: { version: string; channel: string };
  notes: string | null;
  /** Null when there is nowhere to upload to. */
  uploads: { maxFileBytes: number } | null;
  existing: readonly SignableFile[];
  start: (file: UploadRequest) => Promise<StartedUpload>;
  add: (body: CreateReleaseBody) => Promise<StepResult>;
  attach: (releaseId: string, signature: string) => Promise<StepResult>;
  /** Asked when the storage gave the browser no answer. */
  explainNoAnswer: () => Promise<UploadCheck | null>;
  setupHref: string;
  /** The version's files, as table rows rendered on the server. */
  rows?: React.ReactNode;
  fileCount?: number;
}): React.JSX.Element {
  const [items, setItems] = React.useState<Item[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [over, setOver] = React.useState(false);
  const running = React.useRef<AbortController | null>(null);
  /** Rows the running batch took when it started; a signature dropped meanwhile cannot join them. */
  const inBatch = React.useRef<ReadonlySet<string>>(new Set());
  React.useEffect(() => () => running.current?.abort(), []);
  React.useEffect(() => {
    const stored = new Set(existing.map((f) => f.fileName));
    setItems((now) => now.filter((i) => i.kind === 'skipped' || i.progress.step !== 'done' || !stored.has(i.kind === 'installer' ? safeFileName(i.file.name) : i.target.fileName)));
  }, [existing]);
  const disabled = uploads === null;

  async function take(files: readonly File[]): Promise<void> {
    if (disabled || files.length === 0) return;
    const sorted = await sortDropped(files, existing, items.filter((i) => !inBatch.current.has(i.key)));
    setItems((now) => [
      ...now.map((i) => {
        const signature = sorted.signedQueued.get(i.key);
        return signature && i.kind === 'installer' ? { ...i, signature } : i;
      }),
      ...sorted.items,
    ]);
  }

  function update(key: string, change: Partial<Extract<Item, { kind: 'installer' }>> | { progress: Progress }): void {
    setItems((now) => now.map((i) => (i.key === key ? ({ ...i, ...change } as Item) : i)));
  }

  async function uploadOne(item: Extract<Item, { kind: 'installer' }>, max: number, signal: AbortSignal): Promise<void> {
    const set = (progress: Progress): void => update(item.key, { progress });
    const [platform, arch] = item.system.split('/') as [ReleasePlatform, ReleaseArch];
    if (item.file.size > max) {
      set({ step: 'failed', message: `This file is ${formatFileSize(item.file.size)}. The largest upload is ${formatFileSize(max)}. Link a hosted file instead.` });
      return;
    }
    set({ step: 'reading', progress: null });
    const sha512 = await sha512Base64(item.file, { signal, onProgress: (progress) => set({ step: 'reading', progress }) });
    const started = await start({
      fileName: item.file.name,
      size: item.file.size,
      sha512,
      version: target.version,
      platform,
      arch,
      channel: target.channel,
      format: item.format,
    });
    if (!started.ok) {
      set({ step: 'failed', message: started.message });
      return;
    }
    set({ step: 'uploading', progress: null });
    const status = await putFile(item.file, started, signal, (progress) => set({ step: 'uploading', progress }));
    if (status < 200 || status >= 300) {
      if (status === 0) {
        // With the connection gone, asking fails too.
        const { message, showRule } = noAnswerReason(await explainNoAnswer().catch(() => null), window.location.origin);
        set({ step: 'failed', message, blockedByBucket: showRule });
      } else {
        set({ step: 'failed', message: `The storage refused the file (HTTP ${status}). Try again.` });
      }
      return;
    }
    set({ step: 'adding' });
    const result = await add({
      version: target.version,
      channel: target.channel,
      platform,
      arch,
      format: item.format,
      uploadId: started.uploadId,
      ...(notes ? { notes } : {}),
      ...(item.signature ? { signature: item.signature.text } : {}),
    });
    set(result.ok ? { step: 'done' } : { step: 'failed', message: result.message });
  }

  async function run(queue: readonly Item[]): Promise<void> {
    if (!uploads) return;
    const controller = new AbortController();
    running.current = controller;
    inBatch.current = new Set(queue.map((i) => i.key));
    setBusy(true);
    for (const item of queue) {
      if (controller.signal.aborted) break;
      if (item.kind === 'skipped') continue;
      try {
        if (item.kind === 'installer') {
          await uploadOne(item, uploads.maxFileBytes, controller.signal);
        } else {
          update(item.key, { progress: { step: 'adding' } });
          const result = await attach(item.target.id, item.text);
          update(item.key, { progress: result.ok ? { step: 'done' } : { step: 'failed', message: result.message } });
        }
      } catch {
        update(item.key, {
          progress: controller.signal.aborted ? { step: 'ready' } : { step: 'failed', message: 'The file could not be read. Remove it and add it again.' },
        });
      }
    }
    running.current = null;
    inBatch.current = new Set();
    setBusy(false);
  }

  const ready = items.filter((i) => i.kind !== 'skipped' && i.progress.step === 'ready');
  const unplaced = ready.some((i) => i.kind === 'installer' && i.system === '');
  const inputId = React.useId();
  const empty = fileCount === 0 && items.length === 0;
  const remove = (key: string): void => setItems((now) => now.filter((i) => i.key !== key));

  return (
    <div className="space-y-3">
      {!empty && (
        <Table minWidth="min-w-[52rem]">
          <FilesHead />
          <TBody>
            {rows}
            {items.map((item) => (
              <QueuedRow
                key={item.key}
                item={item}
                busy={busy}
                onChange={(change) => update(item.key, change)}
                onRemove={() => remove(item.key)}
                onRetry={() => {
                  if (item.kind === 'skipped') return;
                  const again = { ...item, progress: { step: 'ready' as const } };
                  update(item.key, { progress: again.progress });
                  void run([again]);
                }}
              />
            ))}
          </TBody>
        </Table>
      )}
      {items.some((item) => item.kind !== 'skipped' && item.progress.step === 'failed' && item.progress.blockedByBucket === true) && (
        <UploadCorsRule open />
      )}

      <div
        onDragOver={(e) => {
          if (disabled) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void take([...e.dataTransfer.files]);
        }}
        aria-disabled={disabled || undefined}
        className={`rounded-lg border-2 border-dashed px-4 has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-[var(--color-primary)] text-center text-sm ${empty ? 'py-12' : 'py-6'} ${
          disabled
            ? 'border-[var(--color-border)] text-[var(--color-muted-fg)] opacity-70'
            : over
              ? 'border-[var(--color-primary)] bg-[color-mix(in_srgb,var(--color-primary)_6%,transparent)]'
              : 'border-[var(--color-border)]'
        }`}
      >
        {disabled ? (
          <p>
            Uploads need storage. Connect your own S3-compatible bucket in{' '}
            <Link href={setupHref} className="text-[var(--color-primary)] underline underline-offset-2">
              Settings, Downloads and updates
            </Link>
            , or ask whoever runs this Rekey server to turn on managed storage.
          </p>
        ) : (
          <>
            {empty && (
              <p className="mb-1 text-base font-medium">
                Drop the installers for <span className="font-mono">{target.version}</span> here
              </p>
            )}
            <p>
              {empty ? 'With' : 'Drop more installers here, with'} their <span className="font-mono">.sig</span> or{' '}
              <span className="font-mono">.asc</span> signatures if you have them, or{' '}
              <label htmlFor={inputId} className="cursor-pointer text-[var(--color-primary)] underline underline-offset-2">
                choose files
              </label>
              .
            </p>
            <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
              Up to {formatFileSize(uploads.maxFileBytes)} each. Each file is added as a draft and checked before it can be published.
              {busy && ' Files dropped now wait until this upload finishes.'}
            </p>
          </>
        )}
        <input
          id={inputId}
          type="file"
          multiple
          disabled={disabled}
          className="sr-only"
          onChange={(e) => {
            const files = [...(e.currentTarget.files ?? [])];
            e.currentTarget.value = '';
            void take(files);
          }}
        />
      </div>

      {(ready.length > 0 || busy) && (
        <div className="flex flex-wrap items-center gap-3">
          {busy ? (
            <button
              type="button"
              onClick={() => running.current?.abort()}
              className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]"
            >
              Stop
            </button>
          ) : (
            <button
              type="button"
              disabled={unplaced}
              onClick={() => void run(ready)}
              className="whitespace-nowrap rounded-md bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              Upload {ready.length === 1 ? '1 file' : `${ready.length} files`}
            </button>
          )}
          {unplaced && !busy && <span className="text-xs text-[var(--color-muted-fg)]">Choose the platform of each file first.</span>}
        </div>
      )}
    </div>
  );
}

const compactSelect =
  'rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]';
const rowButton = 'text-xs hover:underline';

/** A file waiting to be uploaded, or on its way, in the same columns as the version's files. */
function QueuedRow({
  item,
  busy,
  onChange,
  onRemove,
  onRetry,
}: {
  item: Item;
  busy: boolean;
  onChange: (change: Partial<Extract<Item, { kind: 'installer' }>>) => void;
  onRemove: () => void;
  onRetry: () => void;
}): React.JSX.Element {
  if (item.kind === 'skipped') {
    return (
      <TR className="text-[var(--color-muted-fg)]">
        <TD muted>Skipped</TD>
        <TD muted colSpan={FILE_COLUMNS - 2} className="max-w-[16rem]">
          <span className="block truncate font-mono text-xs" title={item.name}>
            {item.name}
          </span>
          <span className="text-xs">{item.reason}</span>
        </TD>
        <TD align="right">
          {!busy && (
            <button type="button" onClick={onRemove} className={`${rowButton} text-[var(--color-muted-fg)]`}>
              Remove
            </button>
          )}
        </TD>
      </TR>
    );
  }
  const { progress } = item;
  const editable = item.kind === 'installer' && progress.step === 'ready';
  return (
    <TR className="text-[var(--color-muted-fg)]">
      <TD muted>
        {item.kind === 'signature' ? (
          'Signature'
        ) : editable ? (
          <span className="flex flex-wrap gap-1">
            <select
              aria-label={`Platform of ${item.file.name}`}
              value={item.system}
              disabled={busy}
              onChange={(e) => onChange({ system: e.currentTarget.value })}
              className={`${compactSelect} max-w-[11rem]`}
            >
              <option value="" disabled>
                Choose platform…
              </option>
              {RELEASE_SYSTEMS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <select
              aria-label={`Installer type of ${item.file.name}`}
              value={item.format}
              disabled={busy}
              onChange={(e) => onChange({ format: e.currentTarget.value as ReleaseFormat })}
              className={`${compactSelect} font-mono`}
            >
              {RELEASE_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </span>
        ) : (
          <>
            {systemLabel(...(item.system.split('/') as [string, string]))}
            <span className="block font-mono text-xs">{item.format}</span>
          </>
        )}
      </TD>
      <TD muted className="max-w-[16rem]">
        <span className="block truncate font-mono text-xs" title={item.file.name}>
          {item.file.name}
        </span>
        {item.kind === 'signature' && <span className="text-xs">For {item.target.fileName}</span>}
        {progress.step === 'failed' && (
          <span role="alert" className="block text-xs text-red-600 dark:text-red-400">
            {progress.message}
          </span>
        )}

      </TD>
      <TD align="right" muted mono className="whitespace-nowrap">
        {item.kind === 'installer' ? formatFileSize(item.file.size) : ''}
      </TD>
      <TD muted className="text-xs">
        {progress.step === 'reading' || progress.step === 'uploading' ? (
          <progress value={progress.progress ?? undefined} max={1} aria-label={`${progressText(progress)} ${item.file.name}`} className="h-2 w-24" />
        ) : (
          <span aria-live="polite">{progress.step === 'ready' ? 'Waiting' : progress.step === 'failed' ? 'Failed' : progressText(progress)}</span>
        )}
      </TD>
      <TD muted className="whitespace-nowrap text-xs">
        {item.kind === 'installer' ? (item.signature ? `With ${item.signature.name}` : 'No signature') : ''}
      </TD>
      <TD align="right">
        {!busy && (progress.step === 'ready' || progress.step === 'failed') && (
          <span className="flex justify-end gap-x-3">
            {progress.step === 'failed' && (
              <button type="button" onClick={onRetry} className={`${rowButton} text-[var(--color-primary)]`}>
                Retry
              </button>
            )}
            <button type="button" onClick={onRemove} className={`${rowButton} text-[var(--color-muted-fg)]`}>
              Remove
            </button>
          </span>
        )}
      </TD>
    </TR>
  );
}
