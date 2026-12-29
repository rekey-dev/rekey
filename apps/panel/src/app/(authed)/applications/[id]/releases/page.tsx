import * as React from 'react';
import { Icon } from '@/components/Icon';
import Link from '@/components/Link';
import { api, getApplication } from '@/lib/api';
import { Badge } from '@/components/Badge';
import { Banner } from '@/components/Banner';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { Card, SectionHeader } from '@/components/Card';
import { EmptyState, EmptyStateCreate } from '@/components/EmptyState';
import { Pager, readPageSize } from '@/components/Pager';
import { SavedBanner } from '@/components/SavedBanner';
import { Table, THead, TBody, TR, TH, TD, RowLink } from '@/components/Table';
import { LimitRow } from '@/components/WorkspaceLimits';
import { formatDate } from '@/lib/date';
import type { Page } from '@/lib/paginate';
import { DEFAULT_CHANNEL, PLATFORM_LABEL, formatFileSize, type ReleasePlatform } from '@/lib/release-form';
import { storageNotice, type ReleaseOverview } from '@/lib/release-overview';
import { rolloutLabel } from '@/lib/release-rollout';
import { RELEASES_DESCRIPTION, VERSION_STATUS, versionHref, type ReleaseVersion } from '@/lib/release-versions';
import { StartVersionDialog } from './StartVersionDialog';

function str(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const NONE = '—';

function reach(v: ReleaseVersion): string {
  if (v.status === 'DRAFT') return NONE;
  if (v.status === 'WITHDRAWN') return 'Not offered';
  return rolloutLabel(v.rolloutPercentage) ?? 'Everyone';
}

function StorageCard({ storage }: { storage: ReleaseOverview['storage'] }): React.JSX.Element | null {
  if (storage.uploads === null) return null;
  const notice = storageNotice(storage);
  return (
    <Card className="space-y-2">
      <LimitRow
        label="Installer storage"
        hint={`Largest file allowed: ${formatFileSize(storage.maxFileBytes)}.`}
        used={storage.usedBytes}
        max={storage.applicationLimitBytes}
        format={formatFileSize}
      />
      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}
    </Card>
  );
}

export default async function ReleaseVersionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const app = await getApplication(id);
  if (!app.billingConfig.enabled) return <BillingDisabledState applicationId={id} />;

  const pageSize = readPageSize(sp);
  const offset = Math.max(0, parseInt(str(sp.offset) ?? '0', 10) || 0);
  const appPath = `/api/v1/tenant/applications/${encodeURIComponent(id)}`;
  const [{ items: versions, page }, overview] = await Promise.all([
    api<Page<ReleaseVersion>>({ method: 'GET', path: `${appPath}/release-versions?limit=${pageSize}&offset=${offset}` }),
    api<ReleaseOverview>({ method: 'GET', path: `${appPath}/release-overview` }),
  ]);
  const deleted = str(sp.deleted);
  const setupHref = `/applications/${id}/release-setup`;

  return (
    <div className="space-y-4">
      {deleted && <SavedBanner params={['deleted']} message={`Version ${deleted} deleted.`} />}
      <SectionHeader title="Versions" action={<StartVersionDialog applicationId={id} />} />

      {versions.length === 0 && offset === 0 ? (
        <EmptyState
          icon={<Icon name="package" size={24} />}
          title="No releases yet"
          description={
            <>
              {RELEASES_DESCRIPTION} Before the first one,{' '}
              <Link href={setupHref} className="text-[var(--color-primary)] underline underline-offset-2">
                set up how your app checks for updates
              </Link>
              .
            </>
          }
          action={<EmptyStateCreate modalKey="newRelease">+ New release</EmptyStateCreate>}
        />
      ) : (
        <Table minWidth="min-w-[52rem]">
          <THead>
            <TR>
              <TH>Version</TH>
              <TH>Channel</TH>
              <TH>Status</TH>
              <TH>Platforms</TH>
              <TH>Rollout</TH>
              <TH>Date</TH>
              <TH align="right">
                <span title="Total of all files">Size</span>
              </TH>
              <TH>
                <span className="sr-only">Open</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {versions.map((v) => (
              <TR key={`${v.channel}/${v.version}`} hover className="relative">
                <TD mono>
                  <RowLink href={versionHref(id, v.version, v.channel)} wholeRow>
                    {v.version}
                  </RowLink>
                </TD>
                <TD muted={v.channel === DEFAULT_CHANNEL} className="font-mono text-xs">{v.channel}</TD>
                <TD>
                  <Badge tone={VERSION_STATUS[v.status].tone}>{VERSION_STATUS[v.status].label}</Badge>
                </TD>
                <TD>
                  <span className="flex flex-wrap gap-1">
                    {v.platforms.map((p) => (
                      <Badge key={p}>{PLATFORM_LABEL[p as ReleasePlatform] ?? p}</Badge>
                    ))}
                  </span>
                </TD>
                <TD className="text-xs">{reach(v)}</TD>
                <TD muted className="whitespace-nowrap text-xs">{v.status === 'DRAFT' ? NONE : formatDate(v.releaseDate)}</TD>
                <TD align="right" mono className="whitespace-nowrap">{formatFileSize(v.totalSize)}</TD>
                <TD align="right" muted className="w-8 pl-0">
                  <Icon name="chevron-down" size={14} className="-rotate-90" />
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      <Pager basePath={`/applications/${id}/releases`} offset={offset} pageSize={pageSize} count={versions.length} hasMore={page.hasMore} />
      <StorageCard storage={overview.storage} />
    </div>
  );
}
