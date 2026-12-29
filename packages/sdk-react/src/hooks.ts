'use client';

/**
 * Public hooks. Idiomatic React with a familiar shape, so developers (and AI
 * agents) recognise them immediately.
 */

import type { EndUserDto } from '@rekey.dev/shared-types';
import type { RekeyBrowserClient } from './client.js';
import { useRekeyContext } from './context.js';

/**
 * The current end-user, or `null` if signed out. Check `user` for null first,
 * then TypeScript narrows the type.
 *
 * @example
 * ```tsx
 * const { user, loading } = useUser();
 * if (loading) return <Spinner />;
 * // Narrow on `user`, not `signedIn`, the boolean is a sibling field and
 * // does not narrow the union for TypeScript.
 * if (!user) return <a href="/sign-in">Sign in</a>;
 * return <p>Hi {user.email}</p>;
 * ```
 */
export function useUser(): {
  user: EndUserDto | null;
  signedIn: boolean;
  loading: boolean;
} {
  const ctx = useRekeyContext();
  return { user: ctx.user, signedIn: ctx.signedIn, loading: ctx.loading };
}

/**
 * The provider's API client, the user's access token, and a manual refresh.
 *
 * `getAccessToken()` resolves a token that is not about to expire when the
 * provider has `refreshUrl` or `getToken`, and the `accessToken` prop as it is
 * otherwise. Calls made through this `client` are also retried once with a
 * fresh token when the API refuses an expired one.
 *
 * `refresh()` re-fetches the user, usually after a sign-in or sign-out
 * round-trip the customer's server handled.
 *
 * @example
 * ```tsx
 * const { client, getAccessToken } = useRekey();
 * async function loadPayments() {
 *   const token = await getAccessToken();
 *   return token ? client.listPayments(token) : null;
 * }
 * ```
 */
export function useRekey(): {
  refresh: () => Promise<void>;
  getAccessToken: () => Promise<string | null>;
  client: RekeyBrowserClient;
} {
  const ctx = useRekeyContext();
  return { refresh: ctx.refresh, getAccessToken: ctx.getAccessToken, client: ctx.client };
}
