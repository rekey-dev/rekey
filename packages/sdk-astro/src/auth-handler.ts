import { handleAuthRequest, type AuthHandlerOptions, type AuthHandlerSession } from '@rekey.dev/node/auth-handler';
import {
  ACCESS_COOKIE,
  RACED_COOKIE,
  REFRESH_COOKIE,
  clearSession,
  cookieSecureFor,
  getSession,
  rotateSession,
  safePath,
  setSession,
  signOut,
  visitorClient,
  type CookieJar,
  type RekeyAstroConfig,
} from './index.js';
import { RekeyError } from '@rekey.dev/node';

/** Options for {@link createRekeyAuthHandler}: where the flows land, and the package's usual config. */
export interface RekeyAuthHandlerOptions extends AuthHandlerOptions, RekeyAstroConfig {}

/** The part of Astro's `APIContext` the handler needs, so Astro stays a peer. */
interface AuthRouteContext {
  request: Request;
  cookies: CookieJar;
  clientAddress?: string;
}

/** The value of a cookie that this request, usually `rekeyMiddleware`, has just written. */
function writtenThisRequest({ request, cookies }: AuthRouteContext, name: string): string | undefined {
  const value = cookies.get(name)?.value;
  return value && !(request.headers.get('cookie') ?? '').includes(value) ? value : undefined;
}

function sessionFor(context: AuthRouteContext, config: RekeyAstroConfig): AuthHandlerSession {
  const { request, cookies } = context;
  const refreshToken = (): string | undefined => cookies.get(REFRESH_COOKIE)?.value || undefined;
  return {
    client: () => visitorClient(context, config),
    secure: cookieSecureFor(request, config.cookieSecure),
    device: config.device,
    getCookie: (name) => cookies.get(name)?.value,
    setCookie: (name, value, options) => cookies.set(name, value, { ...options }),
    safeReturnPath: (raw) => safePath(raw, '') || null,
    holdsRefreshToken: () => refreshToken() !== undefined,
    start: (tokens) => setSession(cookies, request, tokens, config),
    rotate: async () => {
      // The middleware runs first and may have rotated already, or lost the
      // race for this token. Asking again would count as the second loss,
      // which ends the session.
      const minted = writtenThisRequest(context, ACCESS_COOKIE);
      if (minted) return { accessToken: minted };
      if (writtenThisRequest(context, RACED_COOKIE)) {
        throw new RekeyError({ code: 'REFRESH_TOKEN_RACED', message: 'Another request refreshed this session.' });
      }
      const token = refreshToken();
      return token ? rotateSession(cookies, request, config, token) : null;
    },
    currentUser: async () => (await getSession(cookies, request, config, { refresh: true }))?.user ?? null,
    signOut: async () => {
      const result = await signOut(cookies, config);
      if (!result.revoked) console.error('[rekey] sign-out could not revoke the refresh token:', result.error);
    },
    clear: () => clearSession(cookies),
  };
}

/**
 * Every auth route in one file: provider sign-in, emailed links, refresh,
 * sign-out and the current user.
 *
 *   - `GET  /oauth/:provider`: start a provider sign-in (`?returnTo=/path`)
 *   - `GET  /callback/:provider`: the provider's redirect URI
 *   - `GET  /magic-link?token=`: sign in from an emailed link
 *   - `GET  /verify-email?token=`: confirm an email address
 *   - `GET  /session`: `{ user }`, null when signed out
 *   - `POST /refresh`: `{ accessToken, expiresAt }`, for `<RekeyProvider refreshUrl>`
 *   - `POST /sign-out`: JSON to a `fetch`, a redirect to a form
 *
 * @example
 * ```ts
 * // src/pages/api/auth/[...rekey].ts
 * import { createRekeyAuthHandler } from '@rekey.dev/astro';
 *
 * export const prerender = false;
 * export const { GET, POST } = createRekeyAuthHandler({
 *   afterSignIn: '/dashboard',
 *   errorPath: '/sign-in',
 *   mfaPath: '/sign-in/code',
 * });
 * ```
 */
export function createRekeyAuthHandler(options: RekeyAuthHandlerOptions = {}): {
  GET: (context: AuthRouteContext) => Promise<Response>;
  POST: (context: AuthRouteContext) => Promise<Response>;
} {
  const handle = (context: AuthRouteContext): Promise<Response> =>
    handleAuthRequest(context.request, options, sessionFor(context, options));
  return { GET: handle, POST: handle };
}
