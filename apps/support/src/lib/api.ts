/**
 * Support portal API client, calls the operator surface (`/api/v1/tenant/*`).
 *
 * Two cookies, both httpOnly + SameSite=Lax (see `setSessionCookies` for why
 * not Strict) + Secure whenever the request wasn't plain-HTTP loopback:
 *   - rekey_support_access , short-lived operator JWT (OPERATOR_ACCESS_TOKEN_TTL_SECONDS on the API)
 *   - rekey_support_refresh, long-lived opaque token (OPERATOR_REFRESH_TOKEN_TTL_DAYS)
 *
 * The names differ from the operator panel's so the two apps can sit under one
 * parent domain without one signing the other out.
 *
 * Auto-refresh on 401: when the access token expires, a Server Action or
 * Route Handler exchanges the refresh token, rotates cookies, and retries the
 * original request once. A Server Component render cannot write cookies, so it
 * never refreshes; it redirects through `/session/refresh` (see
 * `lib/session-refresh.ts` for why spending the token there is dangerous).
 * If even refresh fails, both cookies are cleared and the user lands on the
 * portal's sign-in page with `reason=expired`. A 429 or 503 is not a failure of either kind: it
 * throws a retryable busy error instead (see `lib/api-busy.ts`).
 *
 * Server-only module, never import from a client component.
 */

import { createHash } from 'node:crypto';
import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cookieSecure } from './cookie-secure';
import { CLIENT_IP_SOURCE_HEADER, clientIpFrom } from '@/lib/client-ip';
import { DEFAULT_RETRY_AFTER_SECONDS, busyDigest, isApiBusyStatus, parseRetryAfter } from '@/lib/api-busy';
import { neverConnected } from '@rekey.dev/shared-types/transport';
import {
  RACED_COOKIE,
  RACED_MARK_MAX_AGE_SECONDS,
  REFRESH_RACED_CODE,
  RETURN_TO_HEADER,
  SESSION_INTERRUPTED_REASON,
  isGatewayFailure,
  loginPathFor,
  mayRotateFrom,
  racedMark,
  refreshRouteFor,
  slugOfPath,
  wasIssuedRecently,
} from '@/lib/session-refresh';

export const ACCESS_COOKIE = 'rekey_support_access';
export const REFRESH_COOKIE = 'rekey_support_refresh';

interface ErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    fix?: string;
    docs?: string;
    requestId?: string;
    retryAfterSeconds?: number;
    details?: Record<string, unknown>;
  };
}

export class SupportApiError extends Error {
  public readonly code: string;
  public readonly fix: string | undefined;
  public readonly statusCode: number;
  public readonly requestId: string | undefined;
  /** Set on a 429 / 503: how long the API asked us to wait. */
  public readonly retryAfterSeconds: number | undefined;
  /** Code-specific context the API documents per code, such as `portalName` on SUPPORT_PORTAL_DISABLED. */
  public readonly details: Record<string, unknown> | undefined;
  /**
   * Set only on a busy error (429 / 503), and deliberately: it is the one
   * field Next forwards to a client error boundary in production. See
   * `lib/api-busy.ts`.
   */
  public readonly digest: string | undefined;
  constructor(args: {
    code: string;
    message: string;
    fix?: string;
    statusCode: number;
    requestId?: string;
    retryAfterSeconds?: number;
    details?: Record<string, unknown>;
  }) {
    super(args.message);
    this.name = 'SupportApiError';
    this.code = args.code;
    this.fix = args.fix;
    this.statusCode = args.statusCode;
    this.requestId = args.requestId;
    this.retryAfterSeconds = args.retryAfterSeconds;
    this.details = args.details;
    this.digest =
      isApiBusyStatus(args.statusCode) && args.retryAfterSeconds !== undefined
        ? busyDigest(args.statusCode, args.retryAfterSeconds)
        : undefined;
  }
}

/**
 * The API answered "not now" (429 rate limited, 503 dependency down) rather
 * than "no". Retrying later will work; nothing about the request or the
 * session is wrong.
 */
