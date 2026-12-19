/**
 * What a customer of a desktop product comes for, at the top of their
 * account: the installer for this computer, their licence, and the machines
 * using it.
 */

import * as React from 'react';
import type { EndUserLicenseActivationDto, EndUserLicenseDto } from '@rekey.dev/shared-types';
import {
  PLATFORM_NAME,
  downloadHref,
  downloadLabel,
  fileSize,
  type AccountDownload,
  type DownloadPlatform,
} from '@/lib/account-downloads';
import { LICENSE_KEY_SHOWN_ONCE, licenseKindWord, licenseStatusWord } from '@/lib/account-usage-copy';
import { licensesPath } from '@/lib/license-machines';
import { Card } from '@/components/card';
import { LicenseMachines } from '@/components/license-machines';

const primaryLinkCls =
  'inline-flex min-h-11 items-center justify-center rounded-md bg-[var(--color-primary)] px-4 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)]';
const mutedCls = 'text-sm text-[var(--color-muted-fg)]';

function byPlatform(downloads: AccountDownload[]): Map<DownloadPlatform, AccountDownload[]> {
  const groups = new Map<DownloadPlatform, AccountDownload[]>();
  for (const item of downloads) groups.set(item.platform, [...(groups.get(item.platform) ?? []), item]);
  return groups;
}

function DownloadLink({ slug, item, siblings }: { slug: string; item: AccountDownload; siblings: AccountDownload[] }): React.JSX.Element {
  return (
    <a href={downloadHref(slug, item)} className="portal-link">
      {downloadLabel(item, siblings)}
    </a>
  );
}

export function DesktopDownloadCard({
  slug,
  appName,
  downloads,
  visitor,
  dateOf,
}: {
  slug: string;
  appName: string;
  downloads: AccountDownload[];
  visitor: DownloadPlatform | null;
  dateOf: (value: string) => string;
}): React.JSX.Element {
  const groups = byPlatform(downloads);
  const mine = visitor ? (groups.get(visitor) ?? []) : [];
  const others = [...groups].filter(([platform]) => platform !== visitor || mine.length === 0);
  const [first] = mine;
  return (
    <Card>
      <h2 className="mb-1 portal-section-title">Download {appName}</h2>
      {first ? (
        <>
          <p className={`${mutedCls} mb-3`}>
            Version {first.version}, released {dateOf(first.releaseDate)}.
          </p>
          <div className="flex flex-wrap gap-2">
            {mine.map((item) => (
              <a key={item.downloadToken} href={downloadHref(slug, item)} className={primaryLinkCls}>
                {downloadLabel(item, mine)}
                <span className="sr-only">, {fileSize(item.size)}</span>
              </a>
            ))}
          </div>
        </>
      ) : (
        <p className={`${mutedCls} mb-2`}>Choose the installer for the computer you will use {appName} on.</p>
      )}
      {others.length > 0 && (
        <OtherSystems slug={slug} groups={others} open={!first} />
      )}
    </Card>
  );
}

function OtherSystems({
  slug,
  groups,
  open,
}: {
  slug: string;
  groups: Array<[DownloadPlatform, AccountDownload[]]>;
  open: boolean;
}): React.JSX.Element {
  const list = (
    <ul className="mt-2 space-y-1 text-sm text-[var(--color-muted-fg)]">
      {groups.flatMap(([, items]) =>
        items.map((item) => (
          <li key={item.downloadToken}>
            <DownloadLink slug={slug} item={item} siblings={items} /> · version {item.version} · {fileSize(item.size)}
          </li>
        )),
      )}
    </ul>
  );
  if (open) return list;
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]">
        Other systems: {groups.map(([platform]) => PLATFORM_NAME[platform]).join(', ')}
      </summary>
      {list}
    </details>
  );
}

export function DesktopLicenseCard({
  slug,
  appName,
  licenses,
  machines,
  canRemove,
  dateOf,
}: {
  slug: string;
  appName: string;
  licenses: EndUserLicenseDto[];
  machines: Map<string, EndUserLicenseActivationDto[] | null>;
  canRemove: (license: EndUserLicenseDto) => boolean;
  dateOf: (value: string) => string;
}): React.JSX.Element {
  return (
    <Card>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <h2 className="portal-section-title">{licenses.length === 1 ? 'Your licence' : 'Your licences'}</h2>
        <a href={licensesPath(slug)} className="text-xs underline text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]">
          All licences
        </a>
      </div>
      <p className="text-xs text-[var(--color-muted-fg)]">{LICENSE_KEY_SHOWN_ONCE}</p>
      <ul className="divide-y divide-[var(--color-border)]">
        {licenses.map((license) => {
          const details = [
            licenseKindWord(license.kind),
            license.expiresAt ? `Expires ${dateOf(license.expiresAt)}` : null,
          ].filter(Boolean);
          return (
            <li key={license.id} className="space-y-1 py-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-mono text-[var(--color-fg)]">
                  {license.keyPrefix}
                  <span aria-hidden>…</span>
                  <span className="sr-only"> (only the start of the key is shown)</span>
                </span>
                <span className="text-[var(--color-fg)]">{licenseStatusWord(license.status)}</span>
              </div>
              {details.length > 0 && <p className="text-xs text-[var(--color-muted-fg)]">{details.join(' · ')}</p>}
              <LicenseMachines
                slug={slug}
                licenseId={license.id}
                keyPrefix={license.keyPrefix}
                appName={appName}
                seatsAllowed={license.seatsAllowed}
                machines={machines.get(license.id)}
                canRemove={canRemove(license)}
                dateOf={dateOf}
                returnTo="home"
              />
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
