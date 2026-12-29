/**
 * The page where a customer types the code a CLI or TV shows, and the code it
 * carries. Pure and runtime-neutral: the page and its actions read it.
 */

import { signInReturnPage } from './sign-in-return';

/**
 * The eight letters of a user code however they were typed, or null when they
 * cannot be one.
 *
 * @example
 * userCodeOf('wdjb-mjht'); // 'WDJBMJHT'
 * userCodeOf('hello'); // null
 */
export function userCodeOf(typed: unknown): string | null {
  if (typeof typed !== 'string' || typed.length > 64) return null;
  const code = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code && signInReturnPage(`activate:${code}`) ? code : null;
}

/** @example activatePath('acme', 'WDJBMJHT'); // '/acme/activate?user_code=WDJBMJHT' */
export function activatePath(slug: string, code: string | null): string {
  return code ? `/${slug}/activate?user_code=${code}` : `/${slug}/activate`;
}

/** @example activateSignInPath('acme', null); // '/acme/login?return=activate' */
export function activateSignInPath(slug: string, code: string | null): string {
  return `/${slug}/login?return=${encodeURIComponent(code ? `activate:${code}` : 'activate')}`;
}
