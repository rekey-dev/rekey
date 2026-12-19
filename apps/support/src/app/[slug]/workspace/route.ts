/**
 * GET /<slug>/workspace?next=<path>
 *
 * An operator can belong to several workspaces and a session is in one of
 * them. When the Application at `<slug>` is in another, the session is moved
 * there. That returns a new token pair, which a render cannot store, so the
 * signed-in layout sends the browser here: this stores the pair and sends it
 * back.
 *
 * A request another site started gets the same-origin interstitial the
 * refresh route uses and changes nothing, for the reason given at
 * `mayRotateFrom`: the pair this returns must reach the browser.
 *
 * Whether the operator may use this portal is the API's answer, twice: once
 * here (no access: nothing is switched) and again on every request after.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { SupportApiError, api, isApiBusy, writeSessionCookies, type SessionTokens } from '@/lib/api';
import { isSlug, mayRotateFrom, nextWithin, refreshInterstitial } from '@/lib/session-refresh';
import type { Resolved } from '@/lib/portal';

function seeOther(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** "Busy, try again" as a small page of its own, with a way to try again. */
function busyPage(retry: string, retryAfterSeconds: number): NextResponse {
  const href = escapeHtml(retry);
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Busy</title></head><body style="font-family:system-ui,sans-serif;display:grid;min-height:100vh;place-items:center;margin:0">' +
    '<main style="max-width:28rem;padding:1.5rem"><h1 style="font-size:1.25rem">The service is busy</h1>' +
    '<p>Your support portal could not be opened just now. Nothing was changed.</p>' +
    `<p><a href="${href}">Try again</a></p></main></body></html>`;
  return new NextResponse(html, {
    status: 503,
    headers: {
      'Retry-After': String(retryAfterSeconds),
      'Cache-Control': 'no-store',
      'Content-Type': 'text/html; charset=utf-8',
    },
  });
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  if (!isSlug(slug)) return new NextResponse('Not Found', { status: 404 });
  const home = `/${slug}`;
  const next = nextWithin(slug, req.nextUrl.searchParams.get('next')) ?? home;

  if (!mayRotateFrom(req.headers)) {
    return refreshInterstitial(`${home}/workspace?next=${encodeURIComponent(next)}`);
  }

  try {
    const resolved = await api<Resolved>({
      method: 'GET',
      path: `/api/v1/tenant/support-portal/resolve?slug=${encodeURIComponent(slug)}`,
    });
    if (resolved.activeWorkspace) return seeOther(next);
    let session: SessionTokens;
    try {
      session = await api<SessionTokens>({
        method: 'POST',
        path: '/api/v1/tenant/auth/switch-workspace',
        body: { tenantId: resolved.tenantId },
      });
    } catch (err) {
      if (isApiBusy(err) || !(err instanceof SupportApiError)) throw err;
      // Not back to the portal's page: it would send the browser straight
      // back here, since the session is still in the other workspace. The
      // sign-in page says what happened and starts a session that fits.
      return seeOther(`${home}/login?error=workspace_switch${next !== home ? `&next=${encodeURIComponent(next)}` : ''}`);
    }
    const res = seeOther(next);
    await writeSessionCookies(res.cookies, session);
    return res;
  } catch (err) {
    if (isApiBusy(err)) {
      // A page, not a redirect: the portal's page would send the browser
      // straight back here while the session is in the other workspace.
      return busyPage(`${home}/workspace?next=${encodeURIComponent(next)}`, err.retryAfterSeconds ?? 5);
    }
    // `resolve` refused: no access to this portal. The portal's own page says
    // so, and does not send the browser back here, because it asks `resolve`
    // the same question and renders the refusal.
    if (err instanceof SupportApiError) return seeOther(home);
    throw err;
  }
}