export function isApiBusy(err: unknown): err is SupportApiError {
  return err instanceof SupportApiError && isApiBusyStatus(err.statusCode) && err.retryAfterSeconds !== undefined;
}

/**
 * For the `.catch(() => [])` reads: fall back on a real failure, but let a busy
 * API through to the error boundary.
 *
 * A secondary read that fails renders an empty list, which is fine when the
 * list is decoration and a lie when it is a claim about the account ("no API
 * keys", "no plans"). A 429 is the case where that lie was most common, since
 * the rate limit trips on exactly the reads a page makes in parallel, and it
 * is also the case with a correct answer: wait and retry. So a busy error is
 * rethrown, and `(authed)/error.tsx` shows "the API is busy, retrying in Ns"
 * instead of an empty section that looks like data.
 */
export function unlessBusy<T>(fallback: () => T): (err: unknown) => T {
  return (err) => {
    if (isApiBusy(err)) throw err;
    return fallback();
  };
}

function busyError(status: number, retryAfterSeconds: number, envelope?: ErrorEnvelope['error']): SupportApiError {
  const limited = status === 429;
  return new SupportApiError({
    code: envelope?.code ?? (limited ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE'),
    message:
      envelope?.message ??
      (limited
        ? 'The Rekey API is rate limiting this support portal.'
        : 'The Rekey API is temporarily unavailable.'),
    fix: envelope?.fix ?? `Retry in ${retryAfterSeconds}s.`,
    statusCode: status,
    retryAfterSeconds,
    ...(envelope?.requestId ? { requestId: envelope.requestId } : {}),
  });
}

/**
 * What `fetch` threw, as the error to raise for it.
 *
 * A connection that was never made (refused, no DNS answer, a connect
 * timeout) is the API not listening, which is what every API restart looks
 * like from here. No byte of the request left this process, so nothing was
 * applied and the same request will work shortly: a busy error, exactly as if
 * a proxy had answered 503 for it. Anything else is returned unchanged.
 */
function fetchFailure(err: unknown): unknown {
  return neverConnected(err) ? busyError(503, DEFAULT_RETRY_AFTER_SECONDS) : err;
}

function apiUrl(): string {
  const url = process.env.REKEY_URL;
  if (!url) {
    throw new SupportApiError({
      code: 'SUPPORT_API_URL_MISSING',
      message: 'REKEY_URL is not set on the support portal deployment.',
      fix: 'Set REKEY_URL=https://your-rekey.example.com in the support portal environment.',
      statusCode: 500,
    });
  }
  return url.replace(/\/$/, '');
}

/**
 * Forward the operator's real client IP to the API. The browser→portal→API hop
 * otherwise hides it, the API sees the support portal container's address (10.x inside
 * Docker), which is what ends up in the audit log / session list and what the
 * API's per-IP sign-in and refresh limits key on. Exactly one address, chosen
 * by `middleware.ts` from `SUPPORT_TRUSTED_PROXIES` and `SUPPORT_PROXY_SECRET` (see
 * `client-ip.ts` for why nothing but the configured proxy may choose it).
 * Best-effort: returns {} if headers aren't available.
 */
async function forwardedClientHeaders(): Promise<Record<string, string>> {
  try {
    const h = await headers();
    // Already reduced to one trusted address by `middleware.ts`.
    const ip = clientIpFrom(h.get('x-forwarded-for'));
    return ip ? { 'x-forwarded-for': ip } : {};
  } catch {
    return {};
  }
}

export const CALLER_SECRET_HEADER = 'x-rekey-caller-secret';

export const CLIENT_IP_HEADER = 'x-rekey-client-ip';

/**
 * Every server-side request header that identifies the support portal to the API as a
 * caller, beyond the operator's own token: the one validated client IP in
 * `X-Forwarded-For`, and, when `INTERNAL_CALLER_SECRET` is set,
 * `X-Rekey-Caller-Secret` plus `X-Rekey-Client-Ip` (the visitor, only when
 * the middleware validated one).
 *
 * The secret lets the API believe the forwarded IP whatever network path the
 * call took. On Rekey Cloud the support portal reaches the API through its public
 * origin (Cloudflare, then Traefik), so without it the API sees the support portal
 * host's egress address for every operator.
 *
 * Only ever sent to `REKEY_URL`: every caller of this builds its URL from
 * `apiUrl()` or `REKEY_URL`. It is read from the server environment at request
 * time (no `NEXT_PUBLIC_` prefix, so never inlined into a client bundle),
 * never returned from a render, and never logged. Unset sends nothing extra.
 */
export async function apiCallerHeaders(): Promise<Record<string, string>> {
  const secret = process.env.INTERNAL_CALLER_SECRET?.trim();
  const forwarded = await forwardedClientHeaders();
  if (!secret) return forwarded;
  // With the secret, the API reads the visitor from `X-Rekey-Client-Ip`, not
  // from `X-Forwarded-For`, which the proxies between here and the API append
  // to. Sent only when the middleware vouched for the address as the
  // visitor's; otherwise omitted, never the support portal's own, a proxy's, or a
  // placeholder.
  const visitor = await validatedVisitorIp();
  return {
    ...forwarded,
    [CALLER_SECRET_HEADER]: secret,
    ...(visitor ? { [CLIENT_IP_HEADER]: visitor } : {}),
  };
}

async function validatedVisitorIp(): Promise<string | null> {
  try {
    const h = await headers();
    const source = h.get(CLIENT_IP_SOURCE_HEADER);
    if (source !== 'peer' && source !== 'proxy') return null;
    return clientIpFrom(h.get('x-forwarded-for'));
  } catch {
    return null;
  }
}

const ONE_DAY = 60 * 60 * 24;

/** Seconds until an ISO instant, floored at one minute; null when absent or unparseable. */
function secondsUntil(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - Date.now();
  if (Number.isNaN(ms)) return null;
  return Math.max(60, Math.floor(ms / 1000));
}

/** The `exp` claim of a JWT, read without verifying (cookie lifetime only). */
function jwtExpiryIso(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? new Date(payload.exp * 1000).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cookie lifetimes for a session, from the auth response's expiries. Shared
 * with the route handlers (magic link, OAuth callback, cloud handoff) that set
 * cookies on a Response rather than through `cookies()`.
 */
export function sessionCookieMaxAges(result: {
  accessToken: string;
  accessTokenExpiresAt?: string;
  refreshTokenExpiresAt?: string;
}): { access: number; refresh: number } {
  return {
    access: secondsUntil(result.accessTokenExpiresAt ?? jwtExpiryIso(result.accessToken)) ?? 60 * 15,
    refresh: secondsUntil(result.refreshTokenExpiresAt) ?? ONE_DAY * 30,
  };
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  /**
   * From the auth response. The API's lifetimes are deployment settings
   * (OPERATOR_*_TTL), so the cookies follow what the API says rather than a
   * constant of their own; without them the access cookie follows the JWT's
   * own expiry and the refresh cookie falls back to 30 days.
   */
  accessTokenExpiresAt?: string;
  refreshTokenExpiresAt?: string;
}

/** Anything cookies can be set on: the `cookies()` jar, or a response's. */
interface CookieSink {
  set(name: string, value: string, options: { httpOnly: boolean; sameSite: 'lax'; secure: boolean; path: string; maxAge: number }): unknown;
}

export async function setSessionCookies(args: SessionTokens): Promise<void> {
  await writeSessionCookies(await cookies(), args);
}

/**
 * The session cookies, written to `sink`. The refresh route writes them onto
 * its own redirect response, so the new pair travels with the redirect.
 */
export async function writeSessionCookies(jar: CookieSink, args: SessionTokens): Promise<void> {
  const secure = await cookieSecure();
  const { access: accessMaxAge, refresh: refreshMaxAge } = sessionCookieMaxAges(args);
  // `lax`, not `strict`: an agent opens this portal from a link in a ticket
  // or a chat, which is a top-level cross-site navigation, and `strict` would
  // withhold the session on it so they looked signed out. `lax` sends the
  // session on top-level GET navigations and still withholds it on cross-site
  // POST and subresource requests (the CSRF surface). Next server actions
  // carry their own origin check.
  jar.set(ACCESS_COOKIE, args.accessToken, {
    httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: accessMaxAge,
  });
  jar.set(REFRESH_COOKIE, args.refreshToken, {
    httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: refreshMaxAge,
  });
}

export async function clearSessionCookies(): Promise<void> {
  const jar = await cookies();
  jar.delete(ACCESS_COOKIE);
  jar.delete(REFRESH_COOKIE);
}

/**
 * Best-effort cookie clear: doesn't throw if called from a server component
 * (Next 15 forbids cookie writes outside server actions / route handlers).
 * Used inside the `api()` 401 handler, if we can't clear inline, the
 * /sign-out redirect picks up and a Route Handler does it.
 */
async function clearSessionCookiesSafe(): Promise<boolean> {
  try {
    await clearSessionCookies();
    return true;
  } catch {
    return false;
  }
}

/**
 * Can this context write cookies?
 *
 * Next seals the cookie jar outside a Server Action or Route Handler; `set` and
 * `delete` both throw there. The probe deletes a cookie nobody sets, which is
 * harmless when it succeeds and tells us where we are when it does not. Same
 * probe as `canWriteCookies` in `@rekey.dev/nextjs/server`.
 *
 * This has to be asked BEFORE refreshing, not after. The API rotates the
 * refresh token on every use and reads a replay of a rotated token as theft:
 * `REFRESH_TOKEN_REUSED`, every session the operator has, on every device,
 * revoked. Refreshing where the new pair cannot be stored leaves the browser
 * holding the spent token, and its next request is that replay.
 */
export async function canWriteCookies(jar: Awaited<ReturnType<typeof cookies>>): Promise<boolean> {
  try {
    jar.delete(PROBE_COOKIE);
    return true;
  } catch {
    return false;
  }
}

/** Deleting a cookie nothing ever sets. */
const PROBE_COOKIE = '__rekey_support_probe';

/**
 * Refresh exchanges IN FLIGHT, keyed by a SHA-256 digest of the refresh token
 * being spent (never the token itself).
 *
 * Refresh tokens rotate and are single-use: the first exchange invalidates the
 * presented token, so a second concurrent exchange of the SAME token is
 * refused. Every RSC on a page calls `api()` independently, so a navigation
 * after the access token expires fires several 401s at once and each one tried
 * to refresh. One won; the rest were told their token was already spent and
 * bounced the operator to the sign-in page, discarding whatever they
 * had typed. Observed live: 5 of 8 refreshes in a 40-minute session returned
 * 401, with pairs landing in the same millisecond. Concurrent callers now wait
 * on the one exchange.
 *
 * An entry is deleted the moment its exchange settles. A request that arrives
 * after that (a second tab, a prefetch sent before the new cookie landed) goes
 * to the API with the token it holds, and the API decides: a token it rotated
 * moments ago is `REFRESH_TOKEN_RACED`, refused with nothing revoked, and the
 * raced handling retries with whatever the browser holds by then. This map
 * used to keep a settled pair for ten seconds and hand it to any later request
 * presenting the spent cookie, which re-issued a live session to a copy of
 * that cookie without the API ever seeing the request.
 *
 * Keyed per token rather than a bare module-level promise: two different
 * tokens (different operators, or a stale tab) must not share an exchange.
 */
const refreshExchanges = new Map<string, Promise<RefreshOutcome>>();

/**
 * What a refresh attempt came to.
 *
 *   - `ok`: the API rotated the pair. The caller must persist `tokens`.
 *   - `failed`: the session is over (refresh refused, or no refresh cookie).
 *     The caller signs the operator out. `interrupted` is set when the token
 *     may have been spent rather than refused (see below), so sign-in can say
 *     the session was interrupted instead of expired.
 *   - `busy`: the token is unspent and the session intact, so nothing is
 *     cleared. Three cases:
 *       - the API said 429. The refresh route's limiter sets no hook, so it
 *         answers at `onRequest`, before the refresh handler runs and before
 *         the body is even parsed. Signing out here turned "the API is
 *         briefly overloaded" into "every operator on this deployment is
 *         logged out";
 *       - a 502, 503 or 504 with no Rekey error envelope: a proxy answering
 *         for an API that is not listening, which is every API redeploy. The
 *         request never reached the API.
 *       - a connection that was never made: refused, a failed DNS lookup,
 *         or a connect timeout. Self-hosted, the support portal talks to the API
 *         container directly, so this is what every redeploy looks like.
 *
 * Everything else that is not a success stays `failed`, a 503 the API itself
 * answered included, on purpose. The API's `refresh()` commits the rotation
 * FIRST and only then reads the user and memberships; if Postgres drops during
 * those reads, the error handler answers 503 with a Retry-After while the
 * presented token is already spent. Retrying it would present a spent token,
 * the API would answer `REFRESH_TOKEN_REUSED`, and reuse detection revokes
 * every session the operator has on every device. Signing out of this one
 * session is the lesser harm. A timeout or network error is `failed` for the
 * same reason: the API may have rotated before we stopped listening. Those
 * are the `interrupted` ones.
 *
 *   - `raced`: the API said `REFRESH_TOKEN_RACED`. Another request rotated
 *     this token moments ago and nothing was revoked, so the session lives
 *     on in the pair that request received. The caller leaves the session
 *     cookies alone, writes `mark` to {@link RACED_COOKIE} and retries with
 *     whatever the browser holds next. Returned once per token: a second
 *     `RACED` for a token whose mark the browser already carries comes back
 *     as `failed` (see `RACED_COOKIE` in `lib/session-refresh.ts` for why a
 *     repeat must clear the spent token rather than keep it).
 */
export type RefreshOutcome =
  | { kind: 'ok'; tokens: SessionTokens }
  | { kind: 'failed'; interrupted?: boolean }
  | { kind: 'raced'; mark: string }
  | { kind: 'busy'; status: number; retryAfterSeconds: number; envelope?: ErrorEnvelope['error'] };

/**
 * Exchange the refresh cookie for a new pair. Concurrent callers presenting the
 * same refresh token share one exchange.
 *
 * Spends the token, so only call it where the result can be written: a Server
 * Action or a Route Handler. A render redirects to the refresh route instead
 * (see `api()` and `lib/session-refresh.ts`).
 */
export async function refreshSessionTokens(): Promise<RefreshOutcome> {
  const jar = await cookies();
  const refresh = jar.get(REFRESH_COOKIE)?.value;
  if (!refresh) return { kind: 'failed' };

  const outcome = await sharedExchange(refresh);
  // The loop guard is per browser, so it is read here rather than inside the
  // exchange that concurrent callers share.
  if (outcome.kind === 'raced' && jar.get(RACED_COOKIE)?.value === outcome.mark) return { kind: 'failed' };
  return outcome;
}

function sharedExchange(refresh: string): Promise<RefreshOutcome> {
  // Hashed synchronously: nothing may await between this lookup and the
  // insert below, or two concurrent callers could both miss and both rotate.
  const key = createHash('sha256').update(refresh).digest('hex');
  const existing = refreshExchanges.get(key);
  if (existing) return existing;

  const exchange = exchangeRefreshToken(refresh);
  refreshExchanges.set(key, exchange);
  void exchange.finally(() => {
    if (refreshExchanges.get(key) === exchange) refreshExchanges.delete(key);
  });
  return exchange;
}

/** Refresh in place and write the cookies. Server Actions and Route Handlers only. */
async function tryRefresh(): Promise<
  { kind: 'ok'; accessToken: string } | Exclude<RefreshOutcome, { kind: 'ok' }>
> {
  const outcome = await refreshSessionTokens();
  if (outcome.kind === 'raced') await writeRacedMark(await cookies(), outcome.mark);
  if (outcome.kind !== 'ok') return outcome;
  await setSessionCookies(outcome.tokens);
  return { kind: 'ok', accessToken: outcome.tokens.accessToken };
}

/** Set the raced-refresh loop guard. Touches no session cookie. */
export async function writeRacedMark(jar: CookieSink, mark: string): Promise<void> {
  jar.set(RACED_COOKIE, mark, {
    httpOnly: true, sameSite: 'lax', secure: await cookieSecure(), path: '/', maxAge: RACED_MARK_MAX_AGE_SECONDS,
  });
}

/**
 * A raced refresh inside a Server Action or Route Handler. The request that
 * got here carried the old pair, so it cannot finish; the browser, though,
 * holds (or is about to hold) the pair the winning request received. So it is
 * reported as a busy error with a one-second wait: the error boundary retries,
 * and the retry is a fresh request that sends the browser's current cookies.
 * The session cookies are not touched.
 */
function racedError(): SupportApiError {
  return new SupportApiError({
    code: REFRESH_RACED_CODE,
    message: 'Your session was renewed by another tab at the same moment, so this request did not run.',
    fix: 'Retry. You are still signed in.',
    statusCode: 503,
    retryAfterSeconds: 1,
  });
}

async function exchangeRefreshToken(refresh: string): Promise<RefreshOutcome> {
  try {
    const res = await fetch(`${apiUrl()}/api/v1/tenant/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await apiCallerHeaders()) },
      body: JSON.stringify({ refreshToken: refresh }),
      cache: 'no-store',
      // Every 401 in the support portal waits on this one exchange, so a hung refresh
      // stalls the whole page rather than one request. Failing it returns null,
      // which the caller already treats as "could not refresh" and turns into a
      // sign-in bounce: a worse outcome than a working session, and a far
      // better one than a page that never renders.
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as
      | { success: true; data: SessionTokens }
      | ErrorEnvelope;
    // 429 only: see `RefreshOutcome` for why a 503 here must sign out.
    if (res.status === 429) {
      const envelope = 'error' in json ? json.error : undefined;
      return {
        kind: 'busy',
        status: res.status,
        retryAfterSeconds: parseRetryAfter(res.headers.get('retry-after'), envelope?.retryAfterSeconds),
        ...(envelope ? { envelope } : {}),
      };
    }
    // A proxy answering while the API restarts: the request never got there.
    if (isGatewayFailure(res.status, json)) {
      return {
        kind: 'busy',
        status: 503,
        retryAfterSeconds: parseRetryAfter(res.headers.get('retry-after'), undefined),
      };
    }
    // The one refusal that is not terminal, checked before everything else
    // falls through to `failed`.
    if (res.status === 401 && 'error' in json && json.error?.code === REFRESH_RACED_CODE) {
      return { kind: 'raced', mark: await racedMark(refresh) };
    }
    // The API answered 5xx itself: it may have rotated first.
    if (res.status >= 500) return { kind: 'failed', interrupted: true };
    if (!res.ok || !('success' in json) || json.success === false) return { kind: 'failed' };
    return { kind: 'ok', tokens: json.data };
  } catch (err) {
    if (neverConnected(err)) {
      return { kind: 'busy', status: 503, retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS };
    }
    // A timeout or a dropped connection: the API may have rotated before we
    // stopped listening.
    return { kind: 'failed', interrupted: true };
  }
}

export interface RequestArgs {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  /** Extra request headers, such as the reason for a support action. */
  headers?: Record<string, string>;
  redirectOn401?: boolean;
  /**
   * Turn a 404 from the API into Next's `notFound()` interrupt instead of a
   * thrown `SupportApiError`. Off unless asked for: this app's pages read the
   * error code to say WHY access was refused.
   */
  interruptOnAccessError?: boolean;
}

/**
 * How long a request may hang before it is a failure rather than a wait.
 *
 * Nothing here had a deadline, so a request that never got its headers back sat
 * on undici's default of FIVE MINUTES. That is what an operator experienced as
 * "saving goes blank and works if I refresh": while a server action's redirect
 * is in flight Next renders `null` for the page subtree, not loading.tsx, so a
 * hung fetch on the other side of that redirect is an empty page held open for
 * as long as the socket stays quiet. The record was written. Only the render
 * never arrived, and refreshing worked because it opened a new connection.
 *
 * Writes get longer because some of them are honestly slow: saving provider
 * credentials can register a webhook with Stripe, and registering a plan is a
 * round-trip to the provider. Reads have no such excuse.
 *
 * The point is not the exact number. It is that the failure becomes an error
 * boundary an operator can see and retry, instead of a blank page.
 */
const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;

async function callOnce(
  method: string,
  path: string,
  body: unknown,
  accessToken: string | null,
  extraHeaders: Record<string, string> | undefined,
): Promise<Response> {
  try {
    return await fetch(`${apiUrl()}${path}`, {
      method,
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        // Caller headers last, so a request can never override the secret or the IP.
        ...extraHeaders,
        ...(await apiCallerHeaders()),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: 'no-store',
      signal: AbortSignal.timeout(method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    // A timed-out WRITE is genuinely ambiguous and the message says so rather
    // than guessing. The request may well have been applied; we stopped
    // listening, which is not the same as it not happening. Telling an operator
    // "that failed" when it succeeded is how a provider gets configured twice.
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new SupportApiError({
        code: 'SUPPORT_UPSTREAM_TIMEOUT',
        message:
          method === 'GET'
            ? 'The Rekey API did not respond in time.'
            : 'The Rekey API did not respond in time. This change may or may not have been applied.',
        fix:
          method === 'GET'
            ? 'Retry. If it keeps happening, check the API deployment and its database and Redis dependencies.'
            : 'Reload this page and check whether the change is there before trying again.',
        statusCode: 504,
      });
    }
    throw fetchFailure(err);
  }
}

export async function api<T>(args: RequestArgs): Promise<T> {
  const jar = await cookies();
  let access = jar.get(ACCESS_COOKIE)?.value ?? null;

  let res = await callOnce(args.method, args.path, args.body, access, args.headers);
  /** Set when a refresh here ended the session because the token may be spent. */
  let interrupted = false;

  if (res.status === 401) {
    if (!(await canWriteCookies(jar)) || !mayRotateFrom(await headers())) {
      // A Server Component render, or a request another site started (a
      // cross-site navigation to a Route Handler). Refreshing here would spend
      // the single-use refresh token where its replacement can be lost: a
      // render cannot store it, and a cross-site navigation can be aborted
      // after the rotation. The browser's next request would replay the spent
      // one, which the API treats as theft and answers by revoking every
      // session this operator has. So it never refreshes here: it sends the
      // browser to the refresh route, which answers a cross-site request with
      // a same-origin interstitial first.
      //
      // Not for a token minted moments ago: that is the refresh route's own
      // result being refused, and another lap would only rotate again. It
      // falls through to the sign-out below instead.
      if (args.redirectOn401 !== false && jar.get(REFRESH_COOKIE)?.value && !wasIssuedRecently(access)) {
        redirect(refreshRouteFor((await headers()).get(RETURN_TO_HEADER)));
      }
    } else {
      const refreshed = await tryRefresh();
      if (refreshed.kind === 'ok') {
        access = refreshed.accessToken;
        res = await callOnce(args.method, args.path, args.body, access, args.headers);
      } else if (refreshed.kind === 'busy') {
        // Not a sign-out: the session is fine, the API is just not answering yet.
        throw busyError(refreshed.status, refreshed.retryAfterSeconds, refreshed.envelope);
      } else if (refreshed.kind === 'raced') {
        // Not a sign-out either: another request holds the new pair.
        throw racedError();
      } else {
        interrupted = refreshed.interrupted === true;
      }
    }
  }

  const json = (await res.json().catch(() => ({}))) as
    | { success: true; data: T }
    | ErrorEnvelope;

  if (!res.ok || ('success' in json && json.success === false)) {
    if (isApiBusyStatus(res.status)) {
      const envelope = 'error' in json ? json.error : undefined;
      throw busyError(
        res.status,
        parseRetryAfter(res.headers.get('retry-after'), envelope?.retryAfterSeconds),
        envelope,
      );
    }
    if (res.status === 401) {
      if (args.redirectOn401 !== false) {
        // Server actions / route handlers can clear cookies inline. Server
        // components can't (Next 15), bounce through /sign-out which is a
        // Route Handler that does the clear and then redirects to sign-in.
        const cleared = await clearSessionCookiesSafe();
        const reason = interrupted ? SESSION_INTERRUPTED_REASON : 'expired';
        // Which Application's sign-in page: the one the browser was on.
        const from = (await headers()).get(RETURN_TO_HEADER);
        if (cleared) {
          redirect(`${loginPathFor(from)}?reason=${reason}`);
        } else {
          const slug = slugOfPath(from);
          redirect(`/sign-out?reason=${reason}${slug ? `&slug=${slug}` : ''}`);
        }
      }
    }
    if (args.interruptOnAccessError === true && res.status === 404) notFound();
    const err =
      'error' in json
        ? json.error
        : { code: 'SUPPORT_HTTP_ERROR', message: `HTTP ${res.status}` };
    throw new SupportApiError({ ...err, statusCode: res.status });
  }

  // No `revalidatePath` here: every action ends in `redirect()`, and the
  // destination is rendered after the action ran, so the page shown is new.
  return (json as { success: true; data: T }).data;
}

/**
 * The one-argument GET that `React.cache` can actually memoise.
 *
 * `api()` takes an options OBJECT, and a fresh object literal on every call is
 * a fresh cache key, so wrapping `api` itself in `cache()` would memoise
 * nothing. Reduced to `(path, interruptOnAccessError)`, two identical GETs in
 * one render hit the same entry.
 */
const cachedGet = cache(
  async (path: string, interruptOnAccessError: boolean): Promise<unknown> =>
    api<unknown>({ method: 'GET', path, interruptOnAccessError }),
);

/**
 * A GET that is fetched ONCE per request, however many components ask for it.
 *
 * Server Components have no shared render context: a layout and each of its
 * pages resolve independently, so every one of them that needs the same fact
 * (which Application this portal is, what the viewer may do) would fetch it
 * again.
 *
 * `cache()` is per-request and per-render, so this is not a data cache and
 * carries no staleness risk: two components in ONE render see one response;
 * the next navigation fetches again. (`api()` itself still sends
 * `cache: 'no-store'`.) Rejections memoise too, which is what we want, a 404
 * that becomes `notFound()` replays as the same interrupt rather than issuing a
 * second doomed request.
 *
 * Use this for any GET whose answer a page might ask for more than once. Use
 * `api()` directly for mutations, and for GETs whose path is unique per call
 * anyway (list pages with filters) where the memo is just overhead.
 */
export function apiGet<T>(path: string, opts?: { interruptOnAccessError?: boolean }): Promise<T> {
  return cachedGet(path, opts?.interruptOnAccessError ?? false) as Promise<T>;
}

/** A request that carries no session. Throws as `api()` does for an API that is not listening. */
async function publicFetch(path: string, init: RequestInit): Promise<Response> {
  const url = `${apiUrl()}${path}`;
  try {
    return await fetch(url, { ...init, cache: 'no-store' });
  } catch (err) {
    throw fetchFailure(err);
  }
}

export async function publicPost<T>(path: string, body: unknown): Promise<T> {
  const res = await publicFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await apiCallerHeaders()) },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as
    | { success: true; data: T }
    | ErrorEnvelope;
  if (!res.ok || !('success' in json) || json.success === false) {
    const err =
      'error' in json
        ? json.error
        : { code: 'SUPPORT_HTTP_ERROR', message: `HTTP ${res.status}` };
    throw new SupportApiError({ ...err, statusCode: res.status });
  }
  return json.data;
}

export async function publicGet<T>(path: string): Promise<T> {
  const res = await publicFetch(path, { headers: { ...(await apiCallerHeaders()) } });
  const json = (await res.json().catch(() => ({}))) as
    | { success: true; data: T }
    | ErrorEnvelope;
  if (!res.ok || !('success' in json) || json.success === false) {
    const err =
      'error' in json
        ? json.error
        : { code: 'SUPPORT_HTTP_ERROR', message: `HTTP ${res.status}` };
    throw new SupportApiError({ ...err, statusCode: res.status });
  }
  return json.data;
}
