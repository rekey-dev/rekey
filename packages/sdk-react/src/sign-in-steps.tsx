'use client';

/** The code steps of `<SignIn>`: the two-factor code and the emailed code. */

import * as React from 'react';
import { Alert, BusyButton, TextField, describedBy, formCode } from './form-parts.js';
import type { SignInFlow } from './sign-in-flow.js';
import { useCx } from './theme.js';

const WRONG_CODE = new Set([
  'MFA_CODE_INVALID',
  'MFA_CODE_REUSED',
  'MFA_BACKUP_CODE_USED',
  'SIGN_IN_CODE_INVALID',
  'VALIDATION_ERROR',
]);

/** The code field, focused when its step opens and again after each failure. */
function useCodeField(flow: SignInFlow, mode = ''): React.RefObject<HTMLInputElement | null> {
  const field = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    field.current?.focus();
  }, [mode]);
  React.useEffect(() => {
    if (!flow.error || flow.task) return;
    field.current?.focus();
    field.current?.select();
  }, [flow.error, flow.task]);
  return field;
}

function StepHeader({ title, hintId, hint }: { title: string; hintId: string; hint: string }): React.JSX.Element {
  const cx = useCx();
  return (
    <div className={cx('rekey-header', 'header')}>
      <h1 className={cx('rekey-title', 'title')}>{title}</h1>
      <p id={hintId} className={cx('rekey-subtitle', 'subtitle')}>
        {hint}
      </p>
    </div>
  );
}

function BackButton({ flow }: { flow: SignInFlow }): React.JSX.Element {
  return (
    <BusyButton busy={false} busyLabel="" disabled={flow.task !== null} onClick={flow.goBack} block>
      Back to sign in
    </BusyButton>
  );
}

export function MfaStep({ flow }: { flow: SignInFlow }): React.JSX.Element {
  const cx = useCx();
  const id = React.useId();
  const [recovery, setRecovery] = React.useState(false);
  const field = useCodeField(flow, recovery ? 'recovery' : 'authenticator');
  const invalid = flow.error?.code !== undefined && WRONG_CODE.has(flow.error.code);
  return (
    <div className={cx('rekey-card', 'card')}>
      <StepHeader
        title="Two-factor"
        hintId={`${id}-hint`}
        hint={
          recovery
            ? 'Enter one of the recovery codes you saved when you turned on two-factor. Each code works once.'
            : 'Enter the 6-digit code from your authenticator app.'
        }
      />
      <Alert kind="error" id={`${id}-error`}>
        {flow.error?.message}
      </Alert>
      <form
        method="post"
        className="rekey-stack"
        onSubmit={(e) => {
          e.preventDefault();
          flow.submitMfaCode(formCode(e.currentTarget));
        }}
      >
        <TextField
          key={recovery ? 'recovery' : 'authenticator'}
          ref={field}
          label={recovery ? 'Recovery code' : 'Authenticator code'}
          name="code"
          type="text"
          required
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete={recovery ? 'off' : 'one-time-code'}
          autoCapitalize="none"
          spellCheck={false}
          invalid={invalid}
          describedBy={describedBy(`${id}-hint`, flow.error && `${id}-error`)}
        />
        <BusyButton
          type="submit"
          variant="primary"
          block
          busy={flow.task === 'mfa'}
          busyLabel="Verifying…"
          disabled={flow.task !== null}
        >
          Verify
        </BusyButton>
      </form>
      <BusyButton
        busy={false}
        busyLabel=""
        disabled={flow.task !== null}
        block
        onClick={() => {
          flow.clearError();
          setRecovery((on) => !on);
        }}
      >
        {recovery ? 'Use your authenticator app instead' : 'Use a recovery code instead'}
      </BusyButton>
      <BackButton flow={flow} />
    </div>
  );
}

export function EmailCodeStep({ flow, email }: { flow: SignInFlow; email: string }): React.JSX.Element {
  const cx = useCx();
  const id = React.useId();
  const field = useCodeField(flow);
  const invalid = flow.error?.code !== undefined && WRONG_CODE.has(flow.error.code);
  return (
    <div className={cx('rekey-card', 'card')}>
      <StepHeader
        title="Enter your code"
        hintId={`${id}-hint`}
        hint={`If ${email} can sign in, we emailed it a 6-digit code. It works for 10 minutes.`}
      />
      <Alert kind="info">{flow.notice}</Alert>
      <Alert kind="error" id={`${id}-error`}>
        {flow.error?.message}
      </Alert>
      <form
        method="post"
        className="rekey-stack"
        onSubmit={(e) => {
          e.preventDefault();
          flow.submitEmailCode(formCode(e.currentTarget));
        }}
      >
        <TextField
          ref={field}
          label="Code from the email"
          name="code"
          type="text"
          required
          inputMode="numeric"
          autoComplete="one-time-code"
          invalid={invalid}
          describedBy={describedBy(`${id}-hint`, flow.error && `${id}-error`)}
        />
        <BusyButton
          type="submit"
          variant="primary"
          block
          busy={flow.task === 'email-code-verify'}
          busyLabel="Signing in…"
          disabled={flow.task !== null}
        >
          Sign in
        </BusyButton>
      </form>
      <BusyButton
        busy={flow.task === 'email-code-start'}
        busyLabel="Sending…"
        disabled={flow.task !== null}
        block
        onClick={() => flow.startEmailCode(email, true)}
      >
        Send a new code
      </BusyButton>
      <BackButton flow={flow} />
    </div>
  );
}
