import * as React from 'react';
import Link from '@/components/Link';
import { api, getMe, getWorkspaceLimits, isApiBusy, type ApplicationRow } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { Card } from '@/components/Card';
import { EmptyState } from '@/components/EmptyState';
import { PageHeader } from '@/components/PageHeader';
import { Pager, readOffset, readPageSize } from '@/components/Pager';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { LimitRow, RELEASE_STORAGE_HINT } from '@/components/WorkspaceLimits';
import type { Page } from '@/lib/paginate';
import { DEFAULT_CHANNEL, PLATFORM_LABEL, formatFileSize } from '@/lib/release-form';
import { MORE_WORKSPACE_STORAGE, newestLabel, overviewFailure, storageState, storageUsage, type ReleaseOverview } from '@/lib/release-overview';
import { stagedRolloutLabel } from '@/lib/release-rollout';

/** The most products the API gives overviews for in one request. */
const MOST_PRODUCTS_PER_PAGE = 25;

const FULLNESS = { full: 'Full', near: 'Nearly full' } as const;

type OverviewAnswer = ReleaseOverview | 'denied' | 'failed';

/** Every listed product's overview in one request, so the workspace's storage is counted once. */
async function overviewsOf(applicationIds: string[]): Promise<Map<string, OverviewAnswer>> {
  if (applicationIds.length === 0) return new Map();
  try {
    const { items } = await api<{ items: Array<{ applicationId: string; overview: ReleaseOverview | null }> }>({
      method: 'GET',
      path: `/api/v1/tenant/applications/release-overviews?ids=${applicationIds.map(encodeURIComponent).join(',')}`,
    });
    return new Map(items.map((item) => [item.applicationId, item.overview ?? 'denied']));
  } catch (err) {
    // Busy is retried by the error page. A failed request still lists the products.
    if (isApiBusy(err)) throw err;
    const failure = overviewFailure(err);
    return new Map(applicationIds.map((id) => [id, failure]));
  }
}

