/**
 * Signing in to this portal with the agent's Rekey panel session, for an
 * agent with no password (they joined with a provider, a passkey or an email
 * link) or who would rather not type one.
 *
 *   1. `GET /<slug>/session/start` makes a random state, keeps it in a cookie
 *      of this portal's (with the slug and where to go next), and sends the
 *      browser to the panel with only its hash (the binding).
 *   2. The panel, with its own session, asks the API for a one-time code bound
 *      to this slug and that hash, and answers with a page that POSTs the code
 *      to `/<slug>/session/handoff`.
 *   3. That route spends the code with the state from the cookie, stores the
 *      session it gets, and moves on to a clean URL.
 *
 * ## Threat model
 *
 * Who can have a code minted: the signed-in panel session of an operator who
 * may use the portal, for a binding the request names. Any site can send a
 * signed-in operator's browser to the panel's handoff page with a binding of
 * its choosing (a forced mint).
 *
 * Who can spend it: whoever presents it with a state whose hash is its
 * binding, within a minute, once. Every presentation spends it.
 *
 * A forced mint gains the attacker nothing. They know the state behind the
 * binding they chose, but never see the code: it is never in a URL (so not in
 * an access log, a log drain, a history entry or a Referer), only in the body
 * of the page the panel serves to the operator's own browser and of the POST
 * that browser makes to this portal. That browser does not hold the
 * attacker's state, and this portal spends every well-formed code it is
 * handed, with the browser's state or, without one, with a state that cannot
 * match (`unmatchableState`). The code is refused and gone in the same step.
 * A GET carrying a code is spent the same way and refused.
 *
 * Planting or removing the cookie gains nothing either. Without it, the code
 * is spent and refused. Over HTTPS the cookie is `__Host-` prefixed: the
 * browser takes it only from this origin, over a secure connection, with
 * `Path=/` and no `Domain`, so a sibling subdomain or a network attacker
 * cannot set one. Its value names the slug, and a cookie for another portal
 * spends the code without matching. The most another site can make a browser
 * do is start a fresh sign-in, with a state nobody else learns, which signs
 * that browser in as its own operator.
 *
 * Login CSRF (signing someone in as the attacker): a code the attacker mints
 * for their own account is bound to their own state, which the victim's
 * browser does not hold, so posting it there is refused.
 *
 * ## The cookie, and plain-HTTP development
 *
 * The code arrives in a POST from the panel, which may be another site, so
 * the cookie has to come along on a cross-site POST: `SameSite=None`, which
 * browsers accept only with `Secure`. Over HTTPS (whenever `cookieSecure()`
 * says so) it is `__Host-rk_support_handoff; Path=/; Secure; HttpOnly;
 * SameSite=None`.
 *
 * On plain HTTP, which `cookieSecure()` allows only for a loopback host
 * (`localhost`, `127.0.0.1`, ...) or with `REKEY_COOKIE_SECURE=false`,
 * neither `__Host-` nor `SameSite=None` can be had in every browser, so the
 * cookie is `rk_support_handoff; Path=/; HttpOnly; SameSite=Lax`. A Lax
 * cookie comes along on a POST from the same site, and the panel and the
 * portal on `localhost` are one site whatever their ports. So development
 * works when both are opened on the same host name (both `localhost`, not one
 * `localhost` and one `127.0.0.1`); otherwise the cookie stays behind and the
 * sign-in is refused, safely. Only the name the current request's mode
 * calls for is read, so a plain-named cookie is never honoured over HTTPS.
 *
 * Server-only.
 */

import { createHash, randomBytes } from 'node:crypto';
import { isSlug } from './session-refresh';

/** The name over HTTPS: only this origin can set it. */
export const HANDOFF_COOKIE_SECURE = '__Host-rk_support_handoff';
/** The name on plain-HTTP development, where `__Host-` cannot be used. */
export const HANDOFF_COOKIE_PLAIN = 'rk_support_handoff';

/** Long enough to sign in to the panel first, passkey or email link included. */
export const HANDOFF_COOKIE_MAX_AGE_SECONDS = 10 * 60;

/** The cookie's name for a request whose cookies are `Secure` (or not). */
export function handoffCookieName(secure: boolean): string {
  return secure ? HANDOFF_COOKIE_SECURE : HANDOFF_COOKIE_PLAIN;
}

export interface HandoffCookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: 'none' | 'lax';
  path: '/';
  maxAge: number;
}

