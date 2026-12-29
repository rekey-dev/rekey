import 'server-only';
import { clearMfaChallenge, clearSession, getRefreshToken, portalClientFor, rememberSignInReturn } from './session';
import type { SignInReturn } from './sign-in-return';

/** Ends the session and remembers the page the next sign-in comes back to. Server Actions only. */
export async function signOutToReturn(slug: string, page: SignInReturn | null): Promise<void> {
  const [client, refresh] = await Promise.all([portalClientFor(slug), getRefreshToken()]);
  if (client && refresh) await client.signOut(refresh).catch(() => undefined);
  await clearSession(slug);
  await clearMfaChallenge(slug);
  if (page) await rememberSignInReturn(slug, page);
}
