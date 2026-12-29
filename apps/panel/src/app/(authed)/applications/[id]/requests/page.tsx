import * as React from 'react';
import Link from '@/components/Link';
import { api, type ApiRequestLogRow } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { RequestLogTable } from '@/components/RequestLogTable';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { Pager, readPageSize } from '@/components/Pager';

/**
 * Per-Application request log. Inbound calls to this app's public API with its
 * secret key, newest first. Captured best-effort by a global response hook and
 * capped per app by a periodic pruner, a convenience tail for "what's hitting
 * my API right now", not a billing-grade audit trail.
 */

export default async function RequestsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const offset = typeof sp.offset === 'string' ? Math.max(0, parseInt(sp.offset, 10) || 0) : 0;
  const PAGE_SIZE = readPageSize(sp);

  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (offset) qs.set('offset', String(offset));

  // `page.total` counts what the pruner has left for this Application, not
  // every request it has ever served, the route is a capped convenience tail.
  // It is still the real answer to "is there another page", which the old
  // `{requests: […]}` wrapper could not give at all.
  const { items: requests, page } = await api<Page<ApiRequestLogRow>>({
    method: 'GET',
    path: `/api/v1/tenant/applications/${encodeURIComponent(id)}/requests?${qs.toString()}`,
  });

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-base font-medium">Requests</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400 mt-1">
          Calls your server made to Rekey with this product&apos;s secret key, newest first. Useful
          when something in your own code is not working. Each row shows the method, route (without
          IDs or query), result and time taken. Only the most recent calls are kept, and a busy moment
          can skip some, so do not use this as a record for billing.
        </p>
      </div>

      {requests.length === 0 ? (
        <EmptyState
          variant="inline"
          icon={<Icon name="file-text" size={24} />}
          title="No API requests recorded yet"
          description={
            <>
              Calls made with this product&apos;s secret key
              (<code className="font-mono">rp_live_…</code> / <code className="font-mono">rp_test_…</code>)
              appear here.
            </>
          }
          action={
            <Link
              href={`/applications/${id}/api-keys`}
              className="text-sm font-medium text-[var(--color-primary)] underline underline-offset-2"
            >
              View API keys →
            </Link>
          }
        />
      ) : (
        <RequestLogTable rows={requests} />
      )}

      <Pager
        basePath={`/applications/${id}/requests`}
        offset={offset}
        pageSize={PAGE_SIZE}
        count={requests.length}
        hasMore={page.hasMore}
      />
    </div>
  );
}
