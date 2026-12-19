/**
 * GET /<slug>/session/start?next=<path>
 *
 * "Sign in another way": hands the sign-in to the Rekey panel, which uses the
 * session the agent has there (or asks them to sign in there first, with a
 * passkey, a provider or an email link) and posts a one-time code back. See
 * `lib/handoff.ts` for the whole round trip, the cookie and the threat model.
 *
 * Changes nothing but this browser's own state cookie, so a request another
 * site started can at worst restart a sign-in that was in progress.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { cookieSecure } from '@/lib/cookie-secure';
import { handoffBinding, handoffCookieName, handoffCookieOptions, handoffCookieValue, newHandoffState } from '@/lib/handoff';
import { panelHandoffUrl } from '@/lib/panel-url';
import { isSlug, nextWithin } from '@/lib/session-refresh';

function seeOther(location: string): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  if (!isSlug(slug)) return new NextResponse('Not Found', { status: 404 });
  const next = nextWithin(slug, req.nextUrl.searchParams.get('next'));

  const state = newHandoffState();
  const target = panelHandoffUrl(slug, handoffBinding(state));
  // Without a panel address there is nowhere to hand the sign-in to.
  if (target === null) return seeOther(`/${slug}/login?error=handoff_unavailable`);

  const secure = await cookieSecure();
  const res = seeOther(target);
  res.cookies.set(handoffCookieName(secure), handoffCookieValue(slug, state, next), handoffCookieOptions(secure));
  return res;
}
