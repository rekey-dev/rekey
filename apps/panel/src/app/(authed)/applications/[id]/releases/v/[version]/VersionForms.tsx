'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';

/**
 * The version's notes and date, saved to every file. Controlled, so a refused
 * save keeps what was typed; the page keys it on the saved values.
 */
export function VersionNotesForm({
  action,
  notes: storedNotes,
  releaseDate: storedDate,
}: {
  action: (formData: FormData) => void | Promise<void>;
  notes: string | null;
  releaseDate: string;
}): React.JSX.Element {
  const [notes, setNotes] = React.useState(storedNotes ?? '');
  const [releaseDate, setReleaseDate] = React.useState(storedDate.slice(0, 10));
  return (
    <ActionForm action={action} className="space-y-4">
      <Field label="Release notes" hint="What changed, in a few lines. Your app can show them before it updates.">
        <textarea
          name="notes"
          rows={5}
          maxLength={20000}
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
          className={fieldInputCls}
        />
      </Field>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Release date" hint="Shown to your customers.">
          <input
            type="date"
            name="releaseDate"
            value={releaseDate}
            onChange={(e) => setReleaseDate(e.currentTarget.value)}
            className={fieldInputCls}
          />
        </Field>
        <SubmitButton pendingLabel="Saving…">Save notes</SubmitButton>
      </div>
    </ActionForm>
  );
}

/** Who must update and which plans get it, saved to every file. */
export function VersionAdvancedForm({
  action,
  minimumVersion: storedMinimum,
  entitlementKey: storedKey,
  open,
  children,
}: {
  action: (formData: FormData) => void | Promise<void>;
  minimumVersion: string | null;
  entitlementKey: string | null;
  /** Open when it holds a value or the last save was refused. */
  open: boolean;
  /** The error banner for the last refused save. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [minimumVersion, setMinimumVersion] = React.useState(storedMinimum ?? '');
  const [entitlementKey, setEntitlementKey] = React.useState(storedKey ?? '');
  return (
    <details open={open} className="group rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]">
      <summary className="cursor-pointer list-none px-5 py-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]">
        Advanced
        <span className="ml-2 font-normal text-[var(--color-muted-fg)]">Required updates and plan limits</span>
      </summary>
      <ActionForm action={action} className="space-y-4 border-t border-[var(--color-border)] px-5 py-4">
        {children}
        <Field label="Require update below version" hint="Customers on older versions must update. Leave empty if this update is optional.">
          <input
            type="text"
            name="minimumVersion"
            maxLength={64}
            placeholder="1.2.0"
            value={minimumVersion}
            onChange={(e) => setMinimumVersion(e.currentTarget.value)}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <Field
          label="Limit to plans with"
          hint="Leave empty so every customer with a valid licence gets it. To limit it, enter the key of a licence item under What is included on a plan."
        >
          <input
            type="text"
            name="entitlementKey"
            maxLength={64}
            value={entitlementKey}
            onChange={(e) => setEntitlementKey(e.currentTarget.value)}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <SubmitButton pendingLabel="Saving…">Save</SubmitButton>
      </ActionForm>
    </details>
  );
}
