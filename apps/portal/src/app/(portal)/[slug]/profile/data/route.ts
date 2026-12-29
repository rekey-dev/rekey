/**
 * GET /<slug>/profile/data
 *
 * "Download my data" on the profile page: the signed-in customer's own data
 * from the API, as a file. Any failure goes back to the profile page, which
 * says why.
 */

import { NextResponse } from 'next/server';
import { getPortalConfig } from '@/lib/config';
import { getPortalUser } from '@/lib/session';
import { customerCall } from '@/lib/customer-call';
import { retryQuery } from '@/lib/auth-error-copy';
import { isPlainSlug } from '@/lib/local-path';

function to(location: string): Response {
  return new NextResponse(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  if (!isPlainSlug(slug)) return new NextResponse('Not found', { status: 404 });
  const session = await getPortalUser(slug);
  if (!session) return to(`/${slug}/login`);
  const config = await getPortalConfig(slug);
  if (!config) return new NextResponse('Not found', { status: 404 });

  const result = await customerCall<Record<string, unknown>>(
    config,
    session.accessToken,
    'GET',
    '/api/v1/users/me/export',
  );
  if (!result.ok) {
    return to(
      `/${slug}/profile?data_error=${encodeURIComponent(result.code)}${retryQuery(result.retryAfterSeconds)}`,
    );
  }
  return new NextResponse(JSON.stringify(result.data, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${slug}-my-data.json"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
