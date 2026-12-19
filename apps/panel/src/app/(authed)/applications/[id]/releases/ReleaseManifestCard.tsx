import * as React from 'react';
import { Banner } from '@/components/Banner';
import { Card } from '@/components/Card';
import { CopyButton } from '@/components/CopyButton';
import { Badge } from '@/components/Badge';
import { DEFAULT_CHANNEL, PLATFORM_LABEL, type ManifestAddresses } from '@/lib/release-form';
import type { MirroredAddresses } from '@/lib/release-overview';

function Address({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 text-xs text-[var(--color-muted-fg)]">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded-md bg-[var(--color-surface-muted)] px-2 py-1.5 font-mono text-xs">
        {value}
      </code>
      <CopyButton value={value} label={`Copy ${label.toLowerCase()} address`} />
    </div>
  );
}

/**
 * The public addresses any app can read to learn the newest version, with no
 * key and no licence. `addresses` is null when the panel does not know the
 * API's public address.
 */
export function ReleaseManifestCard({
  addresses,
  mirror,
}: {
  addresses: ManifestAddresses[] | null;
  /** The public copies in the deployment's manifest bucket, shown in place of the API's addresses. */
  mirror?: { addresses: MirroredAddresses[]; refreshMinutes: number } | undefined;
}): React.JSX.Element {
  if (mirror) addresses = mirror.addresses;
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Update check for any app</h3>
        <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
          Your software can read these addresses to see the newest version and what changed, on any system and without
          a licence. They are public: anyone can read your version numbers and release notes there. They hold no
          download link, and a release limited to a plan is never listed. Each is signed, so your software can check it
          came from here.
        </p>
        {mirror && (
          <p className="mt-1 text-sm text-[var(--color-muted-fg)]">
            These are copies kept in public storage, so reading them does not depend on the API being up. A copy is
            rewritten when a release changes and signed again once they are {mirror.refreshMinutes} minutes old, give or take a few minutes.
          </p>
        )}
      </div>
      {addresses === null ? (
        <Banner tone="warning">
          The panel does not know the API&apos;s public address. Set NEXT_PUBLIC_API_URL on the panel to show the
          addresses here.
        </Banner>
      ) : addresses.length === 0 ? (
        <p className="text-sm text-[var(--color-muted-fg)]">
          No published release on this page is open to every customer yet. Publish one and its addresses appear here.
        </p>
      ) : (
        <ul className="space-y-3">
          {addresses.map((a) => (
            <li key={`${a.channel}/${a.platform}`} className="space-y-1.5">
              <p className="text-sm">
                {PLATFORM_LABEL[a.platform]}
                {a.channel === DEFAULT_CHANNEL ? '' : <>, <span className="font-mono">{a.channel}</span> channel</>}
                {'outOfDate' in a && a.outOfDate === true && (
                  <Badge tone="warning" className="ml-2" title="The last write to the public storage failed. It is tried again every minute.">
                    Out of date
                  </Badge>
                )}
              </p>
              <Address label="Newest" value={a.manifest} />
              <Address label="Changes" value={a.changelog} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
