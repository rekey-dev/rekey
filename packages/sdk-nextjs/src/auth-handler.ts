import { cookies } from 'next/headers';
import type { DeviceBindingRequest } from '@rekey.dev/shared-types';
import {
  authSubPath,
  handleAuthRequest,
  type AuthHandlerOptions,
  type AuthHandlerSession,
} from '@rekey.dev/node/auth-handler';
import { ACCESS_COOKIE, REFRESH_COOKIE, cookieSecureFrom } from './cookies.js';
import { safeReturnPath } from './paths.js';
import { auth, rekeyRefreshHandler, rotateInPlace, setSessionCookies, signOut, visitorClient } from './server.js';

/** Options for {@link createRekeyAuthHandler}. Every one is optional. */
export interface RekeyAuthHandlerOptions extends AuthHandlerOptions {
  /** Name the machine, for an Application that binds sessions to devices. See `docs/devices.md`. */
  device?: (
    req: Request,
  ) => DeviceBindingRequest | undefined | Promise<DeviceBindingRequest | undefined>;
}

async function sessionFor(
  request: Request,
  device: DeviceBindingRequest | undefined,
): Promise<AuthHandlerSession> {
  const jar = await cookies();
  const refreshToken = (): string | undefined => jar.get(REFRESH_COOKIE)?.value || undefined;
  return {
    client: () => visitorClient(),
    secure: cookieSecureFrom(request.headers),
    device,
    getCookie: (name) => jar.get(name)?.value,
    setCookie: (name, value, options) => void jar.set(name, value, options),
    safeReturnPath: (raw) => safeReturnPath(raw),
    holdsRefreshToken: () => refreshToken() !== undefined,
    start: setSessionCookies,
    rotate: async () => {
      const token = refreshToken();
      return token ? rotateInPlace(jar, token, device) : null;
    },
    currentUser: async () => (await auth(device ? { device } : undefined))?.user ?? null,
    signOut: () => signOut(),
    clear: () => {
      jar.delete(ACCESS_COOKIE);
      jar.delete(REFRESH_COOKIE);
    },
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
 *   - `GET  /refresh`: the route `rekeyMiddleware` repairs a stale session through
 *   - `POST /sign-out`: JSON to a `fetch`, a redirect to a form
 *
 * Link to these with `<a>`, not `<Link>`: they are not pages.
 *
 * @example
 * ```ts
 * // app/api/auth/[...rekey]/route.ts
 * import { createRekeyAuthHandler } from '@rekey.dev/nextjs/server';
 *
 * export const { GET, POST } = createRekeyAuthHandler({
 *   afterSignIn: '/dashboard',
 *   errorPath: '/sign-in',
 *   mfaPath: '/sign-in/code',
 * });
 * ```
 */
export function createRekeyAuthHandler(options: RekeyAuthHandlerOptions = {}): {
  GET: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
} {
  const repairSession = rekeyRefreshHandler({
    ...(options.errorPath !== undefined && { signInUrl: options.errorPath }),
    ...(options.afterSignIn !== undefined && { fallbackUrl: options.afterSignIn }),
    ...(options.device && { device: options.device }),
  });

  async function handle(req: Request): Promise<Response> {
    return handleAuthRequest(req, options, await sessionFor(req, await options.device?.(req)));
  }

  return {
    GET: async (req) =>
      req.method === 'GET' && authSubPath(req, options) === 'refresh' ? repairSession(req) : handle(req),
    POST: handle,
  };
}
