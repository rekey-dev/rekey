import { RekeyError } from '@rekey.dev/shared-types/error';

/** Resolves a fresh access token, or `null` when the session is over. */
export type GetToken = () => Promise<string | null>;

const REFRESH_BEFORE_EXPIRY_MS = 60_000;
const MIN_REFRESH_DELAY_MS = 5_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;

interface AccessTokenClaims {
  sub?: unknown;
  exp?: unknown;
}

/** Read without verifying: the claims only time a refresh, the API still decides. */
function readClaims(token: string): AccessTokenClaims {
  try {
    const payload = token.split('.')[1] ?? '';
    return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as AccessTokenClaims;
  } catch {
    return {};
  }
}

function millisecondsLeft(token: string): number | null {
  const { exp } = readClaims(token);
  return typeof exp === 'number' ? exp * 1000 - Date.now() : null;
}

function isSameUser(a: string, b: string): boolean {
  return readClaims(a).sub === readClaims(b).sub;
}

/** `REFRESH_TOKEN_RACED` is a lost race with another tab, not the end of the session. */
function saysSessionIsOver(err: unknown): boolean {
  return (
    err instanceof RekeyError &&
    (err.statusCode === 401 || err.statusCode === 403) &&
    err.code !== 'REFRESH_TOKEN_RACED'
  );
}

function refreshFailed(cause: unknown): RekeyError {
  return new RekeyError({
    code: 'SESSION_REFRESH_FAILED',
    message: '@rekey.dev/react: the access token could not be refreshed.',
    fix:
      'Check that `getToken` or the `refreshUrl` endpoint is reachable. It must return a token, ' +
      'or null (401 from `refreshUrl`) when the user is signed out. The user is still signed in; try again.',
    cause,
  });
}

/**
 * A `getToken` that POSTs to the developer's own endpoint, which holds the
 * refresh token in an httpOnly cookie and answers `{ accessToken }`.
 *
 * @example
 * ```ts
 * const getToken = tokenFromUrl('/api/auth/token');
 * ```
 */
export function tokenFromUrl(url: string): GetToken {
  return async () => {
    const res = await fetch(url, { method: 'POST', credentials: 'include', cache: 'no-store' });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
    const body = (await res.json()) as { accessToken?: unknown } | null;
    if (body?.accessToken === null) return null;
    if (typeof body?.accessToken !== 'string' || body.accessToken === '') {
      throw new Error(`${url} did not answer { accessToken }`);
    }
    return body.accessToken;
  };
}

export interface AccessTokenSessionOptions {
  /** The token to start with, or `null` for none. */
  token: string | null;
  /** Ask `getToken` when there is no token, rather than treating that as signed out. */
  askWhenEmpty: boolean;
  getToken: GetToken;
  /** The session is over. `hadToken` is false when there was never one. */
  onEnded: (hadToken: boolean) => void;
  /** A scheduled refresh stored a new token. */
  onRenewed: () => void;
}

/** Holds one signed-in session's access token and replaces it before it expires. */
export class AccessTokenSession {
  private token: string | null;
  private askWhenEmpty: boolean;
  private refreshAt: number | null = null;
  private pending: Promise<string | null> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active = false;

  constructor(private readonly options: AccessTokenSessionOptions) {
    this.token = options.token;
    this.askWhenEmpty = options.askWhenEmpty;
    const left = this.token === null ? null : millisecondsLeft(this.token);
    if (left !== null) this.scheduleFrom(left);
  }

  /**
   * Begin refreshing ahead of expiry. Returns the function that stops it.
   *
   * @example
   * ```ts
   * React.useEffect(() => session.start(), [session]);
   * ```
   */
  start(): () => void {
    this.active = true;
    this.armTimer();
    return () => {
      this.active = false;
      clearTimeout(this.timer);
    };
  }

  /**
   * A token that is not about to expire, or `null` when signed out. When a
   * refresh fails for a passing reason it returns the token it holds and lets
   * the API judge it, and rejects only when it holds none.
   *
   * @example
   * ```ts
   * const token = await session.current();
   * ```
   */
  async current(): Promise<string | null> {
    if (this.token === null && !this.askWhenEmpty) return null;
    const due = this.refreshAt !== null && Date.now() >= this.refreshAt;
    if (this.token !== null && !due) return this.token;
    try {
      return await this.refresh();
    } catch (err) {
      if (this.token !== null) return this.token;
      throw err;
    }
  }

  /**
   * The same as `current`, but after signing out it asks `getToken` again,
   * for a sign-in that has just happened on the developer's server.
   *
   * @example
   * ```ts
   * const token = await session.currentAfterSignIn();
   * ```
   */
  currentAfterSignIn(): Promise<string | null> {
    this.askWhenEmpty = true;
    return this.current();
  }

  /**
   * The token to retry with after the API refused `rejected`, or `null` when
   * there is none. A token of another user is never swapped for this one's.
   *
   * @example
   * ```ts
   * const fresh = await session.replaceRejected(token);
   * ```
   */
  async replaceRejected(rejected: string): Promise<string | null> {
    if (this.token !== null && !isSameUser(rejected, this.token)) return null;
    if (this.token === null && !this.askWhenEmpty) return null;
    const fresh = this.token === rejected ? await this.refresh() : await this.current();
    return fresh !== null && isSameUser(rejected, fresh) ? fresh : null;
  }

  private refresh(): Promise<string | null> {
    this.pending ??= this.askForToken().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async askForToken(): Promise<string | null> {
    let fresh: string | null;
    try {
      fresh = await this.options.getToken();
    } catch (err) {
      if (!saysSessionIsOver(err)) {
        this.refreshAt = Date.now();
        this.armTimer(RETRY_AFTER_FAILURE_MS);
        throw refreshFailed(err);
      }
      fresh = null;
    }
    if (!fresh) {
      this.end();
      return null;
    }
    this.token = fresh;
    this.refreshAt = null;
    const left = millisecondsLeft(fresh);
    // A token that arrives expired means this device's clock is wrong. Timing
    // refreshes by it would never stop, so wait for the API to refuse one.
    if (left !== null && left > 0) this.scheduleFrom(left);
    this.armTimer();
    return fresh;
  }

  private end(): void {
    const hadToken = this.token !== null;
    this.token = null;
    this.askWhenEmpty = false;
    this.refreshAt = null;
    clearTimeout(this.timer);
    if (this.active) this.options.onEnded(hadToken);
  }

  private scheduleFrom(left: number): void {
    const delay = left <= 0 ? 0 : Math.max(left - REFRESH_BEFORE_EXPIRY_MS, left / 2, MIN_REFRESH_DELAY_MS);
    this.refreshAt = Date.now() + delay;
  }

  private armTimer(atLeast = 0): void {
    clearTimeout(this.timer);
    if (!this.active || this.refreshAt === null) return;
    const delay = Math.min(Math.max(this.refreshAt - Date.now(), atLeast), MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      this.refresh().then(
        (token) => {
          if (token !== null && this.active) this.options.onRenewed();
        },
        () => undefined,
      );
    }, delay);
  }
}
