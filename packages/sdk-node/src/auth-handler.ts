/**
 * The framework-neutral half of `createRekeyAuthHandler` in `@rekey.dev/nextjs`
 * and `@rekey.dev/astro`: one catch-all route for provider sign-in, emailed
 * links, refresh, sign-out and the current user.
 *
 * It decides what each sub-path does. How a session is stored, rotated and
 * read stays with each framework package, behind {@link AuthHandlerSession}.
 * Use this directly only to write an adapter for another framework.
 */

import type { DeviceBindingRequest, EndUserDto, SignInOutcomeDto } from '@rekey.dev/shared-types';
import { RekeyError } from '@rekey.dev/shared-types/error';
import type { Rekey } from './index.js';

/** Holds the `state`, PKCE verifier and return path while the visitor is at the provider. */
export const OAUTH_STATE_COOKIE = 'rekey_oauth_state';
/** Holds the MFA challenge between a first factor and the code page. Not a session. */
export const MFA_CHALLENGE_COOKIE = 'rekey_mfa_challenge';

/** Long enough to choose an account and approve at the provider. */
const OAUTH_STATE_MAX_AGE = 10 * 60;
/** The API's challenge token lives five minutes. */
const MFA_CHALLENGE_MAX_AGE = 5 * 60;

const DEFAULT_BASE_PATH = '/api/auth';
const MAX_RETURN_TO_LENGTH = 1024;
const MAX_CODE_LENGTH = 4096;
const MAX_LINK_TOKEN_LENGTH = 512;
const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,39}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLACEHOLDER_ORIGIN = 'https://path.invalid';

/** Where the catch-all route lives and where each flow ends. Every path is on your own site. */
export interface AuthHandlerOptions {
  /** The path the catch-all route is mounted at. Defaults to `/api/auth`. */
  basePath?: string;
  /**
   * Your site's public address, such as `https://example.com`. Set it when a
   * provider has several redirect URIs: the sign-in then names
   * `<baseUrl><basePath>/callback/<provider>`, which must be listed for that
   * provider. Left out, the redirect URI configured in Rekey is used.
   */
  baseUrl?: string;
  /** Where a sign-in lands when it carried no `returnTo`. Defaults to `/`. */
  afterSignIn?: string;
  /** Where a sign-out form lands. A `fetch` gets JSON instead. Defaults to `/`. */
  afterSignOut?: string;
  /** Where an email confirmation lands, with `?verified=true` or `?verified=false&error=CODE`. Defaults to `/`. */
  afterVerify?: string;
  /** Where a failed sign-in lands, with `?error=CODE`. Defaults to `/sign-in`. */
  errorPath?: string;
  /**
   * The page that asks for an MFA code. The challenge waits in the httpOnly
   * `rekey_mfa_challenge` cookie, and `returnTo` is in the query when there is
   * one. Left out, such a sign-in goes to `errorPath?error=MFA_REQUIRED`.
   */
  mfaPath?: string;
}

/** The cookie attributes the core writes with. Every cookie it sets is httpOnly. */
export interface AuthHandlerCookieOptions {
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  path: '/';
  maxAge: number;
}

/** What a framework package supplies for one request: its cookies and its session rules. */
export interface AuthHandlerSession {
  /** The client for calls made on the visitor's behalf. */
  client(): Rekey | Promise<Rekey>;
  /** Whether cookies written on this request carry `Secure`. */
  secure: boolean;
  /** The machine to bind the session to, for an Application that does so. */
  device?: DeviceBindingRequest | undefined;
  getCookie(name: string): string | undefined;
  setCookie(name: string, value: string, options: AuthHandlerCookieOptions): void;
  /** Reduce untrusted input to a path on this site, or null. */
  safeReturnPath(raw: string | null | undefined): string | null;
  /** Is there a refresh cookie, counting what this request has already changed? */
  holdsRefreshToken(): boolean;
  /** Write the session cookies. */
  start(tokens: { accessToken: string; refreshToken: string; accessTokenExpiresAt: string }): void | Promise<void>;
  /** Rotate the refresh token and store the pair. Null when the session is over. */
  rotate(): Promise<{ accessToken: string; accessTokenExpiresAt?: string } | null>;
  currentUser(): Promise<EndUserDto | null>;
  /** Revoke the refresh token and clear the cookies. */
  signOut(): Promise<void>;
  clear(): void;
}

interface OAuthAttempt {
  provider: string;
  state: string;
  verifier: string;
  returnTo: string | null;
}

interface RequestContext {
  request: Request;
  query: URLSearchParams;
  options: AuthHandlerOptions;
  session: AuthHandlerSession;
}

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function jsonError(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return json(status, { error: { code, message } }, headers);
}

