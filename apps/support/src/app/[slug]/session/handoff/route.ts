/**
 * POST /<slug>/session/handoff   (form field `code`)
 *
 * Where the Rekey panel's sign-in page posts the one-time code. Spends it
 * together with the state this browser kept in its cookie (`session/start`),
 * stores the session the API returns, and moves on to a URL of this portal.
 * See `lib/handoff.ts` for the round trip, the cookie and the threat model.
 *
 * Every well-formed code that arrives here is spent before anything is
 * answered, also when this browser holds no state for the portal: a code
 * that reached a browser which did not start the sign-in must not stay
 * usable for anyone who saw it.
 *
 * GET /<slug>/session/handoff?error=<code>
 *
 * Where the panel sends the browser when it could not issue a code (no access
 * to this portal, say), to show why. A GET that carries a `code` is not how a
 * code is delivered: the code is spent with a state that cannot match, and
 * refused.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { SupportApiError, isApiBusy, publicPost, writeSessionCookies, type SessionTokens } from '@/lib/api';
import { cookieSecure } from '@/lib/cookie-secure';
import { handoffCookieName, handoffCookieOptions, readHandoffCookie, spendHandoff, type HandoffSpent } from '@/lib/handoff';
import { clearMfaChallenge } from '@/lib/mfa-challenge';
import { isSlug, nextWithin } from '@/lib/session-refresh';

/** Refusals the sign-in page has words for; anything else is `failed` there. */
const KNOWN = new Set([
  'SUPPORT_HANDOFF_INVALID',
  'SUPPORT_PORTAL_NO_LEVEL',
  'SUPPORT_PORTAL_DISABLED',
  'SUPPORT_PORTAL_NOT_FOUND',
  'NO_TENANT_MEMBERSHIPS',
  'RATE_LIMITED',
]);

const SPEND_PATH = '/api/v1/tenant/auth/support-handoff';

function seeOther(location: string): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

/** To the sign-in page with `error`, forgetting this browser's state. */
async function toLogin(slug: string, error: string): Promise<NextResponse> {
  const res = seeOther(`/${slug}/login?error=${encodeURIComponent(error)}`);
  const secure = await cookieSecure();
  res.cookies.set(handoffCookieName(secure), '', handoffCookieOptions(secure, 0));
  return res;
}

/** Why a sign-in was refused, in the words the sign-in page knows. */
function refusalOf(err: unknown): string {
  if (isApiBusy(err)) return 'busy';
  if (err instanceof SupportApiError) return KNOWN.has(err.code) ? err.code : 'failed';
  return 'failed';
}

async function spend(slug: string, code: unknown, rawCookie: string | undefined): Promise<HandoffSpent<SessionTokens>> {
  return spendHandoff<SessionTokens>({
    slug,
    code,
    cookie: readHandoffCookie(rawCookie),
    spend: (body) => publicPost<SessionTokens>(SPEND_PATH, body),
  });
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  if (!isSlug(slug)) return new NextResponse('Not Found', { status: 404 });

  let code: unknown = null;
  try {
    code = (await req.formData()).get('code');
  } catch {
    // Not a form: nothing to spend.
  }
  const secure = await cookieSecure();

  let spent: HandoffSpent<SessionTokens>;
  try {
    spent = await spend(slug, code, req.cookies.get(handoffCookieName(secure))?.value);
  } catch (err) {
    if (err instanceof SupportApiError || isApiBusy(err)) return toLogin(slug, refusalOf(err));
    throw err;
  }
  if (spent.kind === 'no-code') return toLogin(slug, 'SUPPORT_HANDOFF_INVALID');
  // Started in another browser, or long ago. Busy is worth saying: the
  // code may not have been spent, and trying again later can work.
  if (spent.kind === 'no-state') return toLogin(slug, isApiBusy(spent.error) ? 'busy' : 'handoff_state');

  const res = seeOther(nextWithin(slug, spent.next) ?? `/${slug}`);
  await writeSessionCookies(res.cookies, spent.session);
  res.cookies.set(handoffCookieName(secure), '', handoffCookieOptions(secure, 0));
  clearMfaChallenge(res.cookies, slug);
  return res;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await ctx.params;
  if (!isSlug(slug)) return new NextResponse('Not Found', { status: 404 });

  const code = req.nextUrl.searchParams.get('code');
  if (code !== null) {
    // A code in a URL has been seen by whatever logs URLs. Spent, never honoured.
    const spent = await spend(slug, code, undefined);
    return toLogin(slug, spent.kind === 'no-state' && isApiBusy(spent.error) ? 'busy' : 'SUPPORT_HANDOFF_INVALID');
  }

  // The panel could not issue a code and sends back why instead. Only the
  // codes listed are shown.
  const refused = req.nextUrl.searchParams.get('error');
  return toLogin(slug, refused !== null && KNOWN.has(refused) ? refused : 'failed');
}
