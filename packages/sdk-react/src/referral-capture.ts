import type { ReferralAttributionResultDto } from '@rekey.dev/shared-types';
import { RekeyError } from '@rekey.dev/shared-types/error';
import type { RekeyBrowserClient } from './client.js';

/** The first-party cookie that holds a referral token between the link and the sign-up. */
export const REFERRAL_COOKIE = 'rekey_ref';

function storedToken(): string | null {
  const pair = document.cookie.split('; ').find((c) => c.startsWith(`${REFERRAL_COOKIE}=`));
  return pair === undefined ? null : decodeURIComponent(pair.slice(REFERRAL_COOKIE.length + 1));
}

function storeToken(value: string, maxAgeSeconds: number): void {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${REFERRAL_COOKIE}=${encodeURIComponent(value)}; Max-Age=${maxAgeSeconds}; Path=/; SameSite=Lax${secure}`;
}

const answeredWith = (err: unknown, statuses: readonly number[]): boolean =>
  err instanceof RekeyError && err.statusCode !== undefined && statuses.includes(err.statusCode);

/**
 * Keep a partner's referral for the visitor, then credit it once they are
 * signed in. Call it on every page load:
 *
 * 1. With `?ref=<code>` in the address, it records the visit and keeps the
 *    signed token in the `rekey_ref` cookie until the program's window
 *    closes. In a first-touch program a token already kept stays; in a
 *    last-touch program the newer link replaces it. A code that does not
 *    work, or a visitor over the rate limit, is ignored.
 * 2. With `accessToken` and a kept token, it credits the signed-in user and
 *    deletes the cookie. A token the API refuses as invalid is deleted too;
 *    any other failure keeps it for the next load and throws. Resolves what
 *    the API answered, or `null` when there was nothing to send.
 *
 * In Next.js the access token is in an httpOnly cookie the page cannot read:
 * call it without one, and credit the user on the server with
 * `attributeReferral` from `@rekey.dev/nextjs/server`.
 *
 * @example
 * ```tsx
 * useEffect(() => {
 *   void captureReferral(client, accessToken);
 * }, [accessToken]);
 * ```
 */
export async function captureReferral(
  client: RekeyBrowserClient,
  accessToken?: string | null,
): Promise<ReferralAttributionResultDto | null> {
  const code = new URLSearchParams(location.search).get('ref');
  if (code) {
    try {
      const { token, expiresAt, attributionModel } = await client.recordReferralClick(code);
      if (attributionModel === 'LAST_TOUCH' || storedToken() === null) {
        storeToken(token, Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)));
      }
    } catch (err) {
      if (!answeredWith(err, [400, 404, 429])) throw err;
    }
  }

  const token = storedToken();
  if (!accessToken || token === null) return null;
  try {
    const result = await client.attributeReferral(accessToken, { token });
    storeToken('', 0);
    return result;
  } catch (err) {
    if (!answeredWith(err, [400])) throw err;
    storeToken('', 0);
    return { attributed: false };
  }
}
