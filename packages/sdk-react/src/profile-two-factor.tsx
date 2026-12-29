'use client';

/** The two-factor section of `<UserProfile>`. */

import * as React from 'react';
import { useAccountCall, useAccountData, useAccountTask, type AccountTask } from './account-access.js';
import type { MfaSetupDto, MfaStatusDto } from './client.js';
import { BusyButton, TextField, describedBy, formCode } from './form-parts.js';
import { LoadFailure, Muted, ProfileSection, TaskMessages } from './profile-parts.js';
import { useCx } from './theme.js';

type Step = { name: 'status' } | { name: 'set-up'; setUp: MfaSetupDto } | { name: 'recovery-codes'; codes: string[] };

function setupKey(otpauthUrl: string): string | null {
  return new URLSearchParams(otpauthUrl.split('?')[1] ?? '').get('secret');
}

function CodeForm({
  task,
  name,
  label,
  hint,
  numeric,
  submitLabel,
  busyLabel,
  variant,
  onSubmit,
  onCancel,
}: {
  task: AccountTask;
  name: string;
  label: string;
  hint: string;
  numeric: boolean;
  submitLabel: string;
  busyLabel: string;
  variant: 'primary' | 'danger';
  onSubmit: (code: string) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const id = React.useId();
  const field = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    field.current?.focus();
  }, []);
  React.useEffect(() => {
    if (task.error && !task.running) field.current?.focus();
  }, [task.error, task.running]);
  const busy = task.running === name;
  return (
    <form
      method="post"
      className="rekey-stack"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(formCode(e.currentTarget));
      }}
    >
      <Muted id={`${id}-hint`}>{hint}</Muted>
      <TaskMessages task={task} errorId={`${id}-error`} />
      <TextField
        ref={field}
        label={label}
        name="code"
        type="text"
        required
        inputMode={numeric ? 'numeric' : 'text'}
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        invalid={task.error?.code?.startsWith('MFA_CODE') ?? false}
        describedBy={describedBy(`${id}-hint`, task.error && `${id}-error`)}
      />
      <div className="rekey-row">
        <BusyButton type="submit" variant={variant} busy={busy} busyLabel={busyLabel} disabled={task.running !== null}>
          {submitLabel}
        </BusyButton>
        <BusyButton busy={false} busyLabel="" disabled={task.running !== null} onClick={onCancel}>
          Cancel
        </BusyButton>
      </div>
    </form>
  );
}

function RecoveryCodes({ codes, onSaved }: { codes: string[]; onSaved: () => void }): React.JSX.Element {
  return (
    <>
      <Muted>
        If you lose your authenticator app, each of these codes signs you in once. They are shown only now, so store
        them somewhere safe.
      </Muted>
      <ul aria-label="Recovery codes" className="rekey-code-list">
        {codes.map((code) => (
          <li key={code} className="rekey-code">
            {code}
          </li>
        ))}
      </ul>
      <BusyButton busy={false} busyLabel="" variant="primary" onClick={onSaved}>
        I have saved these
      </BusyButton>
    </>
  );
}

function AuthenticatorDetails({ setUp }: { setUp: MfaSetupDto }): React.JSX.Element {
  const cx = useCx();
  const key = setupKey(setUp.otpauthUrl);
  return (
    <>
      <Muted>Add this account to your authenticator app: type in the setup key, or open the link on this device.</Muted>
      <dl className="rekey-stack rekey-details">
        {key && (
          <div>
            <dt className={cx('rekey-label', 'label')}>Setup key</dt>
            <dd className="rekey-code">{key}</dd>
          </div>
        )}
        <div>
          <dt className={cx('rekey-label', 'label')}>Setup link</dt>
          <dd className="rekey-code">
            <a className="rekey-text-link" href={setUp.otpauthUrl}>
              {setUp.otpauthUrl}
            </a>
          </dd>
        </div>
      </dl>
    </>
  );
}

function recoveryCodesLeft({ remainingBackupCodes: left }: MfaStatusDto): string {
  if (left === null) return '';
  return ` You have ${left === 1 ? '1 recovery code' : `${left} recovery codes`} left.`;
}

