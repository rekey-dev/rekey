'use client';

/** The passkeys section of `<UserProfile>`. */

import * as React from 'react';
import { useAccountCall, useAccountData, useAccountTask } from './account-access.js';
import type { PasskeyDto } from './client.js';
import { BusyButton, TextField, describedBy, formCode, formText } from './form-parts.js';
import { ConfirmButton, LoadFailure, Muted, ProfileSection, TaskMessages, formatDay } from './profile-parts.js';
import { addPasskey, browserSupportsPasskeys, isPasskeyAlreadyOnDevice } from './webauthn.js';

function passkeyDates({ createdAt, lastUsedAt }: PasskeyDto): string {
  return `Added ${formatDay(createdAt)} · ${lastUsedAt ? `Last used ${formatDay(lastUsedAt)}` : 'Not used yet'}`;
}

/**
 * The API asks for a proof before it stores a passkey, because a passkey signs
 * in without the two-factor code: the password, or a two-factor code for an
 * account that has none.
 */
export function PasskeysSection({ hasPassword }: { hasPassword: boolean }): React.JSX.Element {
  const id = React.useId();
  const call = useAccountCall();
  const passkeys = useAccountData((client, token) => client.listPasskeys(token, { limit: 100 }));
  const task = useAccountTask();
  const [adding, setAdding] = React.useState(false);
  const [timesClosed, setTimesClosed] = React.useState(0);
  const proofField = React.useRef<HTMLInputElement>(null);
  const items = passkeys.data?.items ?? [];

  React.useEffect(() => {
    if (adding) proofField.current?.focus();
  }, [adding]);

  function close(): void {
    setAdding(false);
    setTimesClosed((n) => n + 1);
  }

  function add(form: HTMLFormElement): void {
    const proof = hasPassword
      ? { password: String(new FormData(form).get('password') ?? '') }
      : { code: formCode(form) };
    const deviceName = formText(form, 'deviceName');
    void task.run('add', async () => {
      try {
        await call((client, token) => addPasskey(client, token, { proof, ...(deviceName && { deviceName }) }));
      } catch (err) {
        if (isPasskeyAlreadyOnDevice(err)) return 'This device already has a passkey for your account.';
        throw err;
      }
      close();
      await passkeys.reload();
      return 'Passkey added.';
    });
  }

  const wrongProof = task.error?.code === 'STEP_UP_REQUIRED' || task.error?.code === 'MFA_CODE_REUSED';

  return (
    <ProfileSection title="Passkeys" focusKey={String(timesClosed)}>
      <Muted>Sign in with your fingerprint, face or screen lock instead of a password.</Muted>
      <TaskMessages task={task} errorId={`${id}-error`} />
      {passkeys.error && <LoadFailure error={passkeys.error} reload={passkeys.reload} />}
      {passkeys.data && items.length === 0 && <Muted>You have no passkeys yet.</Muted>}
      {items.length > 0 && (
        <ul aria-label="Your passkeys" className="rekey-list rekey-stack">
          {items.map((passkey) => {
            const name = passkey.deviceName ?? 'Passkey';
            return (
              <li key={passkey.id} className="rekey-member-row">
                <div>
                  <div>{name}</div>
                  <Muted>{passkeyDates(passkey)}</Muted>
                </div>
                <div className="rekey-spacer">
                  <ConfirmButton
                    label="Remove"
                    name={`Remove ${name}, added ${formatDay(passkey.createdAt)}`}
                    question={`Remove ${name}? It will no longer sign you in.`}
                    confirmLabel="Remove passkey"
                    busyLabel="Removing…"
                    busy={task.running === passkey.id}
                    disabled={task.running !== null}
                    onConfirm={() =>
                      task.run(passkey.id, async () => {
                        await call((client, token) => client.deletePasskey(token, passkey.id));
                        await passkeys.reload();
                        setTimesClosed((n) => n + 1);
                        return 'Passkey removed.';
                      })
                    }
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <AddPasskey
        adding={adding}
        open={() => {
          task.clear();
          setAdding(true);
        }}
      >
        <form
          method="post"
          className="rekey-stack"
          onSubmit={(e) => {
            e.preventDefault();
            add(e.currentTarget);
          }}
        >
          <Muted id={`${id}-hint`}>
            {hasPassword
              ? 'Enter your password to confirm it is you. Your browser then asks you to create the passkey.'
              : 'Enter a two-factor code to confirm it is you. Without a password, turn on two-factor first.'}
          </Muted>
          {hasPassword ? (
            <TextField
              ref={proofField}
              label="Your password"
              name="password"
              type="password"
              required
              autoComplete="current-password"
              invalid={wrongProof}
              describedBy={describedBy(`${id}-hint`, task.error && `${id}-error`)}
            />
          ) : (
            <TextField
              ref={proofField}
              label="Authenticator or recovery code"
              name="code"
              type="text"
              required
              autoComplete="one-time-code"
              autoCapitalize="none"
              spellCheck={false}
              invalid={wrongProof}
              describedBy={describedBy(`${id}-hint`, task.error && `${id}-error`)}
            />
          )}
          <TextField label="Name for this passkey (optional)" name="deviceName" type="text" maxLength={120} />
          <div className="rekey-row">
            <BusyButton
              type="submit"
              variant="primary"
              busy={task.running === 'add'}
              busyLabel="Waiting for your device…"
              disabled={task.running !== null}
            >
              Create passkey
            </BusyButton>
            <BusyButton
              busy={false}
              busyLabel=""
              disabled={task.running !== null}
              onClick={() => {
                task.clear();
                close();
              }}
            >
              Cancel
            </BusyButton>
          </div>
        </form>
      </AddPasskey>
    </ProfileSection>
  );
}

function AddPasskey({
  adding,
  open,
  children,
}: {
  adding: boolean;
  open: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  const [supported] = React.useState(browserSupportsPasskeys);
  if (!supported) return <Muted>This browser cannot create passkeys.</Muted>;
  if (adding) return <>{children}</>;
  return (
    <BusyButton busy={false} busyLabel="" onClick={open}>
      Add a passkey
    </BusyButton>
  );
}
