'use client';

/** The sessions section of `<UserProfile>`. */

import * as React from 'react';
import { useAccountCall, useAccountData, useAccountTask } from './account-access.js';
import type { EndUserSessionDto, RekeyBrowserClient } from './client.js';
import { BusyButton } from './form-parts.js';
import { ConfirmButton, LoadFailure, Muted, ProfileSection, TaskMessages, formatDay } from './profile-parts.js';
import { useCx } from './theme.js';

const PAGE = { limit: 100 };

const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

function deviceLabel(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device';
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? (system ? `A browser on ${system}` : 'Unknown device');
}

/** `createdAt` moves forward each time a session renews its tokens, so it reads as the last activity. */
function lastActive(session: EndUserSessionDto): string {
  return `Last active ${formatDay(session.createdAt)}`;
}

/** Ends every session but this one, a page at a time, until none is left or none can be ended. */
async function revokeOtherSessions(client: RekeyBrowserClient, accessToken: string): Promise<void> {
  for (;;) {
    const { items } = await client.listSessions(accessToken, PAGE);
    let ended = 0;
    for (const session of items.filter((s) => !s.current)) {
      if ((await client.revokeSession(accessToken, session.id)).revoked) ended += 1;
    }
    if (ended === 0) return;
  }
}

export function SessionsSection({ onEnded }: { onEnded: (message: string) => void }): React.JSX.Element {
  const cx = useCx();
  const call = useAccountCall();
  const sessions = useAccountData((client, token) => client.listSessions(token, PAGE));
  const task = useAccountTask();
  const [timesChanged, setTimesChanged] = React.useState(0);
  const items = sessions.data?.items ?? [];
  // With no row marked as this one, "all others" would sign the user out here too.
  const canEndOthers = items.some((s) => s.current) && items.some((s) => !s.current);

  async function showChange(): Promise<void> {
    await sessions.reload();
    setTimesChanged((n) => n + 1);
  }

  return (
    <ProfileSection title="Where you are signed in" focusKey={String(timesChanged)}>
      <TaskMessages task={task} />
      {sessions.error && <LoadFailure error={sessions.error} reload={sessions.reload} />}
      {!sessions.data && !sessions.error && <Muted>Loading…</Muted>}
      {items.length > 0 && (
        <ul aria-label="Your sessions" className="rekey-list rekey-stack">
          {items.map((session) => {
            const name = deviceLabel(session.userAgent);
            return (
              <li key={session.id} className="rekey-member-row">
                <div>
                  <div>
                    {name} {session.current && <span className={cx('rekey-badge', 'badge')}>This session</span>}
                  </div>
                  <Muted>
                    {lastActive(session)}
                    {session.ip && ` · IP address ${session.ip}`}
                  </Muted>
                </div>
                <div className="rekey-spacer">
                  <BusyButton
                    busy={task.running === session.id}
                    busyLabel="Signing out…"
                    disabled={task.running !== null}
                    aria-label={
                      session.current ? 'Sign out of this session' : `Sign out ${name}, last active ${formatDay(session.createdAt)}`
                    }
                    onClick={() => {
                      void task.run(session.id, async () => {
                        await call((client, token) => client.revokeSession(token, session.id));
                        if (session.current) return onEnded('You are signed out.');
                        await showChange();
                        return `${name} was signed out.`;
                      });
                    }}
                  >
                    Sign out
                  </BusyButton>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {canEndOthers && (
        <ConfirmButton
          label="Sign out all other sessions"
          question="Sign out everywhere but here? Every other browser and app will have to sign in again."
          confirmLabel="Sign out the others"
          busyLabel="Signing out…"
          busy={task.running === 'others'}
          disabled={task.running !== null}
          onConfirm={() =>
            task.run('others', async () => {
              try {
                await call(revokeOtherSessions);
              } finally {
                await showChange();
              }
              return 'Every other session was signed out.';
            })
          }
        />
      )}
    </ProfileSection>
  );
}