export function TwoFactorSection(): React.JSX.Element | null {
  const call = useAccountCall();
  const status = useAccountData((client, token) => client.mfaStatus(token));
  const task = useAccountTask();
  const [step, setStep] = React.useState<Step>({ name: 'status' });
  const [turningOff, setTurningOff] = React.useState(false);
  const [timesCancelled, setTimesCancelled] = React.useState(0);
  const { data } = status;

  if (!data) {
    if (!status.error) return null;
    return (
      <ProfileSection title="Two-factor">
        <LoadFailure error={status.error} reload={status.reload} />
      </ProfileSection>
    );
  }
  if (data.policy === 'off' && !data.enabled) return null;

  if (step.name === 'recovery-codes') {
    return (
      <ProfileSection title="Save your recovery codes" focusKey="recovery-codes">
        <TaskMessages task={task} />
        <RecoveryCodes
          codes={step.codes}
          onSaved={() => {
            task.clear();
            setStep({ name: 'status' });
          }}
        />
      </ProfileSection>
    );
  }

  if (step.name === 'set-up') {
    const { setUp } = step;
    return (
      <ProfileSection title="Set up two-factor" focusKey="set-up">
        <AuthenticatorDetails setUp={setUp} />
        <CodeForm
          task={task}
          name="confirm"
          label="6-digit code from your app"
          hint="Then enter the code the app shows to turn two-factor on."
          numeric
          submitLabel="Turn on two-factor"
          busyLabel="Checking…"
          variant="primary"
          onSubmit={(code) => {
            void task.run('confirm', async () => {
              await call((client, token) => client.confirmMfaSetup(token, code));
              setStep({ name: 'recovery-codes', codes: setUp.backupCodes });
              await status.reload();
              return 'Two-factor is on.';
            });
          }}
          onCancel={() => {
            task.clear();
            setStep({ name: 'status' });
          }}
        />
      </ProfileSection>
    );
  }

  return (
    <ProfileSection
      title="Two-factor"
      badge={data.enabled ? 'On' : 'Off'}
      focusKey={`status ${data.enabled ? 'on' : 'off'} ${timesCancelled}`}
    >
      {status.error && <LoadFailure error={status.error} reload={status.reload} />}
      <Muted>
        {data.enabled
          ? `Signing in asks for a code from your authenticator app.${recoveryCodesLeft(data)}`
          : 'Ask for a code from an authenticator app each time you sign in.'}
      </Muted>
      {data.enabled && data.policy === 'required' && (
        <Muted>Two-factor is required here, so it cannot be turned off.</Muted>
      )}
      {!turningOff && <TaskMessages task={task} />}
      {!data.enabled && (
        <BusyButton
          busy={task.running === 'set-up'}
          busyLabel="Preparing…"
          onClick={() => {
            void task.run('set-up', async () => {
              const setUp = await call((client, token) => client.mfaSetup(token));
              setStep({ name: 'set-up', setUp });
            });
          }}
        >
          Set up two-factor
        </BusyButton>
      )}
      {data.enabled && data.policy !== 'required' && !turningOff && (
        <BusyButton
          busy={false}
          busyLabel=""
          variant="danger"
          onClick={() => {
            task.clear();
            setTurningOff(true);
          }}
        >
          Turn off two-factor
        </BusyButton>
      )}
      {data.enabled && turningOff && (
        <CodeForm
          task={task}
          name="turn-off"
          label="Authenticator or recovery code"
          hint="Signing in will no longer ask for a code. Enter a code to confirm."
          numeric={false}
          submitLabel="Turn off two-factor"
          busyLabel="Turning off…"
          variant="danger"
          onSubmit={(code) => {
            void task.run('turn-off', async () => {
              await call((client, token) => client.disableMfa(token, code));
              await status.reload();
              setTurningOff(false);
              return 'Two-factor is off.';
            });
          }}
          onCancel={() => {
            task.clear();
            setTurningOff(false);
            setTimesCancelled((n) => n + 1);
          }}
        />
      )}
    </ProfileSection>
  );
}
