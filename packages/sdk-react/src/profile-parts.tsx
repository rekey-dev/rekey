'use client';

/** Layout pieces shared by the sections of `<UserProfile>`. */

import * as React from 'react';
import type { AccountTask } from './account-access.js';
import { Alert, BusyButton, type FormError } from './form-parts.js';
import { useCx } from './theme.js';

/** A titled card. Its heading takes focus when `focusKey` changes, so a step change is announced. */
export function ProfileSection({
  title,
  badge,
  focusKey,
  children,
}: {
  title: string;
  badge?: string | undefined;
  focusKey?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const cx = useCx();
  const id = React.useId();
  const heading = React.useRef<HTMLHeadingElement>(null);
  const shown = React.useRef(focusKey);
  React.useEffect(() => {
    if (shown.current === focusKey) return;
    shown.current = focusKey;
    heading.current?.focus();
  }, [focusKey]);
  return (
    <section aria-labelledby={id} className={cx('rekey-card', 'card')}>
      <div className="rekey-row">
        <h2 id={id} ref={heading} tabIndex={-1} className={cx('rekey-title', 'title')}>
          {title}
        </h2>
        {badge && <span className={cx('rekey-badge rekey-spacer', 'badge')}>{badge}</span>}
      </div>
      {children}
    </section>
  );
}

export function Muted({ id, children }: { id?: string; children: React.ReactNode }): React.JSX.Element {
  const cx = useCx();
  return (
    <p id={id} className={cx('rekey-subtitle', 'subtitle')}>
      {children}
    </p>
  );
}

/** What the last change did, or why it did not. */
export function TaskMessages({ task, errorId }: { task: AccountTask; errorId?: string }): React.JSX.Element {
  return (
    <>
      <Alert kind="info">{task.done}</Alert>
      <Alert kind="error" {...(errorId && { id: errorId })}>
        {task.error?.message}
      </Alert>
    </>
  );
}

export function LoadFailure({ error, reload }: { error: FormError; reload: () => Promise<void> }): React.JSX.Element {
  const [busy, setBusy] = React.useState(false);
  return (
    <>
      <Alert kind="error">{error.message}</Alert>
      <BusyButton
        busy={busy}
        busyLabel="Loading…"
        onClick={() => {
          setBusy(true);
          void reload().finally(() => setBusy(false));
        }}
      >
        Try again
      </BusyButton>
    </>
  );
}

/** A destructive button that asks first, in place. */
export function ConfirmButton({
  label,
  name,
  question,
  confirmLabel,
  busyLabel,
  busy,
  disabled,
  onConfirm,
}: {
  label: string;
  /** The accessible name when `label` alone does not say what it acts on. Starts with `label`. */
  name?: string;
  question: string;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  disabled: boolean;
  onConfirm: () => Promise<void>;
}): React.JSX.Element {
  const id = React.useId();
  const [asking, setAsking] = React.useState(false);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const confirm = React.useRef<HTMLButtonElement>(null);
  const wasAsking = React.useRef(false);
  React.useEffect(() => {
    if (asking) confirm.current?.focus();
    else if (wasAsking.current) trigger.current?.focus();
    wasAsking.current = asking;
  }, [asking]);
  if (!asking) {
    return (
      <BusyButton
        ref={trigger}
        busy={false}
        busyLabel=""
        variant="danger"
        disabled={disabled}
        aria-label={name}
        onClick={() => setAsking(true)}
      >
        {label}
      </BusyButton>
    );
  }
  return (
    <div role="group" aria-labelledby={id} className="rekey-stack">
      <span id={id}>{question}</span>
      <div className="rekey-row">
        <BusyButton
          ref={confirm}
          busy={busy}
          busyLabel={busyLabel}
          variant="danger"
          disabled={disabled}
          aria-describedby={id}
          onClick={() => {
            void onConfirm().finally(() => setAsking(false));
          }}
        >
          {confirmLabel}
        </BusyButton>
        <BusyButton busy={false} busyLabel="" disabled={disabled} onClick={() => setAsking(false)}>
          Cancel
        </BusyButton>
      </div>
    </div>
  );
}

export function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
}
