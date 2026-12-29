'use client';

/**
 * RekeyProvider, wraps the app, exposes user + signed-in state.
 *
 * Two ways to feed it:
 *   1. Initial user + access token from your SSR (Next.js App Router server
 *      component): `<RekeyProvider initialUser={...} accessToken={...}>`, the
 *      first render needs no fetch.
 *   2. Fetch on mount: pass only `accessToken`, the provider calls
 *      getCurrentUser on mount + on token change.
 *
 * An access token lives about 15 minutes. With `refreshUrl` or `getToken` the
 * provider replaces it before it expires, from the developer's own server: the
 * refresh token stays in that server's httpOnly cookie and never comes here.
 *
 * Other auth state changes (sign-in, sign-out) are usually handled by the
 * customer's server. Components here read from the context, so they reflect
 * whatever the server says about the user on the next page load.
 */

import * as React from 'react';
import type { EndUserDto } from '@rekey.dev/shared-types';
import { RekeyError } from '@rekey.dev/shared-types/error';
import { AccessTokenSession, tokenFromUrl, type GetToken } from './access-token-session.js';
import { RekeyBrowserClient } from './client.js';

export interface RekeyContextValue {
  user: EndUserDto | null;
  signedIn: boolean;
  loading: boolean;
  client: RekeyBrowserClient;
  /** Manual refresh, re-fetch the current user. Useful after sign-in. */
  refresh: () => Promise<void>;
  /**
   * The user's access token, or `null` when signed out. With `getToken` or
   * `refreshUrl` it is refreshed first when it is about to expire.
   */
  getAccessToken: () => Promise<string | null>;
}

const Ctx = React.createContext<RekeyContextValue | null>(null);

export interface RekeyProviderProps {
  children: React.ReactNode;
  apiUrl: string;
  /**
   * Publishable key (`rp_pub_…`) for this Application. Enables the bootstrap
   * auth methods (sign-in/up, magic-link, passkey, license verify, plans) so a
   * browser-only app needs no backend. Safe to ship in client code, it only
   * identifies the app. Omit only if you sign users in server-side and just
   * read the current user here via `accessToken`.
   */
  publishableKey?: string;
  /** Pre-fetched user to seed initial render (typical SSR pattern). */
  initialUser?: EndUserDto | null;
  /** Token to use for client-side calls. Provider re-fetches user when this changes. */
  accessToken?: string | null;
  /**
   * Override the current-user endpoint. Defaults to `/api/v1/auth/me`, which
   * takes the user token alone (no Application key), so no proxy route is
   * needed. Set this only when you front Rekey with your own passthrough.
   */
  meEndpoint?: string;
  /**
   * Your own endpoint that returns a fresh access token. The provider POSTs to
   * it with cookies about a minute before the token expires, and once when the
   * API refuses the token. Answer `{ accessToken }`, or 401 when there is no
   * session. Keep the refresh token in your httpOnly cookie; never return it.
   */
  refreshUrl?: string;
  /**
   * The same as `refreshUrl`, as a function: resolve a fresh access token, or
   * `null` when the user is signed out. Rejecting means "could not tell" and
   * keeps the user signed in. Wins over `refreshUrl`.
   */
  getToken?: GetToken;
  /**
   * Called when a refresh finds the session is over, after the provider has
   * switched to signed out. Not called for a visitor who never had a session.
   */
  onSignedOut?: () => void;
}