export default async function WorkspaceReleasesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const sp = await searchParams;
  const offset = readOffset(sp);
  const pageSize = Math.min(readPageSize(sp), MOST_PRODUCTS_PER_PAGE);
  const list = await api<Page<ApplicationRow>>({
    method: 'GET',
    path: `/api/v1/tenant/applications/?limit=${pageSize}&offset=${offset}`,
  });
  const me = await getMe();
  // Workspace totals are for owners and admins: they cover products a member may not know exist.
  const totals = me.activeRole === 'OWNER' || me.activeRole === 'ADMIN' ? await getWorkspaceLimits() : null;
  const workspaceLimit = totals?.limits.maxReleaseStorageBytes ?? null;
  const workspaceUsed = totals?.usage.releaseStorageBytes;
  const overviews = await overviewsOf(list.items.map((app) => app.id));
  const rows = list.items.map((app) => {
    const answer = overviews.get(app.id) ?? 'failed';
    return { app, overview: typeof answer === 'string' ? null : answer, failure: typeof answer === 'string' ? answer : null };
  });

  return (
    <section className="mx-auto max-w-7xl space-y-6 px-6 py-8 lg:px-8">
      <PageHeader
        title="Releases"
        description="The newest version each product offers, what is waiting to be published, and how much storage its installers use."
      />
      {workspaceUsed !== undefined && (workspaceLimit !== null || workspaceUsed > 0) && (
        <Card className="space-y-2">
          <LimitRow label="Installer storage in this workspace" hint={RELEASE_STORAGE_HINT} used={workspaceUsed} max={workspaceLimit} format={formatFileSize} />
          {workspaceLimit !== null && (
            <p className="text-xs text-[var(--color-muted-fg)]" role={workspaceUsed >= workspaceLimit ? 'status' : undefined}>
              {workspaceUsed >= workspaceLimit
                ? 'The workspace is full, so uploads to every product are refused until releases are deleted. Nothing already stored is removed. '
                : 'At the limit, uploads are refused and nothing already stored is removed. '}
              {MORE_WORKSPACE_STORAGE}
            </p>
          )}
        </Card>
      )}
      {rows.length === 0 ? (
        <EmptyState title="No products yet" description="Releases belong to a product. Add a product first, then add its installers." />
      ) : (
        <Table minWidth="min-w-[48rem]">
          <THead>
            <TR>
              <TH>Product</TH>
              <TH>Newest published</TH>
              <TH>Waiting</TH>
              <TH>Storage</TH>
              <TH align="right">
                <span className="sr-only">Open</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {rows.map(({ app, overview, failure }) => {
              const usage = overview && storageUsage(overview.storage);
              const state = overview && storageState(overview.storage);
              const share =
                overview && workspaceLimit !== null && workspaceLimit > 0 && overview.storage.usedBytes > 0
                  ? `${Math.max(1, Math.round((overview.storage.usedBytes / workspaceLimit) * 100))}% of the workspace limit`
                  : null;
              const stale = overview?.manifestMirror?.targets.some((t) => t.outOfDate) ?? false;
              return (
                <TR key={app.id} hover>
                  <TD>
                    <Link href={`/applications/${app.id}/releases`} className="font-medium hover:underline">
                      {app.name}
                    </Link>
                    <span className="block font-mono text-xs text-[var(--color-muted-fg)]">{app.slug}</span>
                  </TD>
                  <TD className="text-sm">
                    {overview === null ? (
                      failure === 'denied' ? (
                        <span className="text-[var(--color-muted-fg)]">Not available to you</span>
                      ) : (
                        <span role="status">
                          Could not be loaded.{' '}
                          <Link href={`/releases?offset=${offset}`} className="text-[var(--color-primary)] underline underline-offset-2">
                            Try again
                          </Link>
                        </span>
                      )
                    ) : overview.newest.length === 0 ? (
                      <span className="text-[var(--color-muted-fg)]">Nothing published</span>
                    ) : (
                      <ul className="space-y-0.5">
                        {overview.newest.map((n) => (
                          <li key={`${n.channel}/${n.platform}`}>
                            <span className="font-mono">{n.version}</span>{' '}
                            <span className="text-xs text-[var(--color-muted-fg)]">{newestLabel(n, PLATFORM_LABEL, DEFAULT_CHANNEL)}</span>
                            {stagedRolloutLabel(n) && (
                              <Badge tone="warning" className="ml-1">
                                {stagedRolloutLabel(n)}
                              </Badge>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {stale && (
                      <Badge tone="warning" className="mt-1" title="A public copy of the update manifest could not be written. It is tried again every minute.">
                        Manifest out of date
                      </Badge>
                    )}
                  </TD>
                  <TD className="text-sm">
                    {overview && overview.drafts > 0 ? (
                      <Badge tone="info">{overview.drafts === 1 ? '1 draft' : `${overview.drafts} drafts`}</Badge>
                    ) : (
                      <span className="text-[var(--color-muted-fg)]">None</span>
                    )}
                  </TD>
                  <TD className="text-sm">
                    {overview === null ? (
                      ''
                    ) : usage ? (
                      <>
                        {usage}
                        {share && <span className="block text-xs text-[var(--color-muted-fg)]">{share}</span>}
                        {(state === 'full' || state === 'near') && (
                          <Badge
                            tone={state === 'full' ? 'danger' : 'warning'}
                            className="mt-1"
                            title={
                              overview.storage.binding === 'WORKSPACE'
                                ? 'The workspace limit is the one in the way.'
                                : "This product's own limit is the one in the way."
                            }
                          >
                            {overview.storage.binding === 'WORKSPACE' ? `Workspace ${FULLNESS[state].toLowerCase()}` : FULLNESS[state]}
                          </Badge>
                        )}
                      </>
                    ) : (
                      <span className="text-[var(--color-muted-fg)]">
                        {overview.storage.uploads === 'OWN' ? 'Its own bucket' : 'Hosted elsewhere'}
                      </span>
                    )}
                  </TD>
                  <TD align="right">
                    <Link href={`/applications/${app.id}/releases`} className="text-xs text-[var(--color-primary)] underline underline-offset-2">
                      Open releases
                    </Link>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
      <Pager basePath="/releases" offset={offset} pageSize={pageSize} count={rows.length} hasMore={list.page.hasMore} />
    </section>
  );
}
