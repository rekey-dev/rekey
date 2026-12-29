'use client';

/**
 * `<UserProfile>`: the signed-in user's own account settings. Unlike the
 * widgets that take Server Actions, it calls the API from the browser with the
 * publishable key and the user's access token, which is all these self-service
 * routes need.
 */

import * as React from 'react';
import type { CurrentUserDto } from '@rekey.dev/shared-types';
import { useAccountCall, useAccountData, useAccountTask } from './account-access.js';
import { useRekeyContext } from './context.js';
import { Alert, BusyButton, TextField, describedBy } from './form-parts.js';
import { PasskeysSection } from './profile-passkeys.js';
import { LoadFailure, Muted, ProfileSection, TaskMessages } from './profile-parts.js';
import { SessionsSection } from './profile-sessions.js';
import { TwoFactorSection } from './profile-two-factor.js';
import { Themed, useCx, type AppearanceProp } from './theme.js';

/** A part of `<UserProfile>`. */
export type UserProfileSection = 'profile' | 'two-factor' | 'passkeys' | 'sessions';

const DEFAULT_SECTIONS: readonly UserProfileSection[] = ['profile', 'two-factor', 'sessions'];

export interface UserProfileProps {
  /**
   * The sections to show, in this order. Default: `profile`, `two-factor` and
   * `sessions`. Add `passkeys` once they are turned on for the Application: the
   * browser cannot read that setting. `two-factor` hides itself when the
   * Application's policy is off.
   */
  sections?: readonly UserProfileSection[];
  /** Your sign-in page, linked once a password change or a sign-out has ended the session. */
  signInUrl?: string;
  /** Called when the user ended their own session here. Clear your session cookie. */
  onSessionEnded?: () => void;
  appearance?: AppearanceProp;
  className?: string;
}

function PasswordForm({ onChanged }: { onChanged: () => void }): React.JSX.Element {
  const id = React.useId();
  const call = useAccountCall();
  const task = useAccountTask();
  const current = React.useRef<HTMLInputElement>(null);
  const next = React.useRef<HTMLInputElement>(null);
  const wrongCurrent = task.error?.code === 'INVALID_CREDENTIALS';
  const refusedNew = task.error?.code?.startsWith('PASSWORD_') ?? false;
  const errorId = `${id}-error`;

  React.useEffect(() => {
    if (!task.error || task.running) return;
    (refusedNew ? next : current).current?.focus();
  }, [task.error, task.running, refusedNew]);

  return (
    <form
      method="post"
      className="rekey-stack"
      onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const currentPassword = String(form.get('currentPassword') ?? '');
        const newPassword = String(form.get('newPassword') ?? '');
        void task.run('password', async () => {
          await call((client, token) => client.changePassword(token, { currentPassword, newPassword }));
          onChanged();
        });
      }}
    >
      <TaskMessages task={task} errorId={errorId} />
      <TextField
        ref={current}
        label="Current password"
        name="currentPassword"
        type="password"
        required
        autoComplete="current-password"
        invalid={wrongCurrent}
        describedBy={describedBy(wrongCurrent && errorId)}
      />
      <TextField
        ref={next}
        label="New password"
        name="newPassword"
        type="password"
        required
        autoComplete="new-password"
        invalid={refusedNew}
        describedBy={describedBy(refusedNew && errorId, `${id}-hint`)}
      />
      <Muted id={`${id}-hint`}>Changing your password signs you out everywhere, here included.</Muted>
      <BusyButton
        type="submit"
        variant="primary"
        busy={task.running !== null}
        busyLabel="Changing…"
      >
        Change password
      </BusyButton>
    </form>
  );
}

function ProfileDetails({
  email,
  account,
  onEnded,
}: {
  email: string;
  account: ReturnType<typeof useAccountData<CurrentUserDto | null>>;
  onEnded: (message: string) => void;
}): React.JSX.Element {
  const cx = useCx();
  return (
    <ProfileSection title="Profile">
      <dl className="rekey-details">
        <dt className={cx('rekey-label', 'label')}>Email</dt>
        <dd>{email}</dd>
      </dl>
      {account.error && <LoadFailure error={account.error} reload={account.reload} />}
      {account.data?.hasPassword === true && (
        <PasswordForm onChanged={() => onEnded('Your password was changed. Sign in again with the new one.')} />
      )}
      {account.data?.hasPassword === false && <Muted>This account signs in without a password.</Muted>}
    </ProfileSection>
  );
}

function SessionEnded({ message, signInUrl }: { message: string; signInUrl?: string | undefined }): React.JSX.Element {
  const cx = useCx();
  const card = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    card.current?.focus();
  }, []);
  return (
    <div ref={card} tabIndex={-1} style={{ outline: 'none' }} className={cx('rekey-card', 'card')}>
      <Alert kind="info">{message}</Alert>
      {signInUrl && (
        <a className={cx('rekey-btn rekey-btn-primary', 'buttonPrimary')} href={signInUrl}>
          Sign in
        </a>
      )}
    </div>
  );
}

function UserProfileSections({
  email,
  sections,
  onEnded,
}: {
  email: string;
  sections: readonly UserProfileSection[];
  onEnded: (message: string) => void;
}): React.JSX.Element {
  const account = useAccountData((client, token) => client.getMe(token));
  return (
    <div className="rekey-stack rekey-profile">
      {sections.map((section) => {
        switch (section) {
          case 'profile':
            return <ProfileDetails key={section} email={email} account={account} onEnded={onEnded} />;
          case 'two-factor':
            return <TwoFactorSection key={section} />;
          case 'passkeys':
            if (account.data) return <PasskeysSection key={section} hasPassword={account.data.hasPassword} />;
            return (
              account.error &&
              !sections.includes('profile') && (
                <ProfileSection key={section} title="Passkeys">
                  <LoadFailure error={account.error} reload={account.reload} />
                </ProfileSection>
              )
            );
          case 'sessions':
            return <SessionsSection key={section} onEnded={onEnded} />;
        }
      })}
    </div>
  );
}

/**
 * The signed-in user's account settings: email and password, two-factor,
 * passkeys, and where they are signed in. Renders nothing when signed out.
 * Needs `publishableKey` and an access token on `<RekeyProvider>`.
 *
 * Changing the password, or signing out of this session, ends the session.
 * The component then says so, links `signInUrl`, and calls `onSessionEnded`.
 *
 * @example
 * ```tsx
 * <UserProfile signInUrl="/login" />
 * // Once passkeys are on for the Application:
 * <UserProfile sections={['profile', 'two-factor', 'passkeys', 'sessions']} signInUrl="/login" />
 * ```
 */
export function UserProfile({
  sections = DEFAULT_SECTIONS,
  signInUrl,
  onSessionEnded,
  appearance,
  className,
}: UserProfileProps): React.JSX.Element | null {
  const { user, refresh } = useRekeyContext();
  const [ended, setEnded] = React.useState<string | null>(null);
  const wasSignedOut = React.useRef(false);
  const signedIn = user !== null;

  React.useEffect(() => {
    if (signedIn && wasSignedOut.current) setEnded(null);
    wasSignedOut.current = !signedIn;
  }, [signedIn]);

  function endSession(message: string): void {
    setEnded(message);
    onSessionEnded?.();
    void refresh();
  }

  if (ended) {
    return (
      <Themed appearance={appearance} className={className}>
        <SessionEnded message={ended} signInUrl={signInUrl} />
      </Themed>
    );
  }
  if (!user) return null;
  return (
    <Themed appearance={appearance} className={className}>
      <UserProfileSections key={user.id} email={user.email} sections={sections} onEnded={endSession} />
    </Themed>
  );
}
