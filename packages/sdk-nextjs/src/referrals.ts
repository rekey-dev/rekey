import { cookies } from 'next/headers';
import { RekeyError, type ReferralAttributionResultDto } from '@rekey.dev/node';
import { REFERRAL_COOKIE } from './cookies.js';
import { visitorClient } from './server.js';

/**
 * Server action or route handler: credit a new user to the partner whose
 * link brought them, from the `rekey_ref` cookie that `captureReferral` from
 * `@rekey.dev/react` kept, then delete the cookie. Call it right after sign-up,
 * with the new user's id. Resolves `null` when there is no cookie.
 *
 * A token the API refuses as invalid is deleted and resolves
 * `{ attributed: false }`; any other failure throws and keeps the cookie, so
 * catch it if a sign-up must not fail over a referral. Uses `REKEY_SECRET`,
 * which needs `billing:write` (`*` keys hold it).
 *
 * @example
 * ```ts
 * // app/sign-up/actions.ts
 * 'use server';
 * import { attributeReferral, signUp } from '@rekey.dev/nextjs/server';
 *
 * export async function register(formData: FormData) {
 *   const { user } = await signUp({ email: String(formData.get('email')), password: String(formData.get('password')) });
 *   await attributeReferral(user.id).catch(() => null);
 * }
 * ```
 */
export async function attributeReferral(endUserId: string): Promise<ReferralAttributionResultDto | null> {
  const jar = await cookies();
  const token = jar.get(REFERRAL_COOKIE)?.value;
  if (!token) return null;
  try {
    const result = await (await visitorClient()).referrals.attribute({ endUserId, token });
    jar.delete(REFERRAL_COOKIE);
    return result;
  } catch (err) {
    if (!(err instanceof RekeyError && err.statusCode === 400)) throw err;
    jar.delete(REFERRAL_COOKIE);
    return { attributed: false };
  }
}
