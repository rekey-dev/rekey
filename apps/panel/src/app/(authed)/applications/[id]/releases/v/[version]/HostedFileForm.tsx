'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import { MoreOptions } from '@/components/MoreOptions';
import { RELEASE_FORMATS, RELEASE_SYSTEMS, formatFileSize } from '@/lib/release-form';
import { sha512Base64 } from '@/lib/sha512';

/** Refusals about a field that lives under More options, so the block opens to show it. */
const MORE_OPTIONS_ERRORS = new Set(['sha512', 'size', 'format']);

/** The field a refusal is about, focused when the form comes back with it. */
const ERROR_FIELD: Record<string, string> = {
  system: '[name="system"]',
  artifactUrl: '[name="artifactUrl"]',
  RELEASE_EXISTS: '[name="system"]',
  sha512: 'input[type="file"]',
  size: 'input[type="file"]',
  format: '[name="format"]',
};

type FileCheck =
  | { state: 'idle' }
  | { state: 'reading'; progress: number | null }
  | { state: 'done'; name: string }
  | { state: 'stopped' }
  | { state: 'failed' };

/**
 * The installer picker. It has no `name`, so the file is never sent: the
 * browser reads it here, a slice at a time, and only its size and SHA-512 go
 * into the form. `onRead(null)` clears the previous file's check as soon as
 * another is picked, so a failed or stopped read never leaves a stale one.
 */
export function InstallerPicker({
  onRead,
}: {
  onRead: (file: { sha512: string; size: number } | null) => void;
}): React.JSX.Element {
  const [check, setCheck] = React.useState<FileCheck>({ state: 'idle' });
  const reading = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => reading.current?.abort(), []);

  async function read(file: File | undefined): Promise<void> {
    reading.current?.abort();
    if (!file) return;
    const controller = new AbortController();
    reading.current = controller;
    onRead(null);
    setCheck({ state: 'reading', progress: null });
    try {
      const sha512 = await sha512Base64(file, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (!controller.signal.aborted) setCheck({ state: 'reading', progress });
        },
      });
      onRead({ sha512, size: file.size });
      setCheck({ state: 'done', name: `${file.name}, ${formatFileSize(file.size)}` });
    } catch {
      if (reading.current === controller) setCheck({ state: controller.signal.aborted ? 'stopped' : 'failed' });
    }
  }

  return (
    <div className="space-y-1">
      <Field
        label="The same installer, from your computer"
        hint={
          <span aria-live="polite">
            {check.state === 'reading'
              ? 'Reading the file on your computer. A large installer takes a minute.'
              : check.state === 'done'
                ? `Checked: ${check.name}. It must be the very file at the download address, or customers' updates will fail.`
                : check.state === 'stopped'
                  ? 'Stopped. Choose the file again, or enter the checksum and size under More options.'
                  : check.state === 'failed'
                    ? 'The file could not be read. Try again, or enter the checksum and size under More options.'
                    : 'It is not uploaded. The panel reads it on your computer for its size and SHA-512 checksum, which your app compares with what it downloads.'}
          </span>
        }
      >
        <input
          type="file"
          onChange={(e) => void read(e.currentTarget.files?.[0])}
          className={`${fieldInputCls} file:mr-3 file:rounded file:border-0 file:bg-[var(--color-surface-muted)] file:px-2 file:py-1 file:text-xs`}
        />
      </Field>
      {check.state === 'reading' && (
        <div className="flex items-center gap-3">
          <progress value={check.progress ?? undefined} max={1} aria-label="Reading the installer" className="h-2 min-w-0 flex-1" />
          {check.progress !== null && <span className="font-mono text-xs tabular-nums">{Math.round(check.progress * 100)}%</span>}
          <button
            type="button"
            onClick={() => reading.current?.abort()}
            className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs hover:bg-[var(--color-surface-muted)]"
          >
            Stop
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Add a file that is already online to a version. Controlled, so a refused
 * save keeps what was typed: React resets a form's fields after its action
 * runs. The page remounts it after a successful save, which is what empties it.
 */
export function HostedFileForm({
  action,
  target,
  notes,
  error,
  children,
}: {
  action: (formData: FormData) => void | Promise<void>;
  target: { version: string; channel: string };
  /** The version's notes, given to the new file so every file carries the same. */
  notes: string | null;
  error?: string | undefined;
  /** The error banner for the last refused save. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [system, setSystem] = React.useState('');
  const [artifactUrl, setArtifactUrl] = React.useState('');
  const [sha512, setSha512] = React.useState('');
  const [size, setSize] = React.useState('');
  const [format, setFormat] = React.useState('');
  const fields = React.useRef<HTMLDivElement>(null);
  const systemSelect = React.useRef<HTMLSelectElement>(null);

  // The dialog resets its forms when it opens. A controlled select marks no option as its default, so the
  // reset would show and post the first platform, Windows, while nothing was chosen.
  React.useEffect(() => {
    for (const option of systemSelect.current?.options ?? []) option.defaultSelected = option.value === system;
  }, [system]);

  React.useEffect(() => {
    if (!error) return;
    const selector = ERROR_FIELD[error] ?? 'input:not([type="hidden"]), select, textarea';
    fields.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [error]);

  return (
    <ActionForm action={action}>
      <div ref={fields} className="space-y-4">
        {children}
        <input type="hidden" name="version" value={target.version} />
        <input type="hidden" name="channel" value={target.channel} />
        <input type="hidden" name="notes" value={notes ?? ''} />
        <Field label="Platform" required>
          <select
            ref={systemSelect}
            name="system"
            required
            value={system}
            onChange={(e) => setSystem(e.currentTarget.value)}
            className={fieldInputCls}
          >
            <option value="" disabled>
              Choose…
            </option>
            {RELEASE_SYSTEMS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Download address" required hint="Where the installer file lives, starting with https://. Rekey keeps only the address.">
          <input
            type="url"
            name="artifactUrl"
            required
            placeholder="https://downloads.example.com/MyApp-Setup-1.4.0.exe"
            maxLength={2048}
            value={artifactUrl}
            onChange={(e) => setArtifactUrl(e.currentTarget.value)}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <InstallerPicker
          onRead={(file) => {
            setSha512(file?.sha512 ?? '');
            setSize(file ? String(file.size) : '');
          }}
        />
        <MoreOptions
          form="release-hosted-file"
          summary="Installer type, checksum and size"
          mustOpen={(error !== undefined && MORE_OPTIONS_ERRORS.has(error)) || format !== ''}
        >
          <Field label="Installer type" hint="Read from the end of the file name, such as .exe or .dmg. Choose it only when the name does not end that way.">
            <select name="format" value={format} onChange={(e) => setFormat(e.currentTarget.value)} className={fieldInputCls}>
              <option value="">Read it from the file name</option>
              {RELEASE_FORMATS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
            <Field label="SHA-512 checksum" hint="Filled in when you choose the file. Your build tool also writes it, as sha512, in latest.yml.">
              <input
                type="text"
                name="sha512"
                maxLength={88}
                value={sha512}
                onChange={(e) => setSha512(e.currentTarget.value)}
                className={`${fieldInputCls} font-mono text-xs`}
              />
            </Field>
            <Field label="Size in bytes" hint="Filled in with the checksum.">
              <input
                type="number"
                name="size"
                min={1}
                step={1}
                value={size}
                onChange={(e) => setSize(e.currentTarget.value)}
                className={`${fieldInputCls} font-mono`}
              />
            </Field>
          </div>
        </MoreOptions>
        <SubmitButton pendingLabel="Adding…">Add file</SubmitButton>
      </div>
    </ActionForm>
  );
}
