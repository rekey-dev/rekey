/**
 * GET /<slug>/oauth/callback?code=<code>&state=<state>
 *
 * Where a social provider sends the browser back. The code is spent here, on
 * the portal server, at the API's callback; the session comes back in that
 * response's body and goes into the usual httpOnly cookies. No page renders at
 * this address: every outcome is a redirect.
 *
 * Apple sends the same answer as a form POST; see `POST` below.
 */

import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import type { RekeyBrowserClient } from '@rekey.dev/react';
import { isPlainSlug } from '@/lib/local-path';
import { completeSignIn } from '@/lib/complete-sign-in';
import { publishableKeyPost, socialSignInReturnUrl, takeSocialSignIn } from '@/lib/social-sign-in';
import { socialSignInFailurePath } from '@/lib/social-sign-in-failure';

const MAX_CODE_LENGTH = 4096;
const MAX_FORM_BYTES = 32 * 1024;

export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  if (!isPlainSlug(slug)) return new Response('Not found', { status: 404 });
  const query = req.nextUrl.searchParams;
  const started = await takeSocialSignIn(slug, query.get('state'));
  if (!started) redirect(socialSignInFailurePath(slug, 'OAUTH_STATE_MISMATCH', ''));
  const { provider } = started;
  const code = query.get('code') ?? '';
  // The provider sends `error` instead of a code when the customer declined.
  if (!code || code.length > MAX_CODE_LENGTH) {
    redirect(socialSignInFailurePath(slug, 'OAUTH_CANCELED', provider));
  }
  const result = await publishableKeyPost<Awaited<ReturnType<RekeyBrowserClient['signIn']>>>(
    slug,
    `/api/v1/auth/oauth/${encodeURIComponent(provider)}/callback`,
    { code, redirectUri: await socialSignInReturnUrl(slug) },
  );
  if (!result.ok) redirect(socialSignInFailurePath(slug, result.code, provider, result.retryAfterSeconds));
  return completeSignIn(slug, result.data);
}

/**
 * Apple's `response_mode=form_post`. A browser leaves the `lax` state cookie
 * out of a cross-site POST, so nothing can be checked here: the answer is
 * turned into the GET above, which does carry the cookie and makes every
 * check. Only the three fields that request reads are passed on; the name
 * Apple also posts is unsigned and is dropped.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  if (!isPlainSlug(slug)) return new Response('Not found', { status: 404 });
  if (Number(req.headers.get('content-length') ?? 0) > MAX_FORM_BYTES) return new Response('Too large', { status: 413 });
  const form = await req.formData().catch(() => null);
  const query = new URLSearchParams();
  for (const name of ['code', 'state', 'error']) {
    const value = form?.get(name);
    if (typeof value === 'string' && value.length <= MAX_CODE_LENGTH) query.set(name, value);
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: `${await socialSignInReturnUrl(slug)}?${query.toString()}`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