function redirectTo(location: string): Response {
  return new Response(null, {
    status: 303,
    // The address being left can hold a single-use code or token.
    headers: { ...NO_STORE, Location: location, 'Referrer-Policy': 'no-referrer' },
  });
}

function withQuery(path: string, params: Record<string, string>): string {
  const url = new URL(path, PLACEHOLDER_ORIGIN);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.origin === PLACEHOLDER_ORIGIN ? `${url.pathname}${url.search}${url.hash}` : url.href;
}

function failedSignIn(options: AuthHandlerOptions, code: string): Response {
  return redirectTo(withQuery(options.errorPath ?? '/sign-in', { error: code }));
}

/** The API's stable code for a failure. Anything that is not an API failure is a bug and is rethrown. */
function codeOf(err: unknown): string {
  if (!(err instanceof RekeyError)) throw err;
  return ERROR_CODE.test(err.code) ? err.code : 'UNKNOWN_ERROR';
}

function writeCookie(session: AuthHandlerSession, name: string, value: string, maxAge: number): void {
  session.setCookie(name, value, { httpOnly: true, sameSite: 'lax', secure: session.secure, path: '/', maxAge });
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function challengeFor(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

function equalInConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Did a page on this site send the request? A browser always says so on a
 * POST, in `Sec-Fetch-Site` or at least `Origin`, and another site cannot
 * change either, so a request with neither is refused.
 *
 * `X-Forwarded-Host` counts only beside an `Origin` it matches: a cross-site
 * page cannot send that header without a CORS preflight.
 */
function isFromThisSite(request: Request, baseUrl: string | undefined): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';
  const origin = originOf(request.headers.get('origin') ?? '');
  if (origin === null) return false;
  if (baseUrl !== undefined && origin === originOf(baseUrl)) return true;
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? new URL(request.url).host;
  return new URL(origin).host === host.split(',')[0]?.trim().toLowerCase();
}

/**
 * A cross-site page can open a GET that carries the Lax refresh cookie and
 * abandon it after the token rotated, which signs the visitor out everywhere.
 */
function isCrossSiteNavigation(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin' && site !== 'none';
}

/** Something looking ahead at a link, not a visitor following it. It must not spend a single-use token. */
function isLookAhead(request: Request): boolean {
  const { headers } = request;
  const purpose = `${headers.get('sec-purpose') ?? ''} ${headers.get('purpose') ?? ''} ${headers.get('x-moz') ?? ''}`;
  return request.method === 'HEAD' || purpose.includes('prefetch') || headers.has('next-router-prefetch');
}

function returnToFrom({ query, session }: RequestContext): string | null {
  const raw = query.get('returnTo');
  return raw !== null && raw.length <= MAX_RETURN_TO_LENGTH ? session.safeReturnPath(raw) : null;
}

function callbackUrl(options: AuthHandlerOptions, provider: string): { redirectUri?: string } {
  if (options.baseUrl === undefined) return {};
  const base = options.baseUrl.replace(/\/+$/, '');
  return { redirectUri: `${base}${options.basePath ?? DEFAULT_BASE_PATH}/callback/${provider}` };
}

function deviceFields({ device }: AuthHandlerSession): { device?: { fingerprint: string; label?: string } } {
  if (!device) return {};
  const { fingerprint, label } = device;
  return { device: { fingerprint, ...(label !== undefined && { label }) } };
}

async function startOAuth(ctx: RequestContext, provider: string): Promise<Response> {
  const { options, session } = ctx;
  if (!PROVIDER_ID.test(provider)) return failedSignIn(options, 'OAUTH_PROVIDER_UNKNOWN');
  const attempt: OAuthAttempt = {
    provider,
    state: randomToken(),
    verifier: randomToken(),
    returnTo: returnToFrom(ctx),
  };
  try {
    const client = await session.client();
    const { authorizationUrl } = await client.auth.startOAuth(provider, attempt.state, {
      ...callbackUrl(options, provider),
      codeChallenge: await challengeFor(attempt.verifier),
    });
    writeCookie(session, OAUTH_STATE_COOKIE, JSON.stringify(attempt), OAUTH_STATE_MAX_AGE);
    return redirectTo(authorizationUrl);
  } catch (err) {
    return failedSignIn(options, codeOf(err));
  }
}

function parseAttempt(raw: string | undefined): OAuthAttempt | null {
  try {
    const value = JSON.parse(raw ?? '') as Partial<OAuthAttempt> | null;
    const { provider, state, verifier, returnTo } = value ?? {};
    if (typeof provider !== 'string' || typeof state !== 'string' || typeof verifier !== 'string') return null;
    return { provider, state, verifier, returnTo: typeof returnTo === 'string' ? returnTo : null };
  } catch {
    return null;
  }
}

/** The sign-in this browser started, when `state` is the one it was given. Single-use, whatever the answer. */
function takeAttempt({ query, session }: RequestContext, provider: string): OAuthAttempt | null {
  const attempt = parseAttempt(session.getCookie(OAUTH_STATE_COOKIE));
  writeCookie(session, OAUTH_STATE_COOKIE, '', 0);
  const state = query.get('state');
  if (!attempt || !state || !equalInConstantTime(attempt.state, state)) return null;
  return attempt.provider === provider ? attempt : null;
}

async function finishOAuth(ctx: RequestContext, provider: string): Promise<Response> {
  const { options, session, query } = ctx;
  const attempt = takeAttempt(ctx, provider);
  if (!attempt) return failedSignIn(options, 'OAUTH_STATE_MISMATCH');
  const code = query.get('code') ?? '';
  // The provider sends `error` instead of a code when the visitor declined.
  if (!code || code.length > MAX_CODE_LENGTH) return failedSignIn(options, 'OAUTH_CANCELED');
  return completeSignIn(ctx, attempt.returnTo, async (client) =>
    client.auth.completeOAuth(provider, code, {
      ...callbackUrl(options, provider),
      codeVerifier: attempt.verifier,
      ...deviceFields(session),
    }),
  );
}

async function completeSignIn(
  { options, session }: RequestContext,
  untrustedReturnTo: string | null,
  exchange: (client: Rekey) => Promise<SignInOutcomeDto>,
): Promise<Response> {
  const returnTo = session.safeReturnPath(untrustedReturnTo);
  let outcome: SignInOutcomeDto;
  try {
    outcome = await exchange(await session.client());
  } catch (err) {
    return failedSignIn(options, codeOf(err));
  }
  if (outcome.mfaRequired) {
    if (options.mfaPath === undefined) return failedSignIn(options, 'MFA_REQUIRED');
    writeCookie(session, MFA_CHALLENGE_COOKIE, outcome.mfaChallengeToken, MFA_CHALLENGE_MAX_AGE);
    return redirectTo(withQuery(options.mfaPath, returnTo === null ? {} : { returnTo }));
  }
  await session.start(outcome);
  return redirectTo(returnTo ?? options.afterSignIn ?? '/');
}

function linkToken(query: URLSearchParams): string | null {
  const token = query.get('token');
  return token && token.length <= MAX_LINK_TOKEN_LENGTH ? token : null;
}

async function magicLink(ctx: RequestContext): Promise<Response> {
  const token = linkToken(ctx.query);
  if (!token) return failedSignIn(ctx.options, 'MAGIC_LINK_TOKEN_MISSING');
  return completeSignIn(ctx, returnToFrom(ctx), async (client) =>
    client.auth.verifyMagicLink({ token, ...deviceFields(ctx.session) }),
  );
}

async function verifyEmail({ query, options, session }: RequestContext): Promise<Response> {
  const landing = options.afterVerify ?? '/';
  const failed = (error: string): Response => redirectTo(withQuery(landing, { verified: 'false', error }));
  const token = linkToken(query);
  if (!token) return failed('EMAIL_VERIFICATION_TOKEN_MISSING');
  try {
    await (await session.client()).auth.verifyEmail({ token });
  } catch (err) {
    return failed(codeOf(err));
  }
  return redirectTo(withQuery(landing, { verified: 'true' }));
}

function signedOut(session: AuthHandlerSession): Response {
  session.clear();
  return jsonError(401, 'SESSION_MISSING', 'There is no session to refresh. Sign in again.');
}

/** The visitor may still be signed in, so this is never a 401, which `<RekeyProvider refreshUrl>` reads as signed out. */
function sessionUnavailable(err: unknown): Response {
  const code = codeOf(err);
  if (code === 'REFRESH_TOKEN_RACED') {
    return jsonError(409, code, 'Another request refreshed this session. Try again.', { 'Retry-After': '1' });
  }
  const seconds = err instanceof RekeyError ? (err.retryAfterSeconds ?? 5) : 5;
  return jsonError(503, code, 'Rekey could not be asked about this session. Try again.', {
    'Retry-After': String(Math.max(1, Math.ceil(seconds))),
  });
}

/** Read without verifying: it tells the browser when to ask again, nothing more. */
function expiryIn(accessToken: string): string | null {
  try {
    const payload = (accessToken.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const { exp } = JSON.parse(atob(payload)) as { exp?: unknown };
    return typeof exp === 'number' ? new Date(exp * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

async function refresh({ session }: RequestContext): Promise<Response> {
  if (!session.holdsRefreshToken()) return signedOut(session);
  try {
    const fresh = await session.rotate();
    if (!fresh) return signedOut(session);
    return json(200, { accessToken: fresh.accessToken, expiresAt: fresh.accessTokenExpiresAt ?? expiryIn(fresh.accessToken) });
  } catch (err) {
    const unavailable = sessionUnavailable(err);
    // `rotate` clears the cookies when the token may have been spent.
    return session.holdsRefreshToken() ? unavailable : signedOut(session);
  }
}

async function currentUser({ request, session }: RequestContext): Promise<Response> {
  if (isCrossSiteNavigation(request)) return crossSiteRefused();
  const heldRefreshToken = session.holdsRefreshToken();
  try {
    return json(200, { user: await session.currentUser() });
  } catch (err) {
    const unavailable = sessionUnavailable(err);
    const justEnded = heldRefreshToken && !session.holdsRefreshToken();
    return justEnded ? json(200, { user: null }) : unavailable;
  }
}

async function signOut({ request, options, session }: RequestContext): Promise<Response> {
  await session.signOut();
  const fromForm = (request.headers.get('accept') ?? '').includes('text/html');
  return fromForm ? redirectTo(options.afterSignOut ?? '/') : json(200, { signedOut: true });
}

function crossSiteRefused(): Response {
  return jsonError(403, 'CROSS_SITE_REQUEST_REFUSED', 'This endpoint answers only pages of its own site.');
}

type Route = { method: 'GET' | 'POST'; run: (ctx: RequestContext) => Promise<Response> };

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ['magic-link', { method: 'GET', run: magicLink }],
  ['verify-email', { method: 'GET', run: verifyEmail }],
  ['session', { method: 'GET', run: currentUser }],
  ['refresh', { method: 'POST', run: refresh }],
  ['sign-out', { method: 'POST', run: signOut }],
]);

function routeFor(subPath: string): Route | null {
  const [flow, provider, ...rest] = subPath.split('/');
  if (provider && rest.length === 0) {
    if (flow === 'oauth') return { method: 'GET', run: (ctx) => startOAuth(ctx, provider) };
    if (flow === 'callback') return { method: 'GET', run: (ctx) => finishOAuth(ctx, provider) };
  }
  return ROUTES.get(subPath) ?? null;
}

/**
 * The part of a request's path below the catch-all route, or null when the
 * request is not below `basePath`.
 *
 * @example
 * ```ts
 * authSubPath(new Request('https://example.com/api/auth/oauth/google'), {}); // 'oauth/google'
 * ```
 */
export function authSubPath(request: Request, options: Pick<AuthHandlerOptions, 'basePath'>): string | null {
  const base = `${options.basePath ?? DEFAULT_BASE_PATH}/`;
  const { pathname } = new URL(request.url);
  const at = pathname.indexOf(base);
  return at === -1 ? null : pathname.slice(at + base.length).replace(/\/$/, '');
}

/**
 * Apple answers with a cross-site form POST, which the browser sends without
 * the `lax` state cookie. Nothing can be checked here, so the three fields
 * the GET reads are passed to it and every check is made there.
 */
async function postedCallback(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > 16_384) return new Response('Too large', { status: 413, headers: NO_STORE });
  const form = await request.formData().catch(() => null);
  const url = new URL(request.url);
  url.search = '';
  for (const name of ['code', 'state', 'error']) {
    const value = form?.get(name);
    if (typeof value === 'string' && value.length <= MAX_CODE_LENGTH) url.searchParams.set(name, value);
  }
  return redirectTo(`${url.pathname}${url.search}`);
}

/**
 * Answer one request to the catch-all auth route.
 *
 * @example An adapter for a framework of your own
 * ```ts
 * import { handleAuthRequest, type AuthHandlerSession } from '@rekey.dev/node/auth-handler';
 *
 * export function authRoute(request: Request, session: AuthHandlerSession): Promise<Response> {
 *   return handleAuthRequest(request, { errorPath: '/sign-in' }, session);
 * }
 * ```
 */
export async function handleAuthRequest(
  request: Request,
  options: AuthHandlerOptions,
  session: AuthHandlerSession,
): Promise<Response> {
  const subPath = authSubPath(request, options);
  const route = subPath === null ? null : routeFor(subPath);
  if (!route) {
    return jsonError(404, 'AUTH_ROUTE_NOT_FOUND', 'No such auth route. If the file is not under /api/auth, set `basePath`.');
  }
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  if (method === 'POST' && subPath !== null && subPath.startsWith('callback/')) return postedCallback(request);
  if (method !== route.method) {
    return jsonError(405, 'METHOD_NOT_ALLOWED', `Use ${route.method}.`, { Allow: route.method });
  }
  if (method === 'GET' && isLookAhead(request)) return new Response(null, { status: 204, headers: NO_STORE });
  if (method === 'POST' && !isFromThisSite(request, options.baseUrl)) return crossSiteRefused();
  return route.run({ request, query: new URL(request.url).searchParams, options, session });
}
