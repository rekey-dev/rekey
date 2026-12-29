'use client';

/** How the sections of `<UserProfile>` call the API as the signed-in user. */

import * as React from 'react';
import { RekeyError } from '@rekey.dev/shared-types/error';
import type { RekeyBrowserClient } from './client.js';
import { useRekeyContext } from './context.js';
import { toFormError, type FormError } from './form-parts.js';
import { isPasskeyPromptDismissed } from './webauthn.js';

export type AccountCall = <T>(request: (client: RekeyBrowserClient, accessToken: string) => Promise<T>) => Promise<T>;

/** Runs a request with the user's current access token, and rejects when there is none. */
export function useAccountCall(): AccountCall {
  const { client, getAccessToken } = useRekeyContext();
  return React.useCallback(
    async (request) => {
      const accessToken = await getAccessToken();
      if (!accessToken) {
        throw new RekeyError({ code: 'USER_TOKEN_INVALID', message: 'Your session has ended. Sign in again.' });
      }
      return request(client, accessToken);
    },
    [client, getAccessToken],
  );
}

/** One thing read from the API on mount. A failed reload keeps what was loaded before. */
export function useAccountData<T>(
  request: (client: RekeyBrowserClient, accessToken: string) => Promise<T>,
): { data: T | null; error: FormError | null; reload: () => Promise<void> } {
  const call = useAccountCall();
  const latest = React.useRef(request);
  latest.current = request;
  const [data, setData] = React.useState<T | null>(null);
  const [error, setError] = React.useState<FormError | null>(null);
  const newestLoad = React.useRef(0);
  const reload = React.useCallback(async () => {
    const load = (newestLoad.current += 1);
    try {
      const loaded = await call(latest.current);
      if (load !== newestLoad.current) return;
      setData(loaded);
      setError(null);
    } catch (err) {
      if (load === newestLoad.current) setError(toFormError(err));
    }
  }, [call]);
  React.useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, reload };
}

export interface AccountTask {
  /** The name of the task that is running, or null. */
  running: string | null;
  error: FormError | null;
  /** What the last task did, for a status message. */
  done: string | null;
  run: (name: string, work: () => Promise<string | void>) => Promise<void>;
  clear: () => void;
}

/** One change at a time: `work` resolves the sentence to show when it is done. */
export function useAccountTask(): AccountTask {
  const [running, setRunning] = React.useState<string | null>(null);
  const [error, setError] = React.useState<FormError | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const working = React.useRef(false);
  const clear = React.useCallback(() => {
    setError(null);
    setDone(null);
  }, []);
  const run = React.useCallback<AccountTask['run']>(
    async (name, work) => {
      if (working.current) return;
      working.current = true;
      setRunning(name);
      clear();
      try {
        setDone((await work()) ?? null);
      } catch (err) {
        if (!isPasskeyPromptDismissed(err)) setError(toFormError(err));
      } finally {
        working.current = false;
        setRunning(null);
      }
    },
    [clear],
  );
  return { running, error, done, run, clear };
}
