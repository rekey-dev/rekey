'use client';

/** Form pieces shared by `<SignIn>` and `<UserProfile>`. */

import * as React from 'react';
import { RekeyError } from '@rekey.dev/shared-types/error';
import { useCx } from './theme.js';

/** What a failed step shows. A new object each time, so the same message twice still moves focus. */
export interface FormError {
  message: string;
  code?: string;
}

const UNREACHABLE = 'Could not reach the server. Check your connection, then try again.';
const UNEXPECTED = 'Something went wrong. Try again.';

/**
 * The words for a failure. Only the API's own message is shown: any other
 * error is a bug or a masked server error, whose text means nothing to the
 * person reading it, so it goes to the console.
 */
export function toFormError(err: unknown): FormError {
  if (err instanceof RekeyError) return { code: err.code, message: err.message };
  if (err instanceof TypeError && /fetch|network|load failed/i.test(err.message)) return { message: UNREACHABLE };
  console.error('@rekey.dev/react:', err);
  return { message: UNEXPECTED };
}

/** An inline message, announced when it appears. Renders nothing without one. */
export function Alert({
  kind,
  id,
  children,
}: {
  kind: 'error' | 'info';
  id?: string;
  children: React.ReactNode;
}): React.JSX.Element | null {
  const cx = useCx();
  if (!children) return null;
  return (
    <div
      id={id}
      role={kind === 'error' ? 'alert' : 'status'}
      className={cx(`rekey-alert rekey-alert-${kind}`, 'alert')}
    >
      {children}
    </div>
  );
}

type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'id' | 'className'>;

/** A labelled input. `invalid` and `describedBy` tie it to the message about it. */
export const TextField = React.forwardRef<
  HTMLInputElement,
  InputProps & { label: string; id?: string; invalid?: boolean; describedBy?: string | undefined }
>(function TextField({ label, id, invalid, describedBy, ...input }, ref): React.JSX.Element {
  const cx = useCx();
  const generated = React.useId();
  const inputId = id ?? generated;
  return (
    <div className="rekey-field">
      <label className={cx('rekey-label', 'label')} htmlFor={inputId}>
        {label}
      </label>
      <input
        {...input}
        ref={ref}
        id={inputId}
        className={cx('rekey-input', 'input')}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
      />
    </div>
  );
});

type ButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'className'>;

/**
 * A button that shows it is working. Disabling a focused button drops keyboard
 * focus on the page, so it takes the focus back once it is enabled again.
 */
export const BusyButton = React.forwardRef<
  HTMLButtonElement,
  ButtonProps & { busy: boolean; busyLabel: string; variant?: 'primary' | 'secondary' | 'danger'; block?: boolean }
>(function BusyButton(
  { busy, busyLabel, variant = 'secondary', block = false, disabled, children, type = 'button', ...rest },
  forwarded,
): React.JSX.Element {
  const cx = useCx();
  const own = React.useRef<HTMLButtonElement | null>(null);
  const wasBusy = React.useRef(false);
  React.useEffect(() => {
    if (wasBusy.current && !busy && (!document.activeElement || document.activeElement === document.body)) {
      own.current?.focus();
    }
    wasBusy.current = busy;
  }, [busy]);
  const slot = variant === 'primary' ? 'buttonPrimary' : variant === 'danger' ? 'buttonDanger' : 'buttonSecondary';
  return (
    <button
      {...rest}
      type={type}
      ref={(node) => {
        own.current = node;
        if (typeof forwarded === 'function') forwarded(node);
        else if (forwarded) forwarded.current = node;
      }}
      disabled={busy || disabled}
      aria-busy={busy || undefined}
      className={cx(`rekey-btn rekey-btn-${variant}${block ? ' rekey-btn-block' : ''}`, slot)}
    >
      {busy ? busyLabel : children}
    </button>
  );
});

/** Join the ids of what describes a field, leaving out what is not on the page. */
export function describedBy(...ids: Array<string | false | null | undefined>): string | undefined {
  return ids.filter(Boolean).join(' ') || undefined;
}

/** A form field's trimmed text. */
export function formText(form: HTMLFormElement, name: string): string {
  return String(new FormData(form).get(name) ?? '').trim();
}

/** A one-time code as typed, without the spaces an app or email puts in the middle. */
export function formCode(form: HTMLFormElement): string {
  return formText(form, 'code').replace(/\s/g, '');
}