export function RekeyProvider({
  children,
  apiUrl,
  publishableKey,
  initialUser = null,
  accessToken: accessTokenProp,
  meEndpoint,
  refreshUrl,
  getToken,
  onSignedOut,
}: RekeyProviderProps): React.JSX.Element {
  const accessToken = accessTokenProp || null;
  const canRefresh = getToken !== undefined || refreshUrl !== undefined;
  const asksForFirstToken = canRefresh && accessTokenProp === undefined;

  const [user, setUser] = React.useState<EndUserDto | null>(initialUser);
  const [loading, setLoading] = React.useState<boolean>(
    initialUser === null && (Boolean(accessToken) || asksForFirstToken),
  );

  const latest = React.useRef({ user, refreshUrl, getToken, onSignedOut });
  latest.current = { user, refreshUrl, getToken, onSignedOut };
  const loadingUser = React.useRef(false);
  const latestLoad = React.useRef(0);
  const renewed = React.useRef<() => void>(() => undefined);

  const session = React.useMemo(() => {
    if (!canRefresh) return null;
    return new AccessTokenSession({
      token: accessToken,
      askWhenEmpty: asksForFirstToken,
      getToken: async () => {
        const source = latest.current;
        if (source.getToken) return source.getToken();
        return source.refreshUrl === undefined ? null : tokenFromUrl(source.refreshUrl)();
      },
      onEnded: (hadToken) => {
        latestLoad.current += 1;
        loadingUser.current = false;
        const wasSignedIn = hadToken || latest.current.user !== null;
        setUser(null);
        setLoading(false);
        if (wasSignedIn) latest.current.onSignedOut?.();
      },
      onRenewed: () => renewed.current(),
    });
  }, [canRefresh, accessToken, asksForFirstToken]);
  const currentSession = React.useRef(session);
  currentSession.current = session;

  const client = React.useMemo(
    () =>
      new RekeyBrowserClient({
        apiUrl,
        ...(publishableKey !== undefined && { publishableKey }),
        onAccessTokenRejected: async (rejected) =>
          (await currentSession.current?.replaceRejected(rejected)) ?? null,
      }),
    [apiUrl, publishableKey],
  );

  const getAccessToken = React.useCallback(
    async (): Promise<string | null> => (session ? session.current() : accessToken),
    [session, accessToken],
  );

  const loadUser = React.useCallback(async (readToken: () => Promise<string | null>): Promise<void> => {
    const load = (latestLoad.current += 1);
    const superseded = (): boolean => load !== latestLoad.current;
    loadingUser.current = true;
    setLoading(true);
    try {
      const token = await readToken();
      const loaded = token ? await client.getCurrentUser(token, meEndpoint) : null;
      if (!superseded()) setUser(loaded);
    } catch (err) {
      // ONLY the API saying this token is no good clears the user. Anything
      // else keeps whatever we already had, which on a server-rendered page is
      // the `initialUser` the server resolved from an httpOnly cookie.
      //
      // This used to clear on every failure, and the failure it hit in practice
      // was not an expired token. A host origin missing from the Application's
      // allowlist makes this browser fetch fail CORS on every mount, so a page
      // that rendered signed-in on the server flipped to signed-out the instant
      // it hydrated. `<SignedIn>` vanished, `<SignedOut>` appeared, and the
      // operator saw a sign-in prompt on a page they were signed into. A dropped
      // request is not a verdict about a session, and treating it as one turns
      // any transient outage into a fleet-wide sign-out.
      //
      // Keeping a stale user costs nothing dangerous: this state drives what the
      // UI shows, never what the API grants. Every request still carries the
      // token and the API is still the one that decides.
      if (!superseded() && err instanceof RekeyError && (err.statusCode === 401 || err.statusCode === 403)) {
        setUser(null);
      }
    } finally {
      if (!superseded()) {
        loadingUser.current = false;
        setLoading(false);
      }
    }
  }, [client, meEndpoint]);

  renewed.current = () => {
    if (latest.current.user === null && !loadingUser.current) void loadUser(getAccessToken);
  };

  const refresh = React.useCallback(async (): Promise<void> => {
    if (session) return loadUser(() => session.currentAfterSignIn());
    if (accessToken) return loadUser(getAccessToken);
    setUser(null);
    setLoading(false);
  }, [session, accessToken, loadUser, getAccessToken]);

  React.useEffect(() => {
    const stop = session?.start();
    if (session && accessToken === null && !asksForFirstToken) {
      setUser(null);
      setLoading(false);
    } else {
      void refresh();
    }
    return stop;
  }, [session, accessToken, asksForFirstToken, refresh]);

  const value: RekeyContextValue = React.useMemo(
    () => ({ user, signedIn: user !== null, loading, client, refresh, getAccessToken }),
    [user, loading, client, refresh, getAccessToken],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Internal. The context when a `<RekeyProvider>` is mounted, else `null`. */
export function useOptionalRekeyContext(): RekeyContextValue | null {
  return React.useContext(Ctx);
}

/** Internal, use the public hooks instead. */
export function useRekeyContext(): RekeyContextValue {
  const ctx = React.useContext(Ctx);
  if (!ctx) {
    throw new Error(
      '@rekey.dev/react: hooks must be used inside <RekeyProvider>. Wrap your app at the root.',
    );
  }
  return ctx;
}