/**
 * How the cookie is written. Also how it is cleared (with `maxAge: 0`): a
 * browser ignores a `__Host-` cookie, deletion included, that does not say
 * `Secure` and `Path=/`.
 *
 * @example
 * handoffCookieOptions(true);  // { httpOnly: true, secure: true, sameSite: 'none', path: '/', maxAge: 600 }
 * handoffCookieOptions(false); // { httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 600 }
 */
export function handoffCookieOptions(secure: boolean, maxAge: number = HANDOFF_COOKIE_MAX_AGE_SECONDS): HandoffCookieOptions {
  return { httpOnly: true, secure, sameSite: secure ? 'none' : 'lax', path: '/', maxAge };
}

/** A fresh state: 32 random bytes, base64url. */
export function newHandoffState(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * What a code is spent with when this browser holds no state for the portal:
 * a random value nobody has the hash of, so the code is spent and refused.
 */
export const unmatchableState: () => string = newHandoffState;

/**
 * What the panel and the API see of the state: its SHA-256, base64url, 43
 * characters. The API checks the state against it when the code is spent.
 *
 * @example
 * handoffBinding(state); // 'q1xY...' (43 characters)
 */
export function handoffBinding(state: string): string {
  return createHash('sha256').update(state).digest('base64url');
}

const STATE = /^[A-Za-z0-9_-]{43}$/;

export interface HandoffCookie {
  slug: string;
  state: string;
  next: string | null;
}

/**
 * The cookie's value: the portal it is for, the state, and where to go once
 * signed in. `next` is checked again by the caller when it is read back.
 *
 * @example
 * readHandoffCookie(handoffCookieValue('acme', s, '/acme/customers/eu_1')); // { slug: 'acme', state: s, next: '/acme/customers/eu_1' }
 */
export function handoffCookieValue(slug: string, state: string, next: string | null): string {
  // base64url: no `.`, `;` or `,` to get in the way of the separator or the cookie header.
  return next ? `${slug}.${state}.${Buffer.from(next, 'utf8').toString('base64url')}` : `${slug}.${state}`;
}

const NEXT = /^[A-Za-z0-9_-]{1,2048}$/;

/** The slug, state and `next` from the cookie, or null when it is absent or not one this app wrote. */
export function readHandoffCookie(raw: string | undefined): HandoffCookie | null {
  if (!raw) return null;
  const [slug, state, next, ...rest] = raw.split('.');
  if (rest.length > 0 || slug === undefined || state === undefined) return null;
  if (!isSlug(slug) || !STATE.test(state)) return null;
  if (next === undefined || !NEXT.test(next)) return { slug, state, next: null };
  return { slug, state, next: Buffer.from(next, 'base64url').toString('utf8') };
}

/** A one-time code as the API mints it. Anything else is not sent. */
export function isHandoffCode(value: unknown): value is string {
  return typeof value === 'string' && STATE.test(value);
}

export type HandoffSpent<T> =
  | { kind: 'session'; session: T; next: string | null }
  /** Nothing shaped like a code was presented, so nothing was spent. */
  | { kind: 'no-code' }
  /**
   * This browser holds no state for this portal. The code was presented all
   * the same, with a state that cannot match, so it is spent; `error` is what
   * the API answered (a refusal), or why it could not be asked.
   */
  | { kind: 'no-state'; error: unknown };

/**
 * Spend a presented code: with this browser's state when its cookie is for
 * this portal, and otherwise with one that cannot match, so that a code that
 * reached a browser which did not start the sign-in is gone either way.
 * `spend` calls the API; its refusals propagate, except in the second case.
 *
 * @example
 * const spent = await spendHandoff({ slug, code, cookie: readHandoffCookie(raw), spend: (body) => publicPost(path, body) });
 */
export async function spendHandoff<T>(args: {
  slug: string;
  code: unknown;
  cookie: HandoffCookie | null;
  spend: (body: { code: string; slug: string; state: string }) => Promise<T>;
}): Promise<HandoffSpent<T>> {
  if (!isHandoffCode(args.code)) return { kind: 'no-code' };
  const ours = args.cookie !== null && args.cookie.slug === args.slug ? args.cookie : null;
  if (ours === null) {
    try {
      await args.spend({ code: args.code, slug: args.slug, state: unmatchableState() });
      // Cannot happen: nobody holds that state's hash. Refused all the same.
      return { kind: 'no-state', error: null };
    } catch (error) {
      return { kind: 'no-state', error };
    }
  }
  const session = await args.spend({ code: args.code, slug: args.slug, state: ours.state });
  return { kind: 'session', session, next: ours.next };
}
