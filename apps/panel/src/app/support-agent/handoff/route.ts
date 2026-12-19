/**
 * GET /support-agent/handoff?slug=<portal>&binding=<hash>
 *
 * The panel's step of signing in to the support portal with this panel
 * session (the portal's "Sign in another way", and "Open ... support" on
 * `/support-agent`). The portal sent the browser here with the hash of a state
 * it keeps in its own cookie; this asks the API for a one-time code bound to
 * that portal and that hash, and answers with a page that POSTs the code to
 * the portal. The portal spends it with the state.
 *
 * The code never goes in a URL: no access log, log drain, history entry or
 * Referer ever holds it. It is only in this page's body, which is
 * `no-store`, sent with `Referrer-Policy: no-referrer`, and readable by no
 * other site, and in the POST this browser makes to this deployment's own
 * portal (`SUPPORT_PORTAL_URL`, never a parameter).
 *
 * A GET because the portal reaches it by a top-level redirect from another
 * site. So any site can send a signed-in operator here with a binding it
 * chose, and a code is minted for them (a forced mint). That gains the site
 * nothing: it never sees the code, and the portal spends every code it is
 * posted, refusing it unless this browser holds the state the binding came
 * from, which that site's state is not. See the threat model in the API's
 * `modules/support-portal/support-handoff.ts`. Signed out, it goes through the
 * panel's sign-in and comes back here.
 *
 * The page carries its own Content-Security-Policy: no source but one inline
 * script and one inline style, allowed by a per-response nonce, and
 * `form-action` limited to the portal's origin (browsers apply `form-action`
 * to the redirect that follows the post too, which stays on that origin).
 */

import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { ACCESS_COOKIE, PanelApiError, api, isApiBusy } from '@/lib/api';
import { supportPortalBase } from '@/lib/support-portal';
import { handoffPage } from '@/lib/support-handoff-page';

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BINDING = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-Za-z0-9_-]{43}$/;

/** Refusals the portal's sign-in page has words for; anything else is reported as `failed`. */
const PASSED_ON = new Set([
  'SUPPORT_PORTAL_NO_LEVEL',
  'SUPPORT_PORTAL_DISABLED',
  'SUPPORT_PORTAL_NOT_FOUND',
  'RATE_LIMITED',
]);

function seeOther(location: string): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

export async function GET(req: NextRequest): Promise<Response> {
  const slug = req.nextUrl.searchParams.get('slug') ?? '';
  const binding = req.nextUrl.searchParams.get('binding') ?? '';
  const base = supportPortalBase();
  if (!SLUG.test(slug) || !BINDING.test(binding) || base === null) return seeOther('/support-agent');

  const back = `${base}/${encodeURIComponent(slug)}/session/handoff`;
  if (!(await cookies()).get(ACCESS_COOKIE)?.value) {
    const here = `/support-agent/handoff?${new URLSearchParams({ slug, binding }).toString()}`;
    return seeOther(`/login?next=${encodeURIComponent(here)}`);
  }

  let code: string;
  try {
    ({ code } = await api<{ code: string; expiresAt: string }>({
      method: 'POST',
      path: '/api/v1/tenant/support-portal/handoff',
      body: { slug, binding },
      interruptOnAccessError: false,
    }));
  } catch (err) {
    if (isApiBusy(err)) return seeOther(`${back}?error=RATE_LIMITED`);
    if (err instanceof PanelApiError) return seeOther(`${back}?error=${PASSED_ON.has(err.code) ? err.code : 'failed'}`);
    throw err;
  }
  if (!CODE.test(code)) return seeOther(`${back}?error=failed`);
  return handoffPage({ action: back, code, nonce: randomBytes(16).toString('base64') });
}
