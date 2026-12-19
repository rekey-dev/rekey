/**
 * POST /sign-out?slug=<slug>, and GET, but only when another site did not ask.
 *
 * Clears the session cookies and redirects to that Application's sign-in page.
 * The refresh token is revoked API-side on a best-effort basis, so a copy of
 * it stops working too. Idempotent: an unknown token still answers 200 there.
 *
 * GET is accepted because a render cannot clear cookies: when `api()` finds a
 * dead session mid-render it redirects here, and that is a GET. A request
 * another site caused (`Sec-Fetch-Site` anything but `same-origin` or `none`:
 * an `<img>`, a link, a script or a form on another page) is refused, GET and
 * POST alike, so no other site can sign an agent out: the response clears the
 * cookies whether or not the request carried them. A request with no such
 * header is not a browser and is let through.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { ACCESS_COOKIE, REFRESH_COOKIE, publicPost } from '@/lib/api';
import { clearMfaChallenge } from '@/lib/mfa-challenge';
import { RACED_COOKIE, isSlug } from '@/lib/session-refresh';

/** The sign-in reasons this route passes on. Anything else is dropped. */
const REASONS: ReadonlySet<string> = new Set(['expired', 'session_interrupted']);

async function signOut(req: NextRequest): Promise<Response> {
  const refresh = req.cookies.get(REFRESH_COOKIE)?.value;
  if (refresh) {
    await publicPost('/api/v1/tenant/auth/sign-out', { refreshToken: refresh }).catch(() => undefined);
  }
  const slugParam = req.nextUrl.searchParams.get('slug');
  const slug = isSlug(slugParam) ? slugParam : null;
  const reason = req.nextUrl.searchParams.get('reason');
  const base = slug ? `/${slug}/login` : '/';
  const target = slug && reason && REASONS.has(reason) ? `${base}?reason=${reason}` : base;
  // A relative Location: behind a proxy `req.url` is the internal bind
  // address, so the browser resolves it against the public URL instead.
  const res = new NextResponse(null, { status: 303, headers: { Location: target, 'Cache-Control': 'no-store' } });
  res.cookies.delete(ACCESS_COOKIE);
  res.cookies.delete(REFRESH_COOKIE);
  res.cookies.delete(RACED_COOKIE);
  if (slug) clearMfaChallenge(res.cookies, slug);
  return res;
}

/** A browser says where a request came from; only this site, or the address bar, may sign out. */
function fromElsewhere(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin' && site !== 'none';
}

export async function GET(req: NextRequest): Promise<Response> {
  if (fromElsewhere(req)) return new NextResponse('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  return signOut(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  if (fromElsewhere(req)) return new NextResponse('Forbidden', { status: 403 });
  return signOut(req);
}
