/**
 * GET /<slug>/download/<token>/<fileName>
 *
 * A download button on the account page. The token was issued for one of the
 * customer's licences when the page rendered; the API checks that licence
 * again and answers with where the installer is. No session is read or
 * refreshed here, so the link works however long the page sat open, until
 * the token's own expiry.
 */

import { NextResponse } from 'next/server';
import { getPortalConfig } from '@/lib/config';
import { rekeyApiUrl } from '@/lib/env';
import { API_TIMEOUT_MS, publishableKeyCallHeaders } from '@/lib/client-ip';
import { isPlainSlug } from '@/lib/local-path';
import { DOWNLOAD_UNAVAILABLE } from '@/lib/account-downloads';

const MAX_SEGMENT_LENGTH = 300;

function to(location: string): Response {
  return new NextResponse(null, {
    status: 303,
    headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

/** Only an absolute http(s) address the API named is followed; anything else goes back home. */
function artefactLocation(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; token: string; fileName: string }> },
): Promise<Response> {
  const { slug, token, fileName } = await params;
  if (!isPlainSlug(slug)) return new NextResponse('Not found', { status: 404 });
  const home = `/${slug}?error=${DOWNLOAD_UNAVAILABLE}`;
  if (token.length > MAX_SEGMENT_LENGTH || fileName.length > MAX_SEGMENT_LENGTH) return to(home);
  const config = await getPortalConfig(slug);
  if (!config) return new NextResponse('Not found', { status: 404 });

  let res: Response;
  try {
    res = await fetch(
      `${rekeyApiUrl()}/api/v1/releases/download/${encodeURIComponent(token)}/${encodeURIComponent(fileName)}`,
      {
        headers: { ...(await publishableKeyCallHeaders()), Authorization: `Bearer ${config.publishableKey}` },
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      },
    );
  } catch {
    return to(home);
  }
  const location = res.status === 302 ? artefactLocation(res.headers.get('location')) : null;
  return to(location ?? home);
}
