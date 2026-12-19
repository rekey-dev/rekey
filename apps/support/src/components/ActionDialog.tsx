'use client';

/**
 * One support action: a button that opens a dialog saying what will happen,
 * asking for the reason, and reporting the result in place.
 *
 * Every action goes through it, so every action has a confirmation step and
 * the result of each is stated where the agent is looking rather than in a
 * URL. The result comes back from the server action itself; the page behind
 * the dialog is re-rendered by the action, so it is current when the dialog
 * closes.
 *
 * A native `<dialog>` opened with `showModal()`: focus stays inside it, the
 * page behind is inert, and Esc closes it.
 */

import { useActionState, useId, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { SUPPORT_REASON_MAX } from '@rekey.dev/shared-types';
import { DANGER_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, ROW_BUTTON, ROW_DANGER_BUTTON } from '@/components/button-styles';
import { SubmitButton } from '@/components/SubmitButton';
import { Banner } from '@/components/Banner';
import { INPUT } from '@/components/BrandCard';
import { Kbd } from '@/components/ui';

export interface ActionResult {
  ok: boolean;
  message: string;
  /**
   * The action may or may not have happened (the service did not answer in
   * time). The dialog then offers no second try, only a reload to look.
   */
  indeterminate?: boolean;
}

/** A server action as `useActionState` calls it. */
export type DialogAction = (previous: ActionResult | null, formData: FormData) => Promise<ActionResult>;

/**
 * A fresh idempotency key: 32 hex characters from the browser's random source.
 * `crypto.getRandomValues` rather than `randomUUID`, which a browser offers
 * only on https or localhost.
 */
function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function ActionDialog({
  label,
  title,
  description,
  confirmLabel,
  danger = false,
  reason,
  reasonMax = SUPPORT_REASON_MAX,
  idempotent = false,
  size = 'md',
  shortcut,
  action,
  children,
}: {
  /** The button that opens the dialog. */
  label: string;
  title: string;
  /** What the action does to the customer, in a sentence. */
  description: string;
  confirmLabel: string;
  /** Styled as a warning: the action removes access or moves money. */
  danger?: boolean;
  /** Whether the dialog asks for a reason, and whether it may be left blank. */
  reason: 'required' | 'optional' | 'none';
  /** The longest reason the action's route accepts. */
  reasonMax?: number;
  /**
   * Send an `idempotencyKey` minted when the dialog opens and kept until it
   * closes, so a second click, a retry after an error or a re-render of the
   * page behind is still the one action. For actions that move money or
   * credits.
   */
  idempotent?: boolean;
  /** `row` for a button inside a list row. */
  size?: 'md' | 'row';
  /** A single key that opens the dialog from anywhere on the page (see Shortcuts). */
  shortcut?: string;
  action: DialogAction;
  /** Extra fields the action reads. */
  children?: ReactNode;
}): ReactElement {
  const ref = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  // Each opening is a new form: closing the dialog discards the last result
  // and whatever was typed, so an old "done" never greets the next action.
  const [round, setRound] = useState(0);
  // Minted on the click that opens the dialog, never during render: a key
  // made while rendering would differ between the server's HTML and the
  // browser's, and a page re-render would make a new one.
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  return (
    <>
      <button
        type="button"
        data-shortcut={shortcut}
        aria-keyshortcuts={shortcut}
        className={size === 'row' ? (danger ? ROW_DANGER_BUTTON : ROW_BUTTON) : danger ? DANGER_BUTTON : QUIET_BUTTON}
        onClick={() => {
          if (idempotent) setIdempotencyKey(newIdempotencyKey());
          ref.current?.showModal();
        }}
      >
        {label}
        {shortcut && (
          <span aria-hidden>
            <Kbd>{shortcut.toUpperCase()}</Kbd>
          </span>
        )}
      </button>
      <dialog
        ref={ref}
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onClose={() => setRound((n) => n + 1)}
        className="panel-card w-[calc(100%-2rem)] max-w-md rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-0 text-[var(--color-fg)] shadow-2xl"
      >
        <DialogForm
          key={round}
          titleId={titleId}
          descriptionId={descriptionId}
          title={title}
          description={description}
          confirmLabel={confirmLabel}
          danger={danger}
          reason={reason}
          reasonMax={reasonMax}
          idempotencyKey={idempotent ? idempotencyKey : null}
          action={action}
          onDismiss={() => ref.current?.close()}
        >
          {children}
        </DialogForm>
      </dialog>
    </>
  );
}

function DialogForm({
  titleId,
  descriptionId,
  title,
  description,
  confirmLabel,
  danger,
  reason,
  reasonMax,
  idempotencyKey,
  action,
  onDismiss,
  children,
}: {
  titleId: string;
  descriptionId: string;
  title: string;
  description: string;
  confirmLabel: string;
  danger: boolean;
  reason: 'required' | 'optional' | 'none';
  reasonMax: number;
  idempotencyKey: string | null;
  action: DialogAction;
  onDismiss: () => void;
  children?: ReactNode;
}): ReactElement {
  const [result, submit] = useActionState<ActionResult | null, FormData>(action, null);
  const hintId = useId();
  // A finished action leaves only its result on screen, so the form cannot be
  // sent a second time by a second click. Nor can one whose outcome is not
  // known: the agent reloads and looks before deciding to try again.
  const done = result?.ok === true;
  const unknown = result?.ok === false && result.indeterminate === true;

  return (
    <form action={submit}>
      {/* No close button up here: the dialog focuses its first control on
          opening, which must be the field the agent came to fill in. Esc and
          Cancel close it. */}
      <div className="space-y-1 border-b border-[var(--color-border)] px-5 pb-3 pt-4">
        <h2 id={titleId} className="text-base font-semibold">
          {title}
        </h2>
        <p id={descriptionId} className="text-sm text-[var(--color-muted-fg)]">
          {description}
        </p>
      </div>

      <div className="space-y-4 px-5 py-4">
        {result && <Banner tone={result.ok ? 'success' : unknown ? 'warn' : 'error'}>{result.message}</Banner>}
        {idempotencyKey !== null && <input type="hidden" name="idempotencyKey" value={idempotencyKey} />}
        {!done && !unknown && (
          <>
            {children}
            {reason !== 'none' && (
              <label className="block space-y-1.5">
                <span className="text-xs font-medium">
                  Reason{reason === 'optional' ? ' (optional)' : ''}
                </span>
                <textarea
                  name="reason"
                  required={reason === 'required'}
                  maxLength={reasonMax}
                  rows={3}
                  aria-describedby={hintId}
                  className={INPUT}
                />
                <span id={hintId} className="block text-xs text-[var(--color-muted-fg)]">
                  Kept with your name. The customer never sees it. Up to {reasonMax} characters.
                </span>
              </label>
            )}
          </>
        )}
      </div>

      <div className="flex justify-end gap-2 border-t border-[var(--color-border)] bg-[var(--color-surface-muted)] rounded-b-xl px-5 py-3">
        <button type="button" className={QUIET_BUTTON} onClick={onDismiss}>
          {done || unknown ? 'Close' : 'Cancel'}
        </button>
        {unknown && (
          <button type="button" className={PRIMARY_BUTTON} onClick={() => window.location.reload()}>
            Reload and check
          </button>
        )}
        {!done && !unknown && (
          <SubmitButton pendingLabel="Working…" className={danger ? DANGER_BUTTON : PRIMARY_BUTTON}>
            {confirmLabel}
          </SubmitButton>
        )}
      </div>
    </form>
  );
}
