/**
 * CSV export proxy for a product's subscriptions, the same pattern as the
 * payments export: cookie to Authorization header, then the API's CSV
 * streamed back as a download. The API refuses anyone below OWNER or ADMIN.
 */

import type { NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { ACCESS_COOKIE, apiCallerHeaders } from '@/lib/api';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const base = process.env.REKEY_URL?.replace(/\/$/, '');
  if (!base) {
    return new Response('REKEY_URL is not configured on the panel deployment.', { status: 500 });
  }
  const access = (await cookies()).get(ACCESS_COOKIE)?.value;
  if (!access) {
    return new Response(null, { status: 303, headers: { location: '/login?reason=expired' } });
  }

  const res = await fetch(
    `${base}/api/v1/tenant/applications/${encodeURIComponent(id)}/subscriptions/export.csv${req.nextUrl.search}`,
    {
      headers: { ...(await apiCallerHeaders()), authorization: `Bearer ${access}` },
      cache: 'no-store',
    },
  );
  if (res.status === 401) {
    return new Response(null, { status: 303, headers: { location: '/login?reason=expired' } });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return new Response(body || `Export failed (HTTP ${res.status}).`, { status: res.status });
  }
  return new Response(res.body, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': res.headers.get('content-disposition') ?? 'attachment; filename="subscriptions.csv"',
      'cache-control': 'no-store',
    },
  });
}
